import { SubscriptionStatus } from '@verris/database';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { WalletLedgerService } from '../../src/billing/wallet-ledger.service.js';
import { SlaCreditScheduler } from '../../src/billing/sla-credit.scheduler.js';
import { StatusService } from '../../src/status/status.service.js';
import { ProbeScheduler } from '../../src/status/probe.scheduler.js';
import { ProbeIngestService } from '../../src/status/probe-ingest.service.js';
import { SondyWezlowService } from '../../src/status/sondy-wezlow.js';
import { WyciszenieWezlaService } from '../../src/status/wyciszenie-wezla.js';
import { MetricsService } from '../../src/observability/metrics.service.js';
import { dniWstecz, dzienWarszawski } from '../../src/status/status-historia.js';
import { prisma, rozlacz, utworzKonto, utworzPlan, utworzWezel, wyczyscBaze } from './setup.js';

/**
 * Paczka 137 — „sonda ma zawsze sprawdzać wszystkie serwery, a nie tylko jeden i niszczyć SLA”; bez czerwonego
 * statusu i ntfy, gdy leży węzeł testowy. Na prawdziwej bazie: sondy zakładane per węzeł, stan i historia strony
 * statusu z wielu węzłów, rekompensaty SLA tylko klientom węzła z awarią, wyciszenie węzła.
 */
const H = 3_600_000;
const poludnie = (n: number) => new Date(`${dniWstecz(dzienWarszawski(new Date()), n + 1)[0]}T10:00:00Z`);
const statusu = () => new StatusService(prisma() as never);
const sondaHttps = (serverId: string, target: string) =>
  prisma().serviceProbe.create({ data: { serverId, kind: 'HTTPS', target, severity: 'MAJOR' } });
const probka = (probeId: string, bucketStart: Date, total: number, success: number, wyciszona = false) =>
  prisma().probeSample.create({ data: { probeId, bucketStart, totalCount: total, successCount: success, avgLatencyMs: 100, maxLatencyMs: 100, wyciszona } });
const otwartyIncydent = (probeId: string, detectionMeta: object = { consecutiveFailures: 2 }) =>
  prisma().probeIncident.create({ data: { probeId, severity: 'MAJOR', status: 'OPEN', title: 'HTTPS probe failing', detectionMeta } });

describe('Paczka 137 – sondy wszystkich węzłów', () => {
  beforeEach(wyczyscBaze);
  afterAll(rozlacz);

  it('automat zakłada jedną sondę na każdy węzeł ACTIVE/MAINTENANCE (nie OFFLINE), drugi raz nic; prober bierze wszystkie', async () => {
    const a = await utworzWezel({ hostname: 'a.example.net' });
    const b = await utworzWezel({ hostname: 'b.example.net', status: 'MAINTENANCE' });
    await utworzWezel({ hostname: 'c.example.net', status: 'OFFLINE' });
    const reczna = await sondaHttps(b.id, 'https://b.example.net/');
    const p = prisma() as never;
    const sondy = new SondyWezlowService(p, new AuditService(p), statusu() as never);

    expect(await sondy.synchronizuj()).toEqual({ zalozone: 1, wylaczone: 0 });
    expect(await sondy.synchronizuj()).toEqual({ zalozone: 0, wylaczone: 0 });
    const wszystkie = await prisma().serviceProbe.findMany({ orderBy: { createdAt: 'asc' } });
    expect(wszystkie.map((s) => [s.serverId, s.target, s.automatyczna])).toEqual([
      [b.id, 'https://b.example.net/', false],
      [a.id, 'https://a.example.net/', true],
    ]);
    expect(await prisma().auditLog.count({ where: { action: 'PROBE_CREATED' } })).toBe(1);

    // Zmiana nazwy hosta: nowa sonda, stara automatyczna wyłączona (nie usunięta – jej incydenty to podstawa SLA).
    await prisma().server.update({ where: { id: a.id }, data: { hostname: 'a2.example.net' } });
    expect(await sondy.synchronizuj()).toEqual({ zalozone: 1, wylaczone: 1 });
    expect(await prisma().serviceProbe.count({ where: { serverId: a.id } })).toBe(2);
    expect(await prisma().serviceProbe.count({ where: { serverId: a.id, isEnabled: true } })).toBe(1);

    const sprawdzone: string[] = [];
    await new ProbeScheduler(
      p,
      { run: async () => ({ ok: true, latencyMs: 5 }) } as never,
      { ingestSample: async (id: string) => void sprawdzone.push(id) } as never,
    ).tick();
    const wlaczone = await prisma().serviceProbe.findMany({ where: { isEnabled: true }, select: { id: true } });
    expect(sprawdzone.sort()).toEqual([...wlaczone.map((x) => x.id), reczna.id].filter((v, i, t) => t.indexOf(v) === i).sort());
  });
});

describe('Paczka 137 – strona statusu z wielu węzłów', () => {
  beforeEach(wyczyscBaze);
  afterAll(rozlacz);

  it('jeden z dwóch węzłów leży: częściowa awaria (nie czerwona), historia ważona węzłami, nie sondami', async () => {
    const a = await utworzWezel();
    const b = await utworzWezel();
    // Węzeł A: trzy sondy (dawniej 3× większa waga), wczoraj całkiem leżał; węzeł B: jedna sonda, działał.
    const sa = await Promise.all(['https://a1.test/', 'https://a2.test/', 'https://a3.test/'].map((t) => sondaHttps(a.id, t)));
    const sb = await sondaHttps(b.id, 'https://b.test/');
    for (const s of sa) await probka(s.id, poludnie(1), 2880, 0);
    await probka(sb.id, poludnie(1), 2880, 2880);
    await otwartyIncydent(sa[0].id);

    const r = await statusu().getPublicStatus();
    const strony = r.services.find((s) => s.key === 'strony')!;
    expect(strony.state).toBe('DEGRADED');
    expect(strony.komunikat).toBe('Problem dotyczy części stron – pozostałe działają.');
    expect(r.overall).toBe('DEGRADED');
    // Dawniej: 2880 / 11 520 = 25%. Teraz średnia węzłów: 50%.
    expect(strony.days[88].uptimePct).toBe(50);
    expect(r.activeIncidents).toHaveLength(1);
  });

  it('jedyny węzeł leży: dalej awaria (DOWN) – częściowa awaria nie ukrywa pełnej', async () => {
    const a = await utworzWezel();
    const s = await sondaHttps(a.id, 'https://a.test/');
    await otwartyIncydent(s.id);
    const r = await statusu().getPublicStatus();
    expect(r.services[0]).toMatchObject({ key: 'strony', state: 'DOWN', komunikat: null });
    expect(r.overall).toBe('DOWN');
  });

  it('węzeł wyciszony: prace serwisowe zamiast awarii, bez zdarzeń publicznych, próbki z wyciszenia poza historią', async () => {
    const t1 = await utworzWezel({ wyciszonyDo: new Date(Date.now() + 24 * H), wyciszeniePowod: 'LiteSpeed bez licencji' });
    const t2 = await utworzWezel();
    const s1 = await sondaHttps(t1.id, 'https://t1.test/');
    const s2 = await sondaHttps(t2.id, 'https://t2.test/');
    await otwartyIncydent(s1.id, { consecutiveFailures: 2, wyciszony: true });
    // Starszy, zamknięty incydent sprzed wyciszenia zostaje w historii.
    await prisma().probeIncident.create({
      data: { probeId: s1.id, severity: 'MAJOR', status: 'RESOLVED', title: 'x', startedAt: poludnie(5), resolvedAt: new Date(poludnie(5).getTime() + H), detectionMeta: {} },
    });
    await probka(s1.id, poludnie(1), 2880, 0, true);
    await probka(s2.id, poludnie(1), 2880, 2880);

    const r = await statusu().getPublicStatus();
    const strony = r.services.find((s) => s.key === 'strony')!;
    expect(strony).toMatchObject({ state: 'OK', komunikat: 'Część serwerów jest w pracach serwisowych – pozostałe działają.' });
    expect(r.overall).toBe('OK');
    expect(r.activeIncidents).toEqual([]);
    expect(r.recentIncidents).toHaveLength(1);
    expect(strony.days[88]).toMatchObject({ state: 'OK', uptimePct: 100 });
    expect(JSON.stringify(r)).not.toContain('LiteSpeed');

    // Sam wyciszony węzeł: usługa w pracach serwisowych.
    await prisma().serviceProbe.delete({ where: { id: s2.id } });
    const r2 = await statusu().getPublicStatus();
    expect(r2.services.find((s) => s.key === 'strony')).toMatchObject({ state: 'MAINTENANCE', komunikat: 'Trwają prace serwisowe.' });
    expect(r2.overall).toBe('OK');
  });

  it('ingest przy wyciszonym węźle: incydent się otwiera (SLA), bez webhooka, próbka wyciszona; Grafana pomija', async () => {
    const t1 = await utworzWezel({ wyciszonyDo: new Date(Date.now() + H) });
    const t2 = await utworzWezel();
    const s1 = await sondaHttps(t1.id, 'https://t1.test/');
    const s2 = await sondaHttps(t2.id, 'https://t2.test/');
    await prisma().statusWebhookEndpoint.create({
      data: { url: 'https://hook.example.net/', secretEnc: 'x', events: ['INCIDENT_CREATED', 'INCIDENT_RESOLVED'], isActive: true } as never,
    });
    const p = prisma() as never;
    const { StatusWebhookService } = await import('../../src/status/status-webhook.service.js');
    const ingest = new ProbeIngestService(p, new AuditService(p), new StatusWebhookService(p, {} as never));
    for (const s of [s1, s2]) {
      await ingest.ingestSample(s.id, { ok: false, latencyMs: 5000, errorCode: 'timeout' });
      await ingest.ingestSample(s.id, { ok: false, latencyMs: 5000, errorCode: 'timeout' });
    }
    expect(await prisma().probeIncident.count({ where: { status: 'OPEN' } })).toBe(2);
    expect(await prisma().statusWebhookDelivery.count()).toBe(1);
    expect(await prisma().probeSample.findFirst({ where: { probeId: s1.id } })).toMatchObject({ wyciszona: true });
    expect(await prisma().probeSample.findFirst({ where: { probeId: s2.id } })).toMatchObject({ wyciszona: false });

    const m = await new MetricsService(p).getPrometheusMetrics();
    expect(m).toContain('verris_incidents_open{severity="MAJOR"} 1');
    expect(m).toContain('verris_servers_muted 1');

    // Powrót wyciszonego węzła: zamknięcie incydentu bez webhooka (otwarcie też go nie miało).
    await ingest.ingestSample(s1.id, { ok: true, latencyMs: 50 });
    expect(await prisma().statusWebhookDelivery.count()).toBe(1);
  });
});

describe('Paczka 137 – rekompensaty SLA per węzeł', () => {
  beforeEach(wyczyscBaze);
  afterAll(rozlacz);

  const TERAZ = new Date('2026-09-02T03:00:00Z');
  function scheduler() {
    const p = prisma() as never;
    const ustawienia = { getSlaCreditPolicy: async () => ({ enabled: true, graceMinutes: 5, maintenanceCapMinutes: 480 }) };
    const noop = { create: async () => ({}), send: async () => ({}), get: () => undefined };
    return new SlaCreditScheduler(p, new WalletLedgerService(p), noop as never, ustawienia as never, new AuditService(p), noop as never, noop as never);
  }
  async function klientNa(serverId: string) {
    const plan = await utworzPlan({ productKind: 'HOSTING' });
    const k = await utworzKonto({ serverId, planId: plan.id });
    await prisma().subscription.update({
      where: { id: k.subscription.id },
      data: { status: SubscriptionStatus.ACTIVE, createdAt: new Date('2026-06-01T00:00:00Z') },
    });
    return k;
  }
  const saldo = async (id: string) => Number((await prisma().user.findUniqueOrThrow({ where: { id } })).walletBalance);

  it('awaria węzła A: rekompensata tylko klientowi węzła A, klient węzła B nie traci SLA', async () => {
    const a = await utworzWezel();
    const b = await utworzWezel();
    const ka = await klientNa(a.id);
    const kb = await klientNa(b.id);
    const sa = await sondaHttps(a.id, 'https://a.test/');
    await sondaHttps(b.id, 'https://b.test/');
    await prisma().probeIncident.create({
      data: { probeId: sa.id, severity: 'MAJOR', status: 'RESOLVED', title: 'x', startedAt: new Date('2026-08-10T00:00:00Z'), resolvedAt: new Date('2026-08-10T14:00:00Z') },
    });

    await scheduler().run(TERAZ);

    expect(await saldo(ka.user.id)).toBe(11.25);
    expect(await saldo(kb.user.id)).toBe(0);
  });

  it('przestój trwający przez koniec miesiąca (incydent wciąż otwarty) liczy się do końca miesiąca', async () => {
    const a = await utworzWezel();
    const ka = await klientNa(a.id);
    const sa = await sondaHttps(a.id, 'https://a.test/');
    // Leży od 29.08 12:00 do końca sierpnia: 60 h z 744 → 91,94% → 50% opłaty (22,50 zł). Dawniej: 0.
    await prisma().probeIncident.create({
      data: { probeId: sa.id, severity: 'MAJOR', status: 'OPEN', title: 'x', startedAt: new Date('2026-08-29T12:00:00Z') },
    });
    await prisma().serviceProbe.update({ where: { id: sa.id }, data: { lastSampleAt: new Date('2026-09-02T02:59:30Z') } });

    await scheduler().run(TERAZ);

    expect(await saldo(ka.user.id)).toBe(22.5);
  });

  it('otwarty incydent sondy, która przestała mierzyć, liczy się tylko do ostatniej próbki', async () => {
    const a = await utworzWezel();
    const ka = await klientNa(a.id);
    const sa = await sondaHttps(a.id, 'https://a.test/');
    await prisma().probeIncident.create({
      data: { probeId: sa.id, severity: 'MAJOR', status: 'OPEN', title: 'x', startedAt: new Date('2026-08-10T00:00:00Z') },
    });
    // Ostatnia próbka 14 h po starcie – dalej sonda wyłączona; przestój = 14 h → 25%.
    await prisma().serviceProbe.update({ where: { id: sa.id }, data: { isEnabled: false, lastSampleAt: new Date('2026-08-10T14:00:00Z') } });

    await scheduler().run(TERAZ);

    expect(await saldo(ka.user.id)).toBe(11.25);
  });

  it('wyciszenie węzła nie zwalnia z SLA: klient wyciszonego węzła dostaje rekompensatę', async () => {
    const a = await utworzWezel({ wyciszonyDo: new Date('2026-09-30T00:00:00Z'), wyciszeniePowod: 'test' });
    const ka = await klientNa(a.id);
    const sa = await sondaHttps(a.id, 'https://a.test/');
    await prisma().probeIncident.create({
      data: {
        probeId: sa.id, severity: 'MAJOR', status: 'RESOLVED', title: 'x', detectionMeta: { wyciszony: true },
        startedAt: new Date('2026-08-10T00:00:00Z'), resolvedAt: new Date('2026-08-10T14:00:00Z'),
      },
    });

    await scheduler().run(TERAZ);

    expect(await saldo(ka.user.id)).toBe(11.25);
  });
});

describe('Paczka 137 – wyciszenie węzła (admin)', () => {
  beforeEach(wyczyscBaze);
  afterAll(rozlacz);

  it('włączenie z powodem: zapis, dziennik z liczbą kont płacących; wyłączenie czyści', async () => {
    const a = await utworzWezel();
    const admin = await prisma().user.create({ data: { email: `admin-${Date.now()}@verris.pl`, passwordHash: 'x', role: 'ADMIN' } });
    const plan = await utworzPlan({ productKind: 'HOSTING' });
    const k = await utworzKonto({ serverId: a.id, planId: plan.id });
    await prisma().subscription.update({ where: { id: k.subscription.id }, data: { status: SubscriptionStatus.ACTIVE, priceAmount: 45 } });
    const p = prisma() as never;
    const s = new WyciszenieWezlaService(p, new AuditService(p), statusu() as never);

    const r = await s.ustaw(a.id, { wyciszonyDo: new Date(Date.now() + 2 * 86_400_000).toISOString(), powod: 'Węzeł testowy bez licencji' }, admin.id);
    expect(r).toMatchObject({ wyciszeniePowod: 'Węzeł testowy bez licencji', kontaPlacace: 1 });
    const wpis = await prisma().auditLog.findFirstOrThrow({ where: { action: 'ADMIN_NODE_MUTED' } });
    expect(wpis).toMatchObject({ actorUserId: admin.id, details: expect.objectContaining({ serverId: a.id, kontaPlacace: 1 }) });

    await s.ustaw(a.id, { wyciszonyDo: null }, admin.id);
    expect(await prisma().server.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ wyciszonyDo: null, wyciszeniePowod: null });
    expect(await prisma().auditLog.count({ where: { action: 'ADMIN_NODE_UNMUTED' } })).toBe(1);
  });
});

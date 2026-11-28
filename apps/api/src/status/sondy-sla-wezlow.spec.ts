import { scalPoJednostkach, scalPoKluczu, stanDnia, stanUslugiWezlow } from './status-historia.js';
import { celSondyWezla, SondyWezlowService } from './sondy-wezlow.js';
import { ProbeIngestService } from './probe-ingest.service.js';
import { incydentWyciszony, wezelWyciszony } from './wyciszenie.js';
import { WyciszenieWezlaService } from './wyciszenie-wezla.js';
import { AlarmyService } from '../alarmy/alarmy.service.js';
import { cooldownAlarmuStraznika, kluczAlarmuStraznika } from '../servers/straznik-wezla.service.js';

/**
 * Paczka 137 — sondy i SLA per węzeł: „sonda ma sprawdzać wszystkie serwery, a nie jeden i niszczyć SLA”, bez
 * czerwonego statusu i ntfy, gdy leży węzeł testowy.
 */

const w = (key: string, jednostka: string, total: number, success: number, latencyWeighted = 0) => ({ key, jednostka, total, success, latencyWeighted });

describe('historia usługi ważona węzłami', () => {
  it('jeden węzeł – wynik identyczny jak dotychczasowe scalanie próbek', () => {
    const wiersze = [w('d1', 'A', 2880, 2850, 2880 * 100), w('d1', 'A', 100, 100, 100 * 50)];
    expect(scalPoJednostkach(wiersze).get('d1')).toEqual(scalPoKluczu(wiersze).get('d1'));
  });

  it('węzeł z trzema sondami nie waży trzy razy więcej niż węzeł z jedną', () => {
    // Węzeł A leży (3 sondy, 0%), węzeł B działa (1 sonda, 100%).
    const wiersze = [w('d1', 'A', 2880, 0), w('d1', 'A', 2880, 0), w('d1', 'A', 2880, 0), w('d1', 'B', 2880, 2880)];
    const stare = scalPoKluczu(wiersze).get('d1')!;
    const nowe = scalPoJednostkach(wiersze).get('d1')!;
    expect(stare.success / stare.total).toBe(0.25);
    expect(nowe.success / nowe.total).toBe(0.5);
    expect(nowe.total).toBe(4 * 2880);
    expect(Number.isInteger(nowe.success)).toBe(true);
  });

  it('jednostka bez próbek w danym dniu nie zaniża dostępności', () => {
    const r = scalPoJednostkach([w('d1', 'A', 0, 0), w('d1', 'B', 1000, 1000)]);
    expect(stanDnia(r.get('d1'))).toBe('OK');
  });
});

describe('stan „Stron klientów” z wielu węzłów', () => {
  it('jeden z dwóch węzłów leży: częściowa awaria z komunikatem, nie DOWN całej usługi', () => {
    expect(stanUslugiWezlow('strony', ['OK', 'DOWN'])).toEqual({ state: 'DEGRADED', komunikat: 'Problem dotyczy części stron – pozostałe działają.' });
  });
  it('wszystkie węzły leżą: awaria', () => {
    expect(stanUslugiWezlow('strony', ['DOWN', 'DOWN'])).toEqual({ state: 'DOWN', komunikat: null });
  });
  it('jedyny węzeł leży: awaria (jak dotąd)', () => {
    expect(stanUslugiWezlow('strony', ['DOWN']).state).toBe('DOWN');
  });
  it('węzeł wyciszony nie liczy się do stanu; sam wyciszony – prace serwisowe', () => {
    expect(stanUslugiWezlow('strony', ['OK', 'MAINTENANCE'])).toEqual({ state: 'OK', komunikat: 'Część serwerów jest w pracach serwisowych – pozostałe działają.' });
    expect(stanUslugiWezlow('strony', ['DOWN', 'MAINTENANCE']).state).toBe('DOWN');
    expect(stanUslugiWezlow('strony', ['MAINTENANCE'])).toEqual({ state: 'MAINTENANCE', komunikat: 'Trwają prace serwisowe.' });
  });
  it('spowolnienie bez awarii: DEGRADED bez komunikatu o części', () => {
    expect(stanUslugiWezlow('poczta', ['OK', 'DEGRADED'])).toEqual({ state: 'DEGRADED', komunikat: null });
    expect(stanUslugiWezlow('poczta', ['OK', 'DOWN']).komunikat).toBe('Problem dotyczy części skrzynek – pozostałe działają.');
  });
});

describe('cel sondy węzła', () => {
  it('FQDN węzła → HTTPS; bez FQDN – daHost; sam IP → HTTP (bez certyfikatu na IP)', () => {
    expect(celSondyWezla({ hostname: 'T1.hvln.pl ', daHost: null, ipAddress: '1.2.3.4' })).toEqual({ kind: 'HTTPS', target: 'https://t1.hvln.pl/' });
    expect(celSondyWezla({ hostname: 't1', daHost: 'da.example.net', ipAddress: '1.2.3.4' })).toEqual({ kind: 'HTTPS', target: 'https://da.example.net/' });
    expect(celSondyWezla({ hostname: '1.2.3.4', daHost: null, ipAddress: '1.2.3.4' })).toEqual({ kind: 'HTTP', target: 'http://1.2.3.4/' });
    expect(celSondyWezla({ hostname: null, daHost: null, ipAddress: '2a01::1' })).toEqual({ kind: 'HTTP', target: 'http://[2a01::1]/' });
  });
});

describe('automatyczne sondy węzłów', () => {
  function setup(serwery: unknown[]) {
    const create = vi.fn().mockImplementation(async ({ data }) => ({ id: `p-${data.serverId}`, ...data }));
    const update = vi.fn().mockResolvedValue({});
    const prisma = { server: { findMany: vi.fn().mockResolvedValue(serwery) }, serviceProbe: { create, update } };
    const audit = { record: vi.fn() };
    const status = { invalidate: vi.fn() };
    return { s: new SondyWezlowService(prisma as never, audit as never, status as never), create, update, status };
  }

  it('każdy węzeł bez sondy dostaje jedną; węzeł z ręczną sondą o tym celu – nie; stara sonda automatyczna wyłączona', async () => {
    const { s, create, update, status } = setup([
      { id: 'a', hostname: 'a.example.net', daHost: null, ipAddress: '1.1.1.1', probes: [] },
      { id: 'b', hostname: 'b.example.net', daHost: null, ipAddress: '1.1.1.2', probes: [{ id: 'r', kind: 'HTTPS', target: 'https://b.example.net/', automatyczna: false, isEnabled: true }] },
      { id: 'c', hostname: 'c2.example.net', daHost: null, ipAddress: '1.1.1.3', probes: [{ id: 'old', kind: 'HTTPS', target: 'https://c.example.net/', automatyczna: true, isEnabled: true }] },
    ]);
    expect(await s.synchronizuj()).toEqual({ zalozone: 2, wylaczone: 1 });
    expect(create.mock.calls.map((c) => c[0].data)).toEqual([
      expect.objectContaining({ serverId: 'a', kind: 'HTTPS', target: 'https://a.example.net/', automatyczna: true, severity: 'MAJOR', isPublic: true }),
      expect.objectContaining({ serverId: 'c', target: 'https://c2.example.net/', automatyczna: true }),
    ]);
    expect(update).toHaveBeenCalledWith({ where: { id: 'old' }, data: { isEnabled: false } });
    expect(status.invalidate).toHaveBeenCalled();
  });

  it('drugi przebieg (sonda już jest) niczego nie zakłada; wyłączona przez admina sonda automatyczna zostaje wyłączona', async () => {
    const { s, create, update } = setup([
      { id: 'a', hostname: 'a.example.net', daHost: null, ipAddress: '1.1.1.1', probes: [{ id: 'x', kind: 'HTTPS', target: 'https://a.example.net/', automatyczna: true, isEnabled: false }] },
    ]);
    expect(await s.synchronizuj()).toEqual({ zalozone: 0, wylaczone: 0 });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('sonda wyciszonego węzła', () => {
  function setup(wyciszonyDo: Date | null, consecutiveFailures = 1) {
    const sonda = { id: 'p1', serverId: 's1', kind: 'HTTPS', target: 'https://t1.example.net/', severity: 'MAJOR', isEnabled: true, server: { wyciszonyDo } };
    const prisma = {
      serviceProbe: {
        findUnique: vi.fn().mockResolvedValue(sonda),
        update: vi.fn().mockResolvedValue({ consecutiveFailures: consecutiveFailures + 1 }),
      },
      probeSample: { upsert: vi.fn().mockResolvedValue({}) },
      probeIncident: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async ({ data }) => ({ id: 'i1', startedAt: new Date(), ...data })),
      },
    };
    const webhooks = { enqueue: vi.fn() };
    const audit = { record: vi.fn() };
    return { s: new ProbeIngestService(prisma as never, audit as never, webhooks as never), prisma, webhooks };
  }
  const teraz = new Date('2026-11-29T12:00:00Z');

  it('otwiera incydent (SLA się liczy), ale bez webhooka; próbka oznaczona jako wyciszona', async () => {
    const { s, prisma, webhooks } = setup(new Date('2026-11-30T12:00:00Z'));
    await s.ingestSample('p1', { ok: false, latencyMs: 5000, errorCode: 'timeout' }, teraz);
    expect(prisma.probeSample.upsert.mock.calls[0][0].create.wyciszona).toBe(true);
    expect(prisma.probeIncident.create).toHaveBeenCalledTimes(1);
    expect(prisma.probeIncident.create.mock.calls[0][0].data.detectionMeta.wyciszony).toBe(true);
    expect(webhooks.enqueue).not.toHaveBeenCalled();
  });

  it('wyciszenie, które minęło, nie działa: webhook idzie, próbka publiczna', async () => {
    const { s, prisma, webhooks } = setup(new Date('2026-11-28T12:00:00Z'));
    await s.ingestSample('p1', { ok: false, latencyMs: 5000, errorCode: 'timeout' }, teraz);
    expect(prisma.probeSample.upsert.mock.calls[0][0].create.wyciszona).toBe(false);
    expect(webhooks.enqueue).toHaveBeenCalledWith('INCIDENT_CREATED', expect.anything());
  });

  it('pomocnicze: wezelWyciszony / incydentWyciszony', () => {
    expect(wezelWyciszony({ wyciszonyDo: new Date('2026-11-30') }, teraz)).toBe(true);
    expect(wezelWyciszony({ wyciszonyDo: null }, teraz)).toBe(false);
    expect(wezelWyciszony(null, teraz)).toBe(false);
    expect(incydentWyciszony({ wyciszony: true })).toBe(true);
    expect(incydentWyciszony({ consecutiveFailures: 2 })).toBe(false);
  });
});

describe('alarm węzła wyciszonego', () => {
  function setup(wyciszonyDo: Date | null) {
    const prisma = {
      auditLog: { findFirst: vi.fn().mockResolvedValue(null) },
      server: { findUnique: vi.fn().mockResolvedValue({ wyciszonyDo }) },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 'a1', email: 'a@verris.pl', firstName: 'A' }]) },
      notification: { createMany: vi.fn().mockResolvedValue({}) },
    };
    const mailer = { send: vi.fn().mockResolvedValue(undefined) };
    const audit = { record: vi.fn() };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    const config = { get: (k: string) => (k === 'alertPushUrl' ? 'https://ntfy.sh/verris-test' : undefined) };
    return { a: new AlarmyService(prisma as never, mailer as never, audit as never, config as never), prisma, mailer, fetchMock, audit };
  }
  afterEach(() => vi.unstubAllGlobals());
  const alarm = { klucz: 'straznik:s1:usluga:lsws:nie_naprawiono', tytul: 'Węzeł t1: AWARIA', tresc: 'x', link: '/nodes/s1', waga: 'krytyczny' as const, serverId: 's1' };

  it('wyciszony: tylko panel (z dopiskiem), bez e-maila i ntfy', async () => {
    const { a, prisma, mailer, fetchMock, audit } = setup(new Date(Date.now() + 3_600_000));
    expect(await a.wyslij(alarm)).toBe(true);
    expect(prisma.notification.createMany.mock.calls[0][0].data[0].title).toBe('[węzeł wyciszony] Węzeł t1: AWARIA');
    expect(mailer.send).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audit.record.mock.calls[0][0].details).toMatchObject({ serverId: 's1', wyciszony: true });
  });

  it('niewyciszony: panel, e-mail i ntfy jak dotąd', async () => {
    const { a, mailer, fetchMock } = setup(null);
    await a.wyslij(alarm);
    expect(mailer.send).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('klucz alarmu strażnika', () => {
  it('bez UUID zdarzenia – węzeł, rodzaj, stan; krytyczny co 6 h, reszta raz na dobę', () => {
    expect(kluczAlarmuStraznika('s1', 'usluga:lsws', 'nie_naprawiono')).toBe('straznik:s1:usluga:lsws:nie_naprawiono');
    expect(cooldownAlarmuStraznika('krytyczny')).toBe(360);
    expect(cooldownAlarmuStraznika('info')).toBe(1440);
  });
});

describe('wyciszenie węzła – walidacja', () => {
  function setup() {
    const prisma = {
      server: {
        findUnique: vi.fn().mockResolvedValue({ id: 's1', name: 't1', wyciszonyDo: null, wyciszeniePowod: null }),
        update: vi.fn().mockImplementation(async ({ data }) => data),
      },
      subscription: { count: vi.fn().mockResolvedValue(2) },
    };
    const audit = { record: vi.fn() };
    const status = { invalidate: vi.fn() };
    return { s: new WyciszenieWezlaService(prisma as never, audit as never, status as never), prisma, audit, status };
  }
  const teraz = new Date('2026-11-29T12:00:00Z');

  it('wymaga powodu, daty w przyszłości i najwyżej 30 dni', async () => {
    const { s } = setup();
    await expect(s.ustaw('s1', { wyciszonyDo: '2026-12-01T00:00:00Z', powod: ' ' }, 'adm', teraz)).rejects.toThrow('Podaj powód');
    await expect(s.ustaw('s1', { wyciszonyDo: '2026-11-28T00:00:00Z', powod: 'test' }, 'adm', teraz)).rejects.toThrow('w przyszłości');
    await expect(s.ustaw('s1', { wyciszonyDo: '2027-01-15T00:00:00Z', powod: 'test' }, 'adm', teraz)).rejects.toThrow('30 dni');
  });

  it('włączenie: zapis, dziennik z liczbą kont płacących, odświeżenie statusu; wyłączenie czyści pola', async () => {
    const { s, prisma, audit, status } = setup();
    const r = await s.ustaw('s1', { wyciszonyDo: '2026-12-05T00:00:00Z', powod: 'LiteSpeed bez licencji – beta' }, 'adm', teraz);
    expect(r).toMatchObject({ wyciszeniePowod: 'LiteSpeed bez licencji – beta', kontaPlacace: 2 });
    expect(audit.record.mock.calls[0][0]).toMatchObject({ action: 'ADMIN_NODE_MUTED', actorUserId: 'adm', details: { serverId: 's1', kontaPlacace: 2 } });
    expect(status.invalidate).toHaveBeenCalled();
    await s.ustaw('s1', { wyciszonyDo: null }, 'adm', teraz);
    expect(prisma.server.update.mock.calls[1][0].data).toEqual({ wyciszonyDo: null, wyciszeniePowod: null });
    expect(audit.record.mock.calls[1][0].action).toBe('ADMIN_NODE_UNMUTED');
  });
});

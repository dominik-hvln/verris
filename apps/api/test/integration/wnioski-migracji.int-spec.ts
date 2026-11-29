import { ConflictException } from '@nestjs/common';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { MigrationOrchestratorService } from '../../src/subscriptions/migration-orchestrator.service.js';
import { MigrationWorkerScheduler } from '../../src/subscriptions/migration-worker.scheduler.js';
import { OdtworzenieNaWezleService } from '../../src/subscriptions/odtworzenie-na-wezle.service.js';
import { ZmianaWlascicielaService } from '../../src/subscriptions/zmiana-wlasciciela.service.js';
import { OpiekaZgloszenService } from '../../src/tickets/opieka-zgloszen.service.js';
import { TicketsService } from '../../src/tickets/tickets.service.js';
import { prisma, rozlacz, utworzKonto, utworzPlan, utworzWezel, wyczyscBaze } from './setup.js';

/**
 * Wnioski o migrację (stary flow G-6/G-7): po 20 obsłużonych wnioskach w historii nowe nie były
 * już przetwarzane (harmonogram brał 20 najstarszych w ogóle), a nakładające się przebiegi robiły
 * drugą kopię i drugie zgłoszenie.
 */
let kopie = 0;
const uslugi = () => {
  const p = prisma() as never;
  const audit = new AuditService(p);
  const mailer = { send: async () => ({}) };
  const nic = { get: () => undefined, create: async () => undefined, supportSuggestion: async () => null };
  const tickets = new TicketsService(p, mailer as never, nic as never, null as never, audit, nic as never, new OpiekaZgloszenService(p, mailer as never, nic as never, audit, nic as never, nic as never));
  return new MigrationWorkerScheduler(
    p,
    { createHostingSiteBackupNow: async () => { kopie += 1; await new Promise((r) => setTimeout(r, 50)); } } as never,
    audit, mailer as never, null as never, tickets,
  );
};

describe('Wnioski o migrację', () => {
  beforeEach(async () => {
    await wyczyscBaze();
    kopie = 0;
  });
  afterAll(rozlacz);

  it('nowy wniosek po 20 obsłużonych jest przetworzony; dwa przebiegi naraz – jedna kopia i jedno zgłoszenie', async () => {
    const wezel = await utworzWezel();
    const plan = await utworzPlan({ productKind: 'HOSTING' });
    const k = await utworzKonto({ serverId: wezel.id, planId: plan.id });
    for (let i = 0; i < 20; i++) {
      const r = await prisma().subscriptionEvent.create({
        data: { subscriptionId: k.subscription.id, type: 'MIGRATION_INTERNAL_REQUESTED', details: {}, createdAt: new Date(Date.now() - (100 - i) * 60_000) },
      });
      await prisma().subscriptionEvent.create({ data: { subscriptionId: k.subscription.id, type: 'MIGRATION_INTERNAL_QUEUED', details: { requestId: r.id } } });
    }
    const nowy = await prisma().subscriptionEvent.create({ data: { subscriptionId: k.subscription.id, type: 'MIGRATION_INTERNAL_REQUESTED', details: {} } });
    const s = uslugi();
    await Promise.all([s.processQueuedMigrations(), s.processQueuedMigrations()]);
    expect(kopie).toBe(1);
    const obsluga = await prisma().subscriptionEvent.findMany({ where: { type: 'MIGRATION_INTERNAL_QUEUED', details: { path: ['requestId'], equals: nowy.id } } });
    expect(obsluga).toHaveLength(1);
    expect(await prisma().ticket.count({ where: { userId: k.user.id } })).toBe(1);
  });
});

/**
 * PB-44 (recenzja) — migracja wewnętrzna zlecana przez operatora:
 * 1) powód operatora i id węzła nie trafiają do klienta (ani w treści zgłoszenia, ani w historii migracji usługi),
 * 2) drugi wniosek dla tej samej usługi, gdy pierwszy jest otwarty, dostaje 409 — także gdy dwa przychodzą naraz.
 */
describe('Migracja wewnętrzna zlecana przez operatora (PB-44)', () => {
  const orkiestrator = () => {
    const p = prisma() as never;
    return new MigrationOrchestratorService(p, null as never, new AuditService(p), null as never, null as never, null as never, null as never);
  };
  const POWOD = 'Węzeł n1 przeciążony – zgłoszenie #12';

  beforeEach(async () => {
    await wyczyscBaze();
    kopie = 0;
  });
  afterAll(rozlacz);

  async function przygotuj() {
    const plan = await utworzPlan({ productKind: 'HOSTING' });
    const zrodlo = await utworzWezel();
    const cel = await utworzWezel();
    const k = await utworzKonto({ serverId: zrodlo.id, planId: plan.id });
    const operator = await prisma().user.create({ data: { email: `operator-${Date.now()}@test.verris.pl`, passwordHash: 'x', role: 'STAFF' } });
    return { cel, k, operator };
  }

  it('klient nie widzi powodu operatora, węzła ani operatora – w zgłoszeniu i w historii migracji', async () => {
    const { cel, k, operator } = await przygotuj();
    const o = orkiestrator();
    await o.requestInternalMigrationByAdmin(k.subscription.id, operator.id, { targetServerId: cel.id, notes: POWOD });
    await uslugi().processQueuedMigrations();

    const zgloszenie = await prisma().ticket.findFirstOrThrow({ where: { userId: k.user.id } });
    expect(zgloszenie.message).not.toContain(POWOD);
    expect(zgloszenie.message).not.toContain(cel.id);
    expect(zgloszenie.message).toContain(k.account.domain);

    const dlaKlienta = JSON.stringify(await o.listMigrationTimelineForUser(k.subscription.id, k.user.id));
    for (const sekret of [POWOD, cel.id, operator.id, k.account.daUsername]) expect(dlaKlienta).not.toContain(sekret);
    expect(dlaKlienta).toContain(zgloszenie.id);

    // Obsługa nadal widzi wszystko (historia na karcie usługi w panelu staff/admin).
    const dlaObslugi = JSON.stringify(await o.listMigrationTimelineForAdmin(k.subscription.id));
    for (const jawne of [POWOD, cel.id, operator.id]) expect(dlaObslugi).toContain(jawne);
  });

  it('drugi wniosek przy otwartym → 409; dwa naraz → jeden wniosek; po porażce albo zamkniętym zgłoszeniu można zlecić znowu', async () => {
    const { cel, k, operator } = await przygotuj();
    const o = orkiestrator();
    const zlec = () => o.requestInternalMigrationByAdmin(k.subscription.id, operator.id, { targetServerId: cel.id, notes: POWOD });
    const wnioski = () => prisma().subscriptionEvent.count({ where: { subscriptionId: k.subscription.id, type: 'MIGRATION_INTERNAL_REQUESTED' } });

    const naraz = await Promise.allSettled([zlec(), zlec()]);
    expect(naraz.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const odrzucony = naraz.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(odrzucony.reason).toBeInstanceOf(ConflictException);
    expect(await wnioski()).toBe(1);

    // Obsłużony przez worker (zgłoszenie otwarte) — nadal otwarty.
    await uslugi().processQueuedMigrations();
    await expect(zlec()).rejects.toThrow(ConflictException);

    // Zgłoszenie zamknięte → przeniesienie zakończone, można zlecić kolejne.
    await prisma().ticket.updateMany({ where: { userId: k.user.id }, data: { status: 'CLOSED' } });
    const drugi = await zlec();
    expect(await wnioski()).toBe(2);

    // Porażka kopii przed migracją zamyka wniosek.
    await prisma().subscriptionEvent.create({
      data: { subscriptionId: k.subscription.id, type: 'MIGRATION_INTERNAL_FAILED', details: { requestId: drugi.migrationId, stage: 'pre_backup' } },
    });
    await expect(zlec()).resolves.toMatchObject({ ok: true });
    expect(await wnioski()).toBe(3);
  });
});

/**
 * Paczka 141 (G-7) — „Migracja na inny węzeł” w panelu dawała tylko kopię w DirectAdminie i zgłoszenie (29.11 na t1:
 * „otworzył się ticket, zamiast zrobić się automatycznie”). Teraz łańcuch zadań: eksport na źródle → odtworzenie na
 * celu (H-16) → przepięcie (NodeTasksService, testy H-16) → COMPLETED. Bez zgłoszenia i bez kopii DA w workerze.
 */
describe('Przeniesienie konta między węzłami – automat (paczka 141)', () => {
  const POWOD = 'Wygasła licencja na t1 – przenosimy klienta';
  const uslugiAuto = () => {
    const p = prisma() as never;
    const audit = new AuditService(p);
    const mailer = { send: async () => ({}) };
    const nic = { get: () => undefined, create: async () => undefined, supportSuggestion: async () => null };
    const tickets = new TicketsService(p, mailer as never, nic as never, null as never, audit, nic as never, new OpiekaZgloszenService(p, mailer as never, nic as never, audit, nic as never, nic as never));
    const offsite = { odtworzeniePotrzebujeDanychZrodla: async () => false };
    const przeniesienie = new OdtworzenieNaWezleService(p, audit, offsite as never);
    return new MigrationWorkerScheduler(
      p,
      { createHostingSiteBackupNow: async () => { kopie += 1; } } as never,
      audit, mailer as never, null as never, tickets, przeniesienie,
    );
  };
  const orkiestrator = () => {
    const p = prisma() as never;
    return new MigrationOrchestratorService(p, null as never, new AuditService(p), null as never, null as never, null as never, null as never);
  };

  beforeEach(async () => {
    await wyczyscBaze();
    kopie = 0;
  });
  afterAll(rozlacz);

  async function przygotuj() {
    const plan = await utworzPlan({ productKind: 'HOSTING' });
    const zrodlo = await utworzWezel({ hostname: 't1.verris.net' });
    const cel = await utworzWezel({ hostname: 't2.verris.net' });
    const k = await utworzKonto({ serverId: zrodlo.id, planId: plan.id });
    const operator = await prisma().user.create({ data: { email: `operator-${Date.now()}@test.verris.pl`, passwordHash: 'x', role: 'STAFF' } });
    const zlec = () => orkiestrator().requestInternalMigrationByAdmin(k.subscription.id, operator.id, { targetServerId: cel.id, notes: POWOD });
    const zdarzenia = async (type: string) =>
      prisma().subscriptionEvent.findMany({ where: { subscriptionId: k.subscription.id, type }, orderBy: { createdAt: 'asc' } });
    const zadania = async () => prisma().nodeTask.findMany({ where: { accountId: k.account.id }, orderBy: { createdAt: 'asc' } });
    return { zrodlo, cel, k, operator, zlec, zdarzenia, zadania };
  }

  it('eksport → odtworzenie → potwierdzenie przeniesienia; bez zgłoszenia i bez kopii DA; drugi wniosek w trakcie = 409', async () => {
    const { zrodlo, cel, k, operator, zlec, zdarzenia, zadania } = await przygotuj();
    const s = uslugiAuto();
    const wniosek = await zlec();
    await s.processQueuedMigrations();

    // 1. Eksport na węźle ŹRÓDŁOWYM.
    let t = await zadania();
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ serverId: zrodlo.id, kind: 'OFFSITE_RESTORE', status: 'QUEUED', requestedById: operator.id });
    expect(t[0].payload).toMatchObject({ mode: 'eksport', daUser: k.account.daUsername, przeniesienie: '1', migracja: wniosek.migrationId, celServerId: cel.id });
    expect((await zdarzenia('MIGRATION_INTERNAL_QUEUED'))[0].details).toMatchObject({ requestId: wniosek.migrationId, automatyczna: true, stage: 'eksport' });
    expect(await prisma().ticket.count({ where: { userId: k.user.id } })).toBe(0);
    expect(kopie).toBe(0);
    await expect(zlec()).rejects.toThrow(ConflictException);

    // Zadanie w toku — kolejne przebiegi nic nie dokładają.
    await s.processQueuedMigrations();
    expect(await zadania()).toHaveLength(1);

    // 2. Eksport gotowy → odtworzenie na węźle DOCELOWYM z prefiksu źródła i IP celu.
    await prisma().nodeTask.update({
      where: { id: t[0].id },
      data: { status: 'COMPLETED', outputLog: `log\nVERRIS-OFFSITE-EXPORTED ${k.account.daUsername} user.admin.${k.account.daUsername}.tar.zst\n` },
    });
    await s.processQueuedMigrations();
    t = await zadania();
    expect(t).toHaveLength(2);
    expect(t[1]).toMatchObject({ serverId: cel.id, status: 'QUEUED' });
    expect(t[1].payload).toMatchObject({
      mode: 'restore',
      archive: `user.admin.${k.account.daUsername}.tar.zst`,
      sourcePrefix: 'nodes/t1',
      ip: cel.ipAddress,
      przeniesienie: '1',
      migracja: wniosek.migrationId,
    });
    expect(await zdarzenia('MIGRATION_INTERNAL_RESTORE_QUEUED')).toHaveLength(1);
    await s.processQueuedMigrations();
    expect(await zadania()).toHaveLength(2);
    await expect(zlec()).rejects.toThrow(ConflictException);
    // W trakcie przeniesienia nie wolno zmienić właściciela usługi (konto zmienia węzeł).
    const zmiana = new ZmianaWlascicielaService(prisma() as never, { send: async () => ({}) } as never, { get: () => 'https://panel.test' } as never);
    const nowy = await prisma().user.create({ data: { email: `nowy-${Date.now()}@test.verris.pl`, passwordHash: 'x' } });
    expect((await zmiana.podglad(k.subscription.id, nowy.email)).odmowy).toContain('Trwa przeniesienie konta na inny serwer – poczekaj, aż się zakończy.');

    // 3. Węzeł docelowy potwierdził konto, NodeTasksService przepiął je (tu symulacja przepięcia) → COMPLETED.
    await prisma().nodeTask.update({ where: { id: t[1].id }, data: { status: 'COMPLETED' } });
    await prisma().account.update({ where: { id: k.account.id }, data: { serverId: cel.id } });
    await s.processQueuedMigrations();
    expect((await zdarzenia('MIGRATION_INTERNAL_COMPLETED'))[0].details).toMatchObject({ requestId: wniosek.migrationId, toServerId: cel.id });
    await s.processQueuedMigrations();
    expect(await zdarzenia('MIGRATION_INTERNAL_COMPLETED')).toHaveLength(1);

    // Klient widzi przebieg bez zadań, węzłów i powodu operatora.
    const dlaKlienta = JSON.stringify(await orkiestrator().listMigrationTimelineForUser(k.subscription.id, k.user.id));
    for (const sekret of [POWOD, cel.id, zrodlo.id, t[0].id, t[1].id, operator.id]) expect(dlaKlienta).not.toContain(sekret);
    expect(dlaKlienta).toContain('MIGRATION_INTERNAL_COMPLETED');
    expect((await zmiana.podglad(k.subscription.id, nowy.email)).odmowy).not.toContain('Trwa przeniesienie konta na inny serwer – poczekaj, aż się zakończy.');

    // Po zakończeniu można zlecić kolejne przeniesienie (np. z powrotem).
    await prisma().account.update({ where: { id: k.account.id }, data: { serverId: zrodlo.id } });
    await expect(zlec()).resolves.toMatchObject({ ok: true });
  });

  it('nieudany eksport → FAILED z przyczyną dla obsługi, wniosek zamknięty', async () => {
    const { k, zlec, zdarzenia, zadania } = await przygotuj();
    const s = uslugiAuto();
    const wniosek = await zlec();
    await s.processQueuedMigrations();
    const [eks] = await zadania();
    await prisma().nodeTask.update({ where: { id: eks.id }, data: { status: 'FAILED', outputLog: '[FAIL] wysłanie kopii konta x do magazynu off-site nieudane' } });
    await s.processQueuedMigrations();
    const [f] = await zdarzenia('MIGRATION_INTERNAL_FAILED');
    expect(f.details).toMatchObject({ requestId: wniosek.migrationId, stage: 'eksport' });
    expect(String((f.details as { error: string }).error)).toContain('magazynu off-site');
    expect(await zadania()).toHaveLength(1);
    expect(JSON.stringify(await orkiestrator().listMigrationTimelineForUser(k.subscription.id, k.user.id))).not.toContain('magazynu');
    await expect(zlec()).resolves.toMatchObject({ ok: true });
  });

  it('eksport bez znacznika albo odtworzenie bez przepięcia konta → FAILED (konto zostaje na starym węźle)', async () => {
    const { zrodlo, k, zlec, zdarzenia, zadania } = await przygotuj();
    const s = uslugiAuto();
    await zlec();
    await s.processQueuedMigrations();
    const [eks] = await zadania();
    await prisma().nodeTask.update({ where: { id: eks.id }, data: { status: 'COMPLETED', outputLog: 'VERRIS-OFFSITE-EXPORTED innyuser user.admin.innyuser.tar.zst' } });
    await s.processQueuedMigrations();
    expect((await zdarzenia('MIGRATION_INTERNAL_FAILED'))[0].details).toMatchObject({ stage: 'eksport' });

    await zlec();
    await s.processQueuedMigrations();
    const eks2 = (await zadania()).at(-1)!;
    await prisma().nodeTask.update({ where: { id: eks2.id }, data: { status: 'COMPLETED', outputLog: `VERRIS-OFFSITE-EXPORTED ${k.account.daUsername} user.admin.${k.account.daUsername}.tar.gz` } });
    await s.processQueuedMigrations();
    const odtw = (await zadania()).at(-1)!;
    await prisma().nodeTask.update({ where: { id: odtw.id }, data: { status: 'COMPLETED' } });
    await s.processQueuedMigrations();
    const bledy = await zdarzenia('MIGRATION_INTERNAL_FAILED');
    expect(bledy.at(-1)!.details).toMatchObject({ stage: 'odtworzenie' });
    expect((await prisma().account.findUniqueOrThrow({ where: { id: k.account.id } })).serverId).toBe(zrodlo.id);
  });

  it('węzeł źródłowy nie działa → FAILED od razu (zostaje „Odtwórz na innym węźle”)', async () => {
    const { zrodlo, zlec, zdarzenia, zadania } = await przygotuj();
    await prisma().server.update({ where: { id: zrodlo.id }, data: { status: 'OFFLINE' } });
    await zlec();
    await uslugiAuto().processQueuedMigrations();
    expect(await zadania()).toHaveLength(0);
    expect(String(((await zdarzenia('MIGRATION_INTERNAL_FAILED'))[0].details as { error: string }).error)).toContain('Węzeł źródłowy nie działa');
  });
});

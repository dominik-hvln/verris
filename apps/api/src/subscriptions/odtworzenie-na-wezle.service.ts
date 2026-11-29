import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { NodeTaskKind, NodeTaskStatus, ServerStatus } from '@verris/database';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import { HostingResourceActions } from '../common/audit/audit.actions.js';
import { ARCHIVE_RE, SNAPSHOT_RE, archiwaZLogu } from './offsite-restore.service.js';
import { BackupOffsiteService } from '../servers/backup-offsite.service.js';

/**
 * H-16 — odtworzenie konta z kopii off-site na INNYM węźle (awaria/utrata węzła źródłowego).
 * Operator (tylko ADMIN) wybiera węzeł docelowy, zadanie OFFSITE_RESTORE idzie na ten węzeł i czyta
 * kopie spod prefiksu węzła źródłowego (`nodes/<hostname -s>` — ten sam układ co node-offsite-backup.sh).
 * Źródło na wspólnych danych floty: węzeł docelowy czyta je swoim remote'em. Źródło z własnymi danymi (audyt 13.10,
 * #11): węzeł docelowy dostaje na czas zadania subkonto tylko do odczytu i crypt źródła. DA odtwarza konto z IP węzła docelowego
 * (ip_choice=select, dokumentacja DA), a po sukcesie NodeTasksService przepina konto na nowy węzeł.
 * DNS domen klienta przełącza się razem z kontem tylko przy zewnętrznym DNS (klaster) — inaczej
 * operator zmienia serwery nazw według checklisty w panelu.
 */
@Injectable()
export class OdtworzenieNaWezleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly offsite?: BackupOffsiteService,
  ) {}

  async status(subscriptionId: string) {
    const { account } = await this.konto(subscriptionId);
    const zadania = (
      await this.prisma.nodeTask.findMany({
        where: { accountId: account.id, kind: NodeTaskKind.OFFSITE_RESTORE },
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: { server: { select: { id: true, name: true, hostname: true } } },
      })
    ).filter((t) => (t.payload as { przeniesienie?: string } | null)?.przeniesienie === '1');
    const tryb = (t: (typeof zadania)[number]) => (t.payload as { mode?: string }).mode;
    const lista = zadania.find((t) => tryb(t) === 'list') ?? null;
    const odtw = zadania.find((t) => tryb(t) === 'restore') ?? null;
    const widok = (t: (typeof zadania)[number] | null) =>
      t && {
        id: t.id,
        status: t.status,
        wezel: t.server?.name ?? t.server?.hostname ?? t.serverId,
        archiwum: (t.payload as { archive?: string }).archive ?? null,
        blad: t.status === NodeTaskStatus.FAILED ? przyczynaBledu(t.outputLog, t.errorMessage) : null,
        utworzone: t.createdAt.toISOString(),
        zakonczone: t.completedAt?.toISOString() ?? null,
      };
    return {
      wezelZrodlowy: { id: account.serverId, prefiks: prefiks(account.server?.hostname) },
      wToku: zadania.some((t) => t.status === NodeTaskStatus.QUEUED || t.status === NodeTaskStatus.RUNNING),
      lista: widok(lista),
      archiwa: lista?.status === NodeTaskStatus.COMPLETED ? archiwaZLogu(lista.outputLog ?? '') : [],
      odtworzenie: widok(odtw),
    };
  }

  async lista(subscriptionId: string, actorUserId: string, input: { targetServerId: string; snapshot?: string }) {
    return this.zlec(subscriptionId, actorUserId, input.targetServerId, { mode: 'list', snapshot: snapshotLubNic(input.snapshot) });
  }

  async start(subscriptionId: string, actorUserId: string, input: { targetServerId: string; archive: string; snapshot?: string }) {
    const archive = (input.archive ?? '').trim();
    if (!ARCHIVE_RE.test(archive) || archive.includes('..') || archive.includes('/')) throw new BadRequestException('Nieprawidłowa nazwa archiwum.');
    return this.zlec(subscriptionId, actorUserId, input.targetServerId, { mode: 'restore', archive, snapshot: snapshotLubNic(input.snapshot) });
  }

  /**
   * Paczka 141 (G-7) — przeniesienie konta na inny węzeł bez zgłoszenia, krok 1: świeża kopia konta na węźle
   * ŹRÓDŁOWYM do magazynu off-site (node-account-restore.sh, tryb eksport). Źródło musi działać – po awarii węzła
   * zostaje ścieżka „Odtwórz na innym węźle” z ostatniej kopii nocnej.
   */
  async eksportDoPrzeniesienia(subscriptionId: string, actorUserId: string | null, targetServerId: string, migracja: string) {
    const { account } = await this.konto(subscriptionId);
    if (!account.serverId || targetServerId === account.serverId) throw new BadRequestException('Wybierz inny węzeł niż obecny.');
    if (!prefiks(account.server?.hostname)) throw new BadRequestException('Węzeł źródłowy nie ma nazwy hosta – nie da się ustalić, gdzie leżą jego kopie off-site.');
    const zrodlo = account.server?.status;
    if (zrodlo !== ServerStatus.ACTIVE && zrodlo !== ServerStatus.MAINTENANCE) {
      throw new BadRequestException('Węzeł źródłowy nie działa – użyj „Odtwórz na innym węźle” (ostatnia kopia off-site).');
    }
    const cel = await this.prisma.server.findUnique({ where: { id: targetServerId }, select: { status: true } });
    if (!cel || cel.status !== ServerStatus.ACTIVE) throw new BadRequestException('Węzeł docelowy musi być aktywny.');
    await this.bezOperacjiWToku(account.id);
    return this.prisma.nodeTask.create({
      data: {
        serverId: account.serverId,
        accountId: account.id,
        kind: NodeTaskKind.OFFSITE_RESTORE,
        status: NodeTaskStatus.QUEUED,
        requestedById: actorUserId,
        payload: { mode: 'eksport', daUser: account.daUsername, przeniesienie: '1', migracja, celServerId: targetServerId },
      },
    });
  }

  /** Paczka 141 — krok 2: odtworzenie wyeksportowanej kopii na węźle docelowym (H-16, ten sam tryb restore). */
  async odtworzDoPrzeniesienia(subscriptionId: string, actorUserId: string | null, targetServerId: string, archive: string, migracja: string) {
    if (!ARCHIVE_RE.test(archive) || archive.includes('..') || archive.includes('/')) throw new BadRequestException('Nieprawidłowa nazwa archiwum.');
    return this.zlec(subscriptionId, actorUserId, targetServerId, { mode: 'restore', archive }, { migracja });
  }

  private async bezOperacjiWToku(accountId: string) {
    const wToku = await this.prisma.nodeTask.findFirst({
      where: { accountId, kind: NodeTaskKind.OFFSITE_RESTORE, status: { in: [NodeTaskStatus.QUEUED, NodeTaskStatus.RUNNING] } },
    });
    if (wToku) throw new ConflictException('Operacja na kopii off-site tego konta jest już w toku.');
  }

  private async zlec(
    subscriptionId: string,
    actorUserId: string | null,
    targetServerId: string,
    dane: { mode: 'list' | 'restore'; archive?: string; snapshot?: string },
    dodatkowe: Record<string, string> = {},
  ) {
    const { sub, account } = await this.konto(subscriptionId);
    const src = prefiks(account.server?.hostname);
    if (!src) throw new BadRequestException('Węzeł źródłowy nie ma nazwy hosta – nie da się ustalić, gdzie leżą jego kopie off-site.');
    if (targetServerId === account.serverId) throw new BadRequestException('Wybierz inny węzeł niż obecny.');
    const cel = await this.prisma.server.findUnique({ where: { id: targetServerId } });
    if (!cel || cel.status !== ServerStatus.ACTIVE) throw new BadRequestException('Węzeł docelowy musi być aktywny.');
    await this.bezOperacjiWToku(account.id);
    const payload: Record<string, string> = { ...dodatkowe, mode: dane.mode, daUser: account.daUsername, sourcePrefix: src, przeniesienie: '1' };
    // Audyt 13.10 (#11): źródło z własnymi danymi kopii — węzeł docelowy pobiera subkonto TYLKO DO ODCZYTU źródła
    // i jego klucz crypt na czas zadania (GET /agent/tasks/offsite-restore/zrodlo/:id), sekrety nie trafiają do payloadu.
    if (account.serverId && (await this.offsite?.odtworzeniePotrzebujeDanychZrodla(account.serverId, cel.id))) {
      payload.zrodloServerId = account.serverId;
    }
    if (dane.archive) payload.archive = dane.archive;
    if (dane.snapshot) payload.snapshot = dane.snapshot;
    if (dane.mode === 'restore') payload.ip = cel.ipAddress;
    const task = await this.prisma.nodeTask.create({
      data: { serverId: cel.id, accountId: account.id, kind: NodeTaskKind.OFFSITE_RESTORE, status: NodeTaskStatus.QUEUED, requestedById: actorUserId, payload },
    });
    await this.audit.record({
      action: dane.mode === 'restore' ? HostingResourceActions.ACCOUNT_RESTORE_TO_NODE_QUEUED : HostingResourceActions.HOSTING_OFFSITE_LIST_QUEUED,
      userId: sub.userId,
      actorUserId,
      details: { subscriptionId, accountId: account.id, fromServerId: account.serverId, toServerId: cel.id, ...dane, taskId: task.id },
    });
    return this.status(subscriptionId);
  }

  private async konto(subscriptionId: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { id: subscriptionId }, include: { account: { include: { server: true } } } });
    if (!sub) throw new NotFoundException('Nie znaleziono usługi.');
    if (!sub.account?.daUsername) throw new BadRequestException('Usługa nie ma konta hostingowego.');
    return { sub, account: sub.account };
  }
}

/** Prefiks kopii węzła: `nodes/$(hostname -s)` — pierwsza etykieta nazwy hosta. */
/**
 * Przyczyna nieudanego zadania dla operatora. 13.10 (H-16 na t2) panel pokazywał nagłówek logu
 * („=== Verris task … Command: … ---”), bo komunikat agenta przychodzi spłaszczony do jednej linii.
 * Kolejność: ostatnie [FAIL] → ostatnia linia treści (bez metadanych runnera) → kod wyjścia z „End: … rc=N”.
 */
export function przyczynaBledu(...zrodla: (string | null | undefined)[]): string | null {
  for (const z of zrodla) {
    const i = z?.lastIndexOf('[FAIL]') ?? -1;
    if (z && i >= 0) return z.slice(i).split('\n')[0].trim().slice(0, 300);
  }
  const META = /^(-{3}|={3}|Start:|End:|Command:)/;
  for (const z of zrodla) {
    const linie = (z ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !META.test(l));
    if (linie.length) return linie[linie.length - 1].slice(0, 300);
  }
  for (const z of zrodla) {
    const rc = /End: \S+ rc=(\d+)/.exec(z ?? '')?.[1];
    if (rc) return `Skrypt na węźle zakończył się kodem ${rc} bez komunikatu – log zadania na węźle (/var/log/verris-tasks).`;
  }
  return null;
}

export function prefiks(hostname: string | null | undefined): string | null {
  const krotka = (hostname ?? '').trim().toLowerCase().split('.')[0];
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(krotka) ? `nodes/${krotka}` : null;
}

function snapshotLubNic(s?: string): string | undefined {
  const v = (s ?? '').trim();
  if (!v) return undefined;
  if (!SNAPSHOT_RE.test(v)) throw new BadRequestException('Nieprawidłowa wersja kopii (RRRRMMDD).');
  return v;
}

import { TicketsService } from '../tickets/tickets.service.js';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  MigrationStatus,
  MigrationWorkerJobKind,
  MigrationWorkerJobStatus,
  Prisma,
  Role,
} from '@verris/database';
import * as nodeCrypto from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { DirectAdminService } from '../servers/directadmin.service.js';
import {
  CreateMigrationBundleDto,
  RequestInternalMigrationDto,
  uzupelnijSkrzynke,
} from './dto/migration.dto.js';
import { MigrationPreflightService } from './migration-preflight.service.js';
import { MigrationActions } from '../common/audit/audit.actions.js';
import { resolvePublicHost } from './migration-net.util.js';
import { zdarzeniaUslugiDlaKlienta } from './zdarzenia-klienta.js';

type MigrationViewRow = {
  id: string;
  type: string;
  createdAt: string;
  details: Record<string, unknown> | null;
};

export interface MigrationRequestSummary {
  id: string;
  status: MigrationStatus;
  currentStep: string | null;
  targetDomain: string | null;
  sourcePanelType: string | null;
  needsAttention: boolean;
  attentionReason: string | null;
  cutoverMode: string | null;
  cutoverAt: string | null;
  bytesTransferred: string;
  filesTransferred: number;
  databasesMigrated: number;
  mailboxesMigrated: number;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
  ticketId: string | null;
  /** PB-45 — migracja przygotowana przez obsługę czeka na zgodę klienta do tej chwili (null = nie czeka). */
  consentExpiresAt: string | null;
}

/** Widok pojedynczego kroku dla klienta/staffa (bez sekretów). */
export interface MigrationJobView {
  id: string;
  kind: MigrationWorkerJobKind;
  status: MigrationWorkerJobStatus;
  sequence: number;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  progress: { bytes: string; files: number; note: string | null; at: string } | null;
  integrity: Record<string, unknown> | null;
  /** Wskazówka dla klienta przy zakończonym kroku: `strona-bez-bazy` — test strony bez przeniesionej bazy. */
  uwaga: 'strona-bez-bazy' | null;
  lastHeartbeatAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface MigrationBundleDetail extends MigrationRequestSummary {
  jobs: MigrationJobView[];
}

/** Ile minut ciszy od workera uznajemy za zawieszenie joba (watchdog). */
export const MIGRATION_STALL_MINUTES = 20;

/**
 * P2-06 — ile minut stara strona (WordPress) zostaje w trybie konserwacji po ostatnim kopiowaniu bazy: czas na
 * przełączenie DNS, w którym stary sklep nie przyjmie zamówienia, którego już nie przeniesiemy. Wygasa sam
 * (zegar serwera źródłowego), także gdy worker przerwie pracę. Worker przyjmuje 15–480.
 */
export const OKNO_KONSERWACJI_ZRODLA_MIN = 120;

/**
 * Retencja sekretów migracji (hasła klienta do starego hostingu).
 * Po zakończeniu trzymamy je jeszcze przez okno na delta-sync/cutover, potem
 * kasujemy zaszyfrowany bundle. Awarie kasujemy szybciej (staff ma czas na
 * inspekcję/retry przez reveal-secrets).
 */
export const MIGRATION_SECRET_TTL_COMPLETED_DAYS = 7;
export const MIGRATION_SECRET_TTL_FAILED_DAYS = 3;
/**
 * 14.10 — zlecenie przekazane obsłudze (ATTENTION) trzymało hasła źródła bez limitu. Teraz najwyżej 14 dni od
 * eskalacji; 3 dni wcześniej obsługa dostaje przypomnienie, a przy usunięciu — informację, że hasła trzeba
 * będzie wziąć od klienta jeszcze raz.
 */
export const MIGRATION_SECRET_TTL_ATTENTION_DAYS = 14;
export const MIGRATION_SECRET_PRZYPOMNIENIE_ATTENTION_DAYS = 11;

/** Ile zleceń migracji „w toku" dopuszczamy jednocześnie na jedną subskrypcję. */
export const MIGRATION_MAX_ACTIVE_PER_SUBSCRIPTION = 1;

/** Komunikat dla przyjęcia/odrzucenia zgody, której już nie da się rozpatrzyć (PB-45). */
export const PROSBA_JUZ_ROZPATRZONA = 'Ta prośba o zgodę została już rozpatrzona albo wygasła.';

/**
 * PB-45 — przyjmowanie zgody najpierw rezerwuje szkic (`consentDecidedAt`), potem zakłada skrzynki i kolejkuje.
 * Szkic bez decyzji = DRAFT bez rezerwacji albo z rezerwacją starszą niż godzina (proces padł w trakcie) —
 * tylko taki wolno zamknąć wygaśnięciem lub anulowaniem przez obsługę, żeby dane źródła nie zostały na zawsze.
 */
export const REZERWACJA_ZGODY_MS = 60 * 60 * 1000;
export function szkicBezDecyzji(teraz: Date): { status: MigrationStatus; OR: Prisma.MigrationRequestWhereInput[] } {
  return {
    status: MigrationStatus.DRAFT,
    OR: [{ consentDecidedAt: null }, { consentDecidedAt: { lt: new Date(teraz.getTime() - REZERWACJA_ZGODY_MS) } }],
  };
}

export type StanProsby = 'oczekuje' | 'zaakceptowana' | 'odrzucona' | 'wygasla' | 'anulowana';

/**
 * PB-45 — co się stało z prośbą o zgodę. Jedno źródło dla klienta (MigracjaZaKlientaService) i dla paneli
 * obsługi/admina (szczegóły zlecenia): odrzucenie i wygaśnięcie znaczy `currentStep`, zgodę — `consentDecidedAt`,
 * a anulowanie przez operatora nie zostawia ani jednego, ani drugiego.
 */
export function stanProsbyZgody(
  req: { status: MigrationStatus; currentStep: string | null; consentDecidedAt: Date | null; consentExpiresAt: Date | null },
  teraz: Date,
): StanProsby {
  if (req.status === MigrationStatus.DRAFT) {
    return req.consentExpiresAt && req.consentExpiresAt > teraz ? 'oczekuje' : 'wygasla';
  }
  if (req.currentStep === 'consent-rejected') return 'odrzucona';
  if (req.currentStep === 'consent-expired') return 'wygasla';
  if (req.consentDecidedAt) return 'zaakceptowana';
  return 'anulowana';
}

@Injectable()
export class MigrationOrchestratorService {
  private readonly logger = new Logger(MigrationOrchestratorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly directAdmin: DirectAdminService,
    private readonly preflight: MigrationPreflightService,
    private readonly tickets: TicketsService,
  ) {}

  /**
   * Pre-provisioning baz docelowych w DirectAdmin — wywoływane przez scheduler
   * zaraz po pre-backupie. Dla każdego źródła MySQL tworzymy przez DA API
   * bazę + użytkownika z losowym hasłem (baza jest widoczna w panelu klienta,
   * a creds trafiają zaszyfrowane do bundla: import na nodzie i WP_FIXUP
   * używają ich zamiast root-socketa). Idempotentne: pomija już utworzone.
   */
  async prepareMysqlTargets(migrationRequestId: string): Promise<void> {
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: migrationRequestId },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');

    const bundle = JSON.parse(this.crypto.decrypt(request.sourceBundleEnc)) as {
      mysql?: Array<{ database: string }> | null;
      targets?: { mysql?: Array<{ database: string; username: string; password: string }> };
      [key: string]: unknown;
    };
    const sources = bundle.mysql ?? [];
    if (sources.length === 0) return;
    if (bundle.targets?.mysql && bundle.targets.mysql.length === sources.length) return; // już zrobione

    const targets: Array<{ database: string; username: string; password: string }> = [];
    const usedNames = new Set<string>();
    for (const source of sources) {
      const base = source.database.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 16) || 'db';
      // DA i tak prefiksuje nazwą konta — tu pilnujemy tylko unikalności części po prefiksie.
      let name = base;
      let suffix = 2;
      while (usedNames.has(name)) {
        name = `${base.slice(0, 14)}${suffix}`;
        suffix += 1;
      }
      usedNames.add(name);
      const password = nodeCrypto.randomBytes(18).toString('base64url');
      const created = await this.directAdmin.createHostingMysqlDatabase(
        request.subscriptionId,
        request.userId,
        { name, user: name, password },
      );
      targets.push({ database: created.database, username: created.username, password });
    }

    bundle.targets = { ...(bundle.targets ?? {}), mysql: targets };
    await this.prisma.migrationRequest.update({
      where: { id: request.id },
      data: { sourceBundleEnc: this.crypto.encrypt(JSON.stringify(bundle)) },
    });
  }

  private async assertSubscriptionForUser(subscriptionId: string, userId: string) {
    const sub = await this.prisma.subscription.findFirst({
      where: { id: subscriptionId, userId },
      include: { account: true },
    });
    if (!sub) throw new NotFoundException('Nie znaleziono usługi.');
    return sub;
  }

  async requestInternalMigrationByAdmin(
    subscriptionId: string,
    actorUserId: string,
    dto: RequestInternalMigrationDto,
  ) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      include: { account: true },
    });
    if (!sub) throw new NotFoundException('Nie znaleziono usługi.');
    // PB-44: wcześniej wniosek przechodził bez konta i z dowolnym ID węzła — worker robił kopię i zakładał
    // zgłoszenie do przeniesienia na węzeł, którego nie ma, który nie przyjmuje kont albo na ten sam.
    if (!sub.account) throw new BadRequestException('Usługa nie ma konta hostingowego – nie ma czego przenosić.');
    if (sub.account.serverId === dto.targetServerId) {
      throw new BadRequestException('Konto już jest na tym węźle – wybierz inny węzeł docelowy.');
    }
    const cel = await this.prisma.server.findUnique({ where: { id: dto.targetServerId }, select: { status: true } });
    if (!cel) throw new BadRequestException('Docelowy węzeł nie istnieje.');
    if (cel.status !== 'ACTIVE') throw new BadRequestException('Docelowy węzeł nie jest aktywny – wybierz aktywny węzeł.');

    // PB-44 (recenzja) — zlecić może każdy operator z SUBSCRIPTIONS_MANAGE, a stan „zlecono” w formularzu żyje tylko
    // do przeładowania strony. Drugi wniosek dawał drugą kopię konta, drugie zgłoszenie i drugi e-mail do klienta.
    // Wniosek jest otwarty, dopóki nie ma porażki (FAILED) ani zamkniętego zgłoszenia przeniesienia (QUEUED → ticket CLOSED).
    // Blokada doradcza na usługę w transakcji: dwa równoczesne kliknięcia nie przejdą obu sprawdzeń naraz.
    const event = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'migracja-wewnetrzna:' + subscriptionId}))`;
      const otwarte = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT r.id FROM "SubscriptionEvent" r
        WHERE r."subscriptionId" = ${subscriptionId}
          AND r.type = 'MIGRATION_INTERNAL_REQUESTED'
          AND NOT EXISTS (
            SELECT 1 FROM "SubscriptionEvent" f
            WHERE f."subscriptionId" = r."subscriptionId"
              AND f.type IN ('MIGRATION_INTERNAL_FAILED', 'MIGRATION_INTERNAL_COMPLETED')
              AND f.details->>'requestId' = r.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM "SubscriptionEvent" q
            LEFT JOIN "Ticket" t ON t.id = q.details->>'ticketId'
            WHERE q."subscriptionId" = r."subscriptionId"
              AND q.type = 'MIGRATION_INTERNAL_QUEUED'
              AND q.details->>'requestId' = r.id
              -- Paczka 141: przeniesienie automatyczne kończy się zdarzeniem COMPLETED/FAILED (wyżej), nie zgłoszeniem.
              AND COALESCE(q.details->>'automatyczna', 'false') <> 'true'
              AND (t.id IS NULL OR t.status = 'CLOSED')
          )
        LIMIT 1`;
      if (otwarte.length > 0) {
        throw new ConflictException('Przeniesienie tej usługi jest już w toku – poczekaj na jego zakończenie.');
      }
      return tx.subscriptionEvent.create({
        data: {
          subscriptionId,
          type: 'MIGRATION_INTERNAL_REQUESTED',
          details: {
            targetServerId: dto.targetServerId,
            notes: dto.notes ?? null,
            requestedAt: new Date().toISOString(),
            requestedBy: actorUserId,
            accountDomain: sub.account?.domain ?? null,
            accountUsername: sub.account?.daUsername ?? null,
          },
        },
      });
    });

    await this.audit.record({
      action: 'MIGRATION_INTERNAL_REQUESTED',
      userId: sub.userId,
      actorUserId,
      details: {
        subscriptionId,
        migrationEventId: event.id,
        targetServerId: dto.targetServerId,
        // Powód operatora (staff musi go podać) — w dzienniku, nie tylko w zdarzeniu usługi.
        notes: dto.notes ?? null,
      },
    });

    return { ok: true as const, migrationId: event.id };
  }

  private async zalozBrakujaceSkrzynki(subscriptionId: string, userId: string, skrzynki: CreateMigrationBundleDto['imap']): Promise<void> {
    const naDomenie = new Map<string, Set<string>>();
    for (const box of skrzynki ?? []) {
      const cel = String(box.email || box.username || '').trim().toLowerCase();
      const domena = cel.slice(cel.lastIndexOf('@') + 1);
      if (!naDomenie.has(domena)) naDomenie.set(domena, new Set(await this.directAdmin.skrzynkiNaDomenie(subscriptionId, userId, domena)));
      const istniejace = naDomenie.get(domena)!;
      if (istniejace.has(cel)) continue;
      try {
        await this.directAdmin.createHostingEmailAccount(subscriptionId, userId, { email: cel, password: box.password });
        istniejace.add(cel);
      } catch (e) {
        throw new BadRequestException(
          `Nie udało się założyć skrzynki ${cel}: ${e instanceof Error ? e.message : String(e)}. Załóż ją w zakładce Poczta i uruchom migrację ponownie.`,
        );
      }
    }
  }

  /**
   * Sprint 7 / R-MIG-1 — pakietowe zlecenie migracji (FTP+MySQL+IMAP+target).
   * Zwraca summary zlecenia (bez sekretów). Sekrety wracają **tylko** gdy
   * staff wywoła `getMigrationSecretsForOperator`.
   */
  async createBundle(
    subscriptionId: string,
    userId: string,
    wejscie: CreateMigrationBundleDto,
  ): Promise<MigrationRequestSummary> {
    const dto = normalizujZlecenie(wejscie);
    const sub = await this.assertSubscriptionForUser(subscriptionId, userId);
    await this.sprawdzZlecenie(subscriptionId, userId, dto, { wymagajZgody: true });
    return this.zakolejkujZlecenie(sub, userId, dto, {
      actorUserId: userId,
      zgoda: { accepted: true, at: new Date().toISOString(), basis: 'client_authorization_dpa' },
    });
  }

  /**
   * Wspólne walidacje zlecenia — kreator klienta (`createBundle`), migracja przygotowana przez obsługę
   * (PB-45, bez zgody: ta przyjdzie od klienta) i przyjęcie zgody klienta (ponownie, bo minęły dni).
   * `dto` musi być po `normalizujZlecenie`.
   */
  async sprawdzZlecenie(
    subscriptionId: string,
    userId: string,
    dto: CreateMigrationBundleDto,
    opcje: { wymagajZgody: boolean },
  ): Promise<void> {
    if (!dto.ftp && (!dto.mysql || dto.mysql.length === 0) && (!dto.imap || dto.imap.length === 0)) {
      throw new BadRequestException(
        'Wskaż co najmniej jedno źródło (FTP/SFTP, MySQL lub IMAP) do migracji.',
      );
    }

    // Baza bez loginu/hasła = worker odczyta je z wp-config.php skopiowanej strony — bez plików nie ma skąd.
    const bezDanych = (dto.mysql ?? []).find((m) => !m.username || !m.password);
    if (bezDanych && !dto.ftp) {
      throw new BadRequestException(
        `Podaj użytkownika i hasło bazy ${bezDanych.database} – bez plików strony nie odczytamy ich z wp-config.php.`,
      );
    }

    // RODO / powierzenie przetwarzania — bez wyraźnego upoważnienia nie ruszamy
    // cudzych systemów ani nie kopiujemy danych. Wymóg egzekwowany serwerowo.
    if (opcje.wymagajZgody && dto.consentAccepted !== true) {
      throw new BadRequestException(
        'Aby uruchomić migrację, potwierdź upoważnienie do przeniesienia danych (zgoda RODO).',
      );
    }

    // 14.10 — domena docelowa wchodzi na węźle do ścieżek /home/<konto>/domains/<domena>/public_html i katalogu
    // roboczego workera: tylko poprawna nazwa domeny i tylko domena TEJ usługi (inna strona na koncie albo
    // „../..” nadpisałyby cudze pliki — rsync --delete). Źródłowa idzie do `wp search-replace`.
    if (dto.sourceDomain !== undefined && !DOMENA_MIGRACJI.test(dto.sourceDomain)) {
      throw new BadRequestException('Stara domena: sama nazwa, np. firma.pl (bez http:// i ścieżki).');
    }
    if (dto.targetDomain !== undefined) {
      if (!DOMENA_MIGRACJI.test(dto.targetDomain)) {
        throw new BadRequestException('Domena docelowa: sama nazwa, np. firma.pl (bez http:// i ścieżki).');
      }
      await this.directAdmin.assertDomainOwnedBySubscription(subscriptionId, userId, dto.targetDomain).catch((e: unknown) => {
        if (e instanceof BadRequestException && /nie należy/.test(e.message)) {
          throw new BadRequestException(`Domena ${dto.targetDomain} nie należy do tej usługi – stronę przenosimy tylko na domenę tego konta.`);
        }
        throw e;
      });
    }

    // Z-09 — worker łączy się z tymi hostami jako root z węzła: 127.0.0.1 to MySQL/IMAP
    // samego węzła, 10.x/192.168.x sieć wewnętrzna. Tylko hosty publiczne (druga
    // warstwa: vg_is_public_host w migration-input-guard.sh na węźle).
    await assertSourceHostsPublic([dto.ftp?.host, ...(dto.mysql ?? []).map((m) => m.host), ...(dto.imap ?? []).map((m) => m.host)]);

    // E-21 — imapsync pisze do skrzynki na węźle przez master-login dovecota, więc adres
    // docelowy MUSI należeć do tej usługi. Bez tego klient mógłby dopisać wiadomości do
    // skrzynki innego klienta na tym samym węźle (worker bierze email, a w braku — login).
    for (const box of dto.imap ?? []) {
      const cel = String(box.email || box.username || '').trim().toLowerCase();
      const domena = cel.includes('@') ? cel.slice(cel.lastIndexOf('@') + 1) : '';
      if (!domena) {
        throw new BadRequestException('Podaj adres skrzynki docelowej (np. biuro@twojadomena.pl) dla każdej przenoszonej skrzynki.');
      }
      await this.directAdmin.assertDomainOwnedBySubscription(subscriptionId, userId, domena).catch((e: unknown) => {
        if (e instanceof BadRequestException && /nie należy/.test(e.message)) {
          throw new BadRequestException(`Skrzynka ${cel} nie należy do domen tej usługi – pocztę przenosimy tylko do skrzynek na tym koncie.`);
        }
        throw e;
      });
    }
    // E-21 — bramka: skrzynkę kolejkujemy dopiero po udanym logowaniu do starego serwera
    // (ten sam test co „Test dostępów”). Złe hasło wychodzi od razu, a nie po godzinie w kolejce.
    const nieudane = (await Promise.all((dto.imap ?? []).map((b) => this.preflight.sprawdzSkrzynke(b)))).filter(
      (r) => r.status !== 'ok',
    );
    if (nieudane.length) {
      throw new BadRequestException(
        `Nie udało się zalogować do skrzynki u poprzedniego dostawcy: ${nieudane.map((r) => `${r.target} – ${r.message}`).join('; ')}`,
      );
    }

    // Limit współbieżnych migracji na usługę — nie pozwalamy zakolejkować
    // kolejnej, dopóki poprzednia jest w toku/oczekuje (ochrona przed
    // zalaniem węzła backupami DA i transferami z jednego konta).
    const active = await this.prisma.migrationRequest.count({
      where: {
        subscriptionId,
        status: {
          in: [MigrationStatus.QUEUED, MigrationStatus.RUNNING, MigrationStatus.ATTENTION],
        },
      },
    });
    if (active >= MIGRATION_MAX_ACTIVE_PER_SUBSCRIPTION) {
      throw new BadRequestException(
        'Dla tej usługi trwa już migracja. Poczekaj na jej zakończenie (podgląd postępu poniżej) ' +
          'albo dograj różnice funkcją delta-sync, zamiast uruchamiać nową.',
      );
    }
  }

  /**
   * Zaszyfrowany pakiet źródła (hasła) — ten sam format dla kreatora klienta i migracji przygotowanej przez
   * obsługę. `utworzBrakujaceSkrzynki` i `sourcePanelType` jadą w pakiecie, żeby po zgodzie klienta
   * odtworzyć dokładnie to zlecenie, które obsługa przygotowała.
   */
  zaszyfrujPakiet(dto: CreateMigrationBundleDto): string {
    return this.crypto.encrypt(
      JSON.stringify({
        targetDomain: dto.targetDomain ?? null,
        sourceDomain: dto.sourceDomain ?? null,
        ftp: dto.ftp ?? null,
        mysql: dto.mysql ?? null,
        imap: dto.imap ?? null,
        notes: dto.notes ?? null,
        ...(dto.utworzBrakujaceSkrzynki ? { utworzBrakujaceSkrzynki: true } : {}),
        ...(dto.sourcePanelType ? { sourcePanelType: dto.sourcePanelType } : {}),
        submittedAt: new Date().toISOString(),
      }),
    );
  }

  /** Odwrotność `zaszyfrujPakiet` — zlecenie do ponownej walidacji i kolejkowania po zgodzie klienta. */
  odszyfrujPakiet(sourceBundleEnc: string): CreateMigrationBundleDto {
    const b = JSON.parse(this.crypto.decrypt(sourceBundleEnc)) as Record<string, unknown>;
    const pole = <T>(k: string): T | undefined => (b[k] === null || b[k] === undefined ? undefined : (b[k] as T));
    return {
      targetDomain: pole<string>('targetDomain'),
      sourceDomain: pole<string>('sourceDomain'),
      sourcePanelType: pole<string>('sourcePanelType'),
      ftp: pole<CreateMigrationBundleDto['ftp']>('ftp'),
      mysql: pole<CreateMigrationBundleDto['mysql']>('mysql'),
      imap: pole<CreateMigrationBundleDto['imap']>('imap'),
      notes: pole<string>('notes'),
      utworzBrakujaceSkrzynki: b.utworzBrakujaceSkrzynki === true ? true : undefined,
    };
  }

  /**
   * Kolejkowanie zlecenia po walidacji (`sprawdzZlecenie`): brakujące skrzynki, zlecenie QUEUED z krokami
   * workera, zdarzenie i dziennik ze śladem zgody. `szkic` (PB-45) — przyjęcie zgody na migrację
   * przygotowaną przez obsługę: przestawiamy TEN wiersz z DRAFT, warunkowo (podwójne kliknięcie
   * albo wygaśnięcie w międzyczasie kończy się P2025, a nie drugim zleceniem).
   */
  async zakolejkujZlecenie(
    sub: { id: string; account: { domain: string } | null },
    userId: string,
    dto: CreateMigrationBundleDto,
    opcje: {
      actorUserId: string;
      zgoda: Record<string, unknown>;
      szkic?: { id: string; dane: Prisma.MigrationRequestUpdateInput };
    },
  ): Promise<MigrationRequestSummary> {
    const subscriptionId = sub.id;
    // PB-45 — szkic najpierw rezerwujemy (warunkowo, jeden wygrywa), a dopiero potem zakładamy skrzynki na
    // węźle: podwójne „Zgadzam się”, wygaśnięcie albo anulowanie w międzyczasie nie zakłada skrzynek dla
    // zlecenia, które i tak nie trafi do kolejki.
    let rezerwacja: Date | null = null;
    if (opcje.szkic) {
      rezerwacja = new Date();
      const { count } = await this.prisma.migrationRequest.updateMany({
        where: { id: opcje.szkic.id, status: MigrationStatus.DRAFT, consentDecidedAt: null, consentExpiresAt: { gt: rezerwacja } },
        data: { consentDecidedAt: rezerwacja },
      });
      if (count !== 1) throw new BadRequestException(PROSBA_JUZ_ROZPATRZONA);
    }

    let request;
    try {
      // Tryb „Wszystko naraz” (08.10): brakujące skrzynki docelowe zakładamy z hasłem ze starego hostingu — po
      // teście logowania do źródła i po limicie migracji, żeby nie zostawić skrzynek bez migracji.
      if (dto.utworzBrakujaceSkrzynki && dto.imap?.length) await this.zalozBrakujaceSkrzynki(subscriptionId, userId, dto.imap);

      const workerJobs = { create: buildWorkerJobs(subscriptionId, dto, sub.account?.domain ?? null) };
      request = opcje.szkic
        ? await this.prisma.migrationRequest.update({
            where: { id: opcje.szkic.id, status: MigrationStatus.DRAFT, consentDecidedAt: rezerwacja },
            data: { ...opcje.szkic.dane, status: MigrationStatus.QUEUED, currentStep: 'queued', workerJobs },
            include: { workerJobs: true },
          })
        : await this.prisma.migrationRequest.create({
            data: {
              subscriptionId,
              userId,
              sourceBundleEnc: this.zaszyfrujPakiet(dto),
              targetDomain: dto.targetDomain ?? null,
              sourcePanelType: dto.sourcePanelType ?? 'manual',
              // D11 — twardy termin na tablicy obsługi (do kiedy klient ma opłacony obecny hosting).
              wygasaUStaregoAt: dto.wygasaUStaregoAt ? new Date(dto.wygasaUStaregoAt) : null,
              status: MigrationStatus.QUEUED,
              currentStep: 'queued',
              workerJobs,
            },
            include: { workerJobs: true },
          });
    } catch (e) {
      // Np. skrzynka nie dała się założyć — zdejmujemy rezerwację, klient może spróbować ponownie.
      if (opcje.szkic && rezerwacja) {
        await this.prisma.migrationRequest.updateMany({
          where: { id: opcje.szkic.id, status: MigrationStatus.DRAFT, consentDecidedAt: rezerwacja },
          data: { consentDecidedAt: null },
        });
      }
      throw e;
    }

    await this.prisma.subscriptionEvent.create({
      data: {
        subscriptionId,
        type: 'MIGRATION_BUNDLE_QUEUED',
        details: {
          migrationRequestId: request.id,
          targetDomain: request.targetDomain,
          accountDomain: sub.account?.domain ?? null,
          sources: {
            ftp: !!dto.ftp,
            mysql: dto.mysql?.length ?? 0,
            imap: dto.imap?.length ?? 0,
          },
        },
      },
    });

    await this.audit.record({
      action: MigrationActions.MIGRATION_BUNDLE_QUEUED,
      userId,
      actorUserId: opcje.actorUserId,
      details: {
        subscriptionId,
        migrationRequestId: request.id,
        targetDomain: request.targetDomain,
        firstWorkerJobId: request.workerJobs[0]?.id ?? null,
        // Ślad zgody/upoważnienia (RODO) — kto, kiedy, na jakiej podstawie.
        consent: opcje.zgoda,
      } as Prisma.InputJsonValue,
    });

    for (const job of request.workerJobs) {
      await this.audit.record({
        action: MigrationActions.MIGRATION_WORKER_JOB_QUEUED,
        userId,
        actorUserId: opcje.actorUserId,
        details: {
          subscriptionId,
          migrationRequestId: request.id,
          jobId: job.id,
          kind: job.kind,
        },
      });
    }

    return this.toSummary(request);
  }

  async listBundlesForUser(
    subscriptionId: string,
    userId: string,
  ): Promise<MigrationRequestSummary[]> {
    await this.assertSubscriptionForUser(subscriptionId, userId);
    const rows = await this.prisma.migrationRequest.findMany({
      where: { subscriptionId, userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((r) => this.toSummary(r));
  }

  /**
   * Wywoływane wyłącznie przez staffowy panel migracji. Każde wywołanie
   * jest audytowane (kto, kiedy, dla jakiego ticketu). Nie wracamy nigdy
   * całego bundle bez zapisu w audicie — to jedyna ścieżka do sekretów.
   */
  async revealSecretsForStaff(opts: {
    migrationRequestId: string;
    actorUserId: string;
    actorRole: string;
    reason: string | null;
  }) {
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: opts.migrationRequestId },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    if (request.secretsPurgedAt) {
      throw new BadRequestException(
        'Dane dostępowe tej migracji zostały już usunięte zgodnie z retencją (po zakończeniu). Nie ma ich w systemie.',
      );
    }

    let bundle: unknown;
    try {
      bundle = JSON.parse(this.crypto.decrypt(request.sourceBundleEnc));
    } catch {
      throw new BadRequestException('Migration bundle could not be decrypted');
    }

    await this.audit.record({
      action: 'MIGRATION_SECRETS_REVEALED',
      userId: request.userId,
      actorUserId: opts.actorUserId,
      details: {
        migrationRequestId: request.id,
        subscriptionId: request.subscriptionId,
        actorRole: opts.actorRole,
        reason: opts.reason ?? null,
      },
    });

    return {
      id: request.id,
      status: request.status,
      targetDomain: request.targetDomain,
      bundle,
    };
  }

  /**
   * Wznowienie zlecenia: RUNNING tylko, gdy konto docelowe ma kopię bezpieczeństwa i bazy docelowe
   * (preBackupAt). Inaczej QUEUED — MigrationWorkerScheduler zrobi kopię, a przy porażce eskaluje.
   * Do 28.09 „Wznów automat” po nieudanej kopii puszczał workera na konto bez kopii.
   */
  private statusWznowienia(request: { preBackupAt: Date | null }): MigrationStatus {
    return request.preBackupAt ? MigrationStatus.RUNNING : MigrationStatus.QUEUED;
  }

  async setStatusForStaff(opts: {
    migrationRequestId: string;
    actorUserId: string;
    status: MigrationStatus;
    note?: string | null;
  }): Promise<MigrationRequestSummary> {
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: opts.migrationRequestId },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    // PB-45 — migracja przygotowana za klienta rusza wyłącznie po jego zgodzie: obsługa może ją tylko anulować.
    const czekaNaZgode = request.status === MigrationStatus.DRAFT;
    if (czekaNaZgode && opts.status !== MigrationStatus.CANCELED) {
      throw new BadRequestException(
        'Ta migracja czeka na zgodę klienta – wystartuje dopiero po jego kliknięciu „Zgadzam się”. Możesz ją tylko anulować.',
      );
    }
    if (opts.status === MigrationStatus.CANCELED) {
      // Anulowanie przez obsługę = to samo co u klienta: kroki w kolejce też stają.
      await this.prisma.migrationWorkerJob.updateMany({
        where: {
          migrationRequestId: request.id,
          status: {
            in: [MigrationWorkerJobStatus.QUEUED, MigrationWorkerJobStatus.RUNNING, MigrationWorkerJobStatus.RETRYING],
          },
        },
        data: { status: MigrationWorkerJobStatus.CANCELED, completedAt: new Date() },
      });
    }
    // RUNNING bez kopii konta docelowego = QUEUED: scheduler najpierw zrobi kopię i bazy.
    const status = opts.status === MigrationStatus.RUNNING ? this.statusWznowienia(request) : opts.status;

    const updated = await this.prisma.migrationRequest.update({
      // PB-45 — szkic, który klient właśnie zatwierdza (rezerwacja), zostaje: inaczej skrzynki powstałyby bez migracji.
      where: czekaNaZgode ? { id: request.id, ...szkicBezDecyzji(new Date()) } : { id: request.id },
      data: {
        status,
        ...(opts.status === MigrationStatus.CANCELED ? { needsAttention: false, attentionReason: null } : {}),
        // Dane źródła bez zgody klienta nie czekają na retencję — kasujemy od razu, link przestaje działać.
        ...(czekaNaZgode ? { sourceBundleEnc: '', secretsPurgedAt: new Date() } : {}),
        startedAt:
          status === MigrationStatus.RUNNING && !request.startedAt
            ? new Date()
            : request.startedAt,
        completedAt:
          status === MigrationStatus.COMPLETED ||
          status === MigrationStatus.FAILED ||
          status === MigrationStatus.CANCELED
            ? new Date()
            : null,
        currentStep:
          status === MigrationStatus.COMPLETED
            ? 'done'
            : status === MigrationStatus.RUNNING
              ? (request.currentStep ?? 'running')
              : status.toLowerCase(),
      },
    }).catch((e: unknown) => {
      if (czekaNaZgode && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new BadRequestException('Klient właśnie zdecydował w sprawie tej migracji – odśwież widok.');
      }
      throw e;
    });

    await this.audit.record({
      action: `MIGRATION_STATUS_${opts.status}`,
      userId: request.userId,
      actorUserId: opts.actorUserId,
      details: {
        migrationRequestId: request.id,
        subscriptionId: request.subscriptionId,
        previousStatus: request.status,
        note: opts.note ?? null,
      },
    });

    return this.toSummary(updated);
  }

  async leaseFileWorkerJobForNode(serverId: string) {
    // Kandydaci: joby QUEUED/RETRYING na tym nodzie, zlecenia bez eskalacji.
    // Kolejność wykonania w ramach zlecenia wymusza `sequence` (pliki → bazy →
    // WP fixup → poczta → post-check) — lease nie wyda joba, dopóki wszystkie
    // wcześniejsze kroki tego zlecenia nie są zakończone.
    const candidates = await this.prisma.migrationWorkerJob.findMany({
      where: {
        status: { in: [MigrationWorkerJobStatus.QUEUED, MigrationWorkerJobStatus.RETRYING] },
        migrationRequest: {
          // Tylko RUNNING: zlecenie QUEUED czeka jeszcze na kopię bezpieczeństwa konta docelowego
          // i bazy docelowe (MigrationWorkerScheduler, co minutę). Wcześniej węzeł mógł wziąć
          // przenoszenie plików od razu po złożeniu zlecenia i nadpisać konto bez kopii,
          // a import bazy — bez przygotowanych baz docelowych.
          status: MigrationStatus.RUNNING,
          needsAttention: false,
          // Druga warstwa: bez kopii konta docelowego żadnego kroku (patrz wznowienie niżej).
          preBackupAt: { not: null },
          subscription: {
            account: { serverId },
          },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { sequence: 'asc' }],
      take: 25,
      select: { id: true, migrationRequestId: true, sequence: true, maxAttempts: true, startedAt: true },
    });
    if (candidates.length === 0) return null;

    const requestIds = [...new Set(candidates.map((c) => c.migrationRequestId))];
    const siblings = await this.prisma.migrationWorkerJob.findMany({
      where: { migrationRequestId: { in: requestIds } },
      select: { migrationRequestId: true, sequence: true, status: true },
    });

    const job = candidates.find((candidate) => {
      const mine = siblings.filter((s) => s.migrationRequestId === candidate.migrationRequestId);
      const anyRunning = mine.some((s) => s.status === MigrationWorkerJobStatus.RUNNING);
      const earlierUnfinished = mine.some(
        (s) =>
          s.sequence < candidate.sequence &&
          s.status !== MigrationWorkerJobStatus.COMPLETED &&
          s.status !== MigrationWorkerJobStatus.CANCELED,
      );
      return !anyRunning && !earlierUnfinished;
    });
    if (!job) return null;

    const claimed = await this.prisma.migrationWorkerJob.updateMany({
      where: {
        id: job.id,
        status: { in: [MigrationWorkerJobStatus.QUEUED, MigrationWorkerJobStatus.RETRYING] },
        attempts: { lt: job.maxAttempts },
      },
      data: {
        status: MigrationWorkerJobStatus.RUNNING,
        workerId: serverId,
        attempts: { increment: 1 },
        startedAt: job.startedAt ?? new Date(),
        lastHeartbeatAt: new Date(),
      },
    });
    if (claimed.count !== 1) return null;

    const updated = await this.prisma.migrationWorkerJob.findUnique({
      where: { id: job.id },
      include: {
        migrationRequest: {
          include: {
            subscription: { include: { account: true } },
          },
        },
      },
    });
    if (!updated) return null;

    await this.prisma.migrationRequest.update({
      where: { id: updated.migrationRequestId },
      data: {
        status: MigrationStatus.RUNNING,
        currentStep: workerStep(updated.kind),
        startedAt: updated.migrationRequest.startedAt ?? new Date(),
      },
    });

    await this.audit.record({
      action: MigrationActions.MIGRATION_WORKER_JOB_STARTED,
      userId: updated.migrationRequest.userId,
      details: {
        migrationRequestId: updated.migrationRequestId,
        jobId: updated.id,
        serverId,
        kind: updated.kind,
      },
    });

    const bundle = JSON.parse(this.crypto.decrypt(updated.migrationRequest.sourceBundleEnc)) as {
      sourceDomain?: string | null;
      ftp?: {
        host: string;
        port: number;
        username: string;
        password: string;
        remotePath?: string;
        protocol?: string;
      } | null;
      mysql?: Array<{
        host: string;
        port: number;
        database: string;
        username: string;
        password: string;
      }>;
      imap?: Array<{
        host: string;
        port: number;
        email?: string;
        username: string;
        password: string;
      }>;
      targets?: {
        mysql?: Array<{ database: string; username: string; password: string }>;
      };
    };
    const payload = updated.payload && typeof updated.payload === 'object' && !Array.isArray(updated.payload)
      ? (updated.payload as Record<string, unknown>)
      : {};

    const targetDomain =
      updated.migrationRequest.targetDomain ??
      updated.migrationRequest.subscription.account?.domain ??
      null;
    const response: Record<string, unknown> = {
      id: updated.id,
      migrationRequestId: updated.migrationRequestId,
      kind: updated.kind,
      attempts: updated.attempts,
      target: {
        accountUsername: updated.migrationRequest.subscription.account?.daUsername ?? null,
        domain: targetDomain,
        path: 'public_html',
      },
    };
    if (
      updated.kind === MigrationWorkerJobKind.FILES_SFTP_RSYNC ||
      updated.kind === MigrationWorkerJobKind.FILES_DELTA
    ) {
      if (!bundle.ftp) throw new BadRequestException('Migration bundle does not contain FTP/SFTP source.');
      response.source = {
        protocol: bundle.ftp.protocol ?? 'sftp',
        host: bundle.ftp.host,
        port: bundle.ftp.port,
        username: bundle.ftp.username,
        password: bundle.ftp.password,
        remotePath: bundle.ftp.remotePath ?? '/',
      };
      response.delta = updated.kind === MigrationWorkerJobKind.FILES_DELTA;
    } else if (
      updated.kind === MigrationWorkerJobKind.MYSQL_IMPORT ||
      updated.kind === MigrationWorkerJobKind.MYSQL_DELTA
    ) {
      const index = Number(payload.index ?? 0);
      const source = bundle.mysql?.[index];
      if (!source) throw new BadRequestException('Migration bundle does not contain MySQL source.');
      response.source = source;
      // Baza docelowa utworzona przez DA API (prepareMysqlTargets) — import
      // idzie na jej creds; brak = worker używa root-socketa (fallback).
      response.targetDb = bundle.targets?.mysql?.[index] ?? null;
      // Zdalny MySQL na hostingu współdzielonym prawie zawsze jest zablokowany. Worker próbuje wtedy:
      //  1) mysqldump przez SSH na koncie plikowym — przy FTP/FTPS też (port 22): na cPanelu/DA konto FTP
      //     główne = konto SSH; kreator wybiera FTPS po wykryciu panelu, więc bez tego baza zawsze padała,
      //  2) jednorazowy eksport przez PHP wgrany po FTP do katalogu strony (ftpFallback + sourceDomain).
      if (bundle.ftp) {
        const sftp = (bundle.ftp.protocol ?? 'sftp') === 'sftp';
        response.sshFallback = {
          host: bundle.ftp.host,
          port: sftp ? bundle.ftp.port : 22,
          username: bundle.ftp.username,
          password: bundle.ftp.password,
        };
        response.ftpFallback = {
          protocol: bundle.ftp.protocol ?? 'sftp',
          host: bundle.ftp.host,
          port: bundle.ftp.port,
          username: bundle.ftp.username,
          password: bundle.ftp.password,
          remotePath: bundle.ftp.remotePath ?? '/',
        };
        response.sourceDomain = bundle.sourceDomain || targetDomain;
      }
      // P2-06 — ostatnie dosynchronizowanie bazy: worker włącza na starej stronie tryb konserwacji (WordPress,
      // przez ftpFallback) i zostawia go na tyle minut, żeby klient zdążył przełączyć DNS.
      if (updated.kind === MigrationWorkerJobKind.MYSQL_DELTA) {
        response.delta = true;
        response.konserwacja = { minuty: OKNO_KONSERWACJI_ZRODLA_MIN };
      }
    } else if (
      updated.kind === MigrationWorkerJobKind.IMAP_SYNC ||
      updated.kind === MigrationWorkerJobKind.IMAP_DELTA
    ) {
      const source = bundle.imap?.[Number(payload.index ?? 0)];
      if (!source) throw new BadRequestException('Migration bundle does not contain IMAP source.');
      response.source = { ...source, email: source.email ?? source.username };
      response.delta = updated.kind === MigrationWorkerJobKind.IMAP_DELTA;
    } else if (updated.kind === MigrationWorkerJobKind.WP_FIXUP) {
      response.wp = {
        targetDomain,
        sourceDomain: bundle.sourceDomain ?? null,
        databases: (bundle.mysql ?? []).map((m, i) => ({
          source: m.database,
          target: bundle.targets?.mysql?.[i] ?? null,
        })),
      };
    } else if (updated.kind === MigrationWorkerJobKind.HTTP_POST_CHECK) {
      response.check = {
        url: `https://${targetDomain}`,
      };
    }
    return response;
  }

  /**
   * Heartbeat/progress z node — worker melduje postęp długich transferów.
   * Watchdog traktuje brak heartbeatu > MIGRATION_STALL_MINUTES jako stall.
   */
  async progressWorkerJobFromNode(opts: {
    serverId: string;
    jobId: string;
    bytesTransferred?: bigint;
    filesTransferred?: number;
    note?: string | null;
  }) {
    const job = await this.assertWorkerJobForServer(opts.serverId, opts.jobId);
    if (job.status !== MigrationWorkerJobStatus.RUNNING) {
      return { ok: false as const, reason: 'job is not running' };
    }
    const payload = job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
      ? (job.payload as Record<string, unknown>)
      : {};
    payload.progress = {
      bytes: (opts.bytesTransferred ?? 0n).toString(),
      files: opts.filesTransferred ?? 0,
      note: opts.note ?? null,
      at: new Date().toISOString(),
    };
    await this.prisma.migrationWorkerJob.update({
      where: { id: job.id },
      data: {
        lastHeartbeatAt: new Date(),
        payload: payload as Prisma.InputJsonValue,
      },
    });
    return { ok: true as const };
  }

  /**
   * Watchdog — wywoływany z cron-a: joby RUNNING bez heartbeatu przez
   * MIGRATION_STALL_MINUTES wracają do RETRYING (kolejny lease ponowi),
   * a po wyczerpaniu prób zlecenie jest eskalowane do staffa.
   */
  async requeueOrEscalateStalledJobs(): Promise<{ requeued: number; escalated: number }> {
    const cutoff = new Date(Date.now() - MIGRATION_STALL_MINUTES * 60 * 1000);
    const stalled = await this.prisma.migrationWorkerJob.findMany({
      where: {
        status: MigrationWorkerJobStatus.RUNNING,
        OR: [
          { lastHeartbeatAt: { lt: cutoff } },
          { lastHeartbeatAt: null, startedAt: { lt: cutoff } },
        ],
      },
      include: { migrationRequest: true },
      take: 20,
    });

    let requeued = 0;
    let escalated = 0;
    for (const job of stalled) {
      if (job.attempts < job.maxAttempts) {
        await this.prisma.migrationWorkerJob.update({
          where: { id: job.id },
          data: {
            status: MigrationWorkerJobStatus.RETRYING,
            lastError: `Watchdog: brak sygnału od workera przez ${MIGRATION_STALL_MINUTES} min – ponawiam.`,
          },
        });
        requeued += 1;
        this.logger.warn(`migration watchdog requeued job=${job.id} request=${job.migrationRequestId}`);
      } else {
        await this.prisma.migrationWorkerJob.update({
          where: { id: job.id },
          data: {
            status: MigrationWorkerJobStatus.FAILED,
            completedAt: new Date(),
            lastError: `Watchdog: worker przestał odpowiadać (${job.attempts}/${job.maxAttempts} prób).`,
          },
        });
        await this.escalateToStaff(
          job.migrationRequestId,
          `Krok ${job.kind} zawiesił się po ${job.attempts} próbach (brak heartbeatu > ${MIGRATION_STALL_MINUTES} min).`,
        );
        escalated += 1;
      }
    }
    return { requeued, escalated };
  }

  /**
   * Retencja sekretów — kasuje zaszyfrowany bundle (hasła źródła) po upływie
   * okna od zakończenia migracji. Ustawia `secretsPurgedAt` i zeruje
   * `sourceBundleEnc`. Idempotentne (pomija już wyczyszczone). Wywoływane z cron.
   */
  async purgeExpiredSecrets(): Promise<{ purged: number; przypomniano: number }> {
    const now = Date.now();
    const DZIEN = 24 * 60 * 60 * 1000;
    const completedCutoff = new Date(now - MIGRATION_SECRET_TTL_COMPLETED_DAYS * DZIEN);
    const failedCutoff = new Date(now - MIGRATION_SECRET_TTL_FAILED_DAYS * DZIEN);
    const attentionCutoff = new Date(now - MIGRATION_SECRET_TTL_ATTENTION_DAYS * DZIEN);
    const przypomnienieCutoff = new Date(now - MIGRATION_SECRET_PRZYPOMNIENIE_ATTENTION_DAYS * DZIEN);

    const expired = await this.prisma.migrationRequest.findMany({
      where: {
        secretsPurgedAt: null,
        OR: [
          { status: MigrationStatus.COMPLETED, completedAt: { lt: completedCutoff } },
          {
            status: { in: [MigrationStatus.FAILED, MigrationStatus.CANCELED] },
            completedAt: { lt: failedCutoff },
          },
          { status: MigrationStatus.ATTENTION, attentionAt: { lt: attentionCutoff } },
        ],
      },
      select: { id: true, userId: true, subscriptionId: true, status: true, targetDomain: true },
      take: 100,
    });

    let purged = 0;
    for (const req of expired) {
      await this.prisma.migrationRequest.update({
        where: { id: req.id },
        data: {
          // Pusty ciąg = brak sekretów; wszystkie ścieżki dekryptujące najpierw
          // sprawdzają `secretsPurgedAt`, więc nie próbują deszyfrować pustego.
          sourceBundleEnc: '',
          secretsPurgedAt: new Date(),
        },
      });
      await this.audit.record({
        action: MigrationActions.MIGRATION_SECRETS_PURGED,
        userId: req.userId,
        details: { migrationRequestId: req.id, subscriptionId: req.subscriptionId, status: req.status },
      });
      purged += 1;
      if (req.status === MigrationStatus.ATTENTION) {
        await this.powiadomZespolOSekretach(req, 'usuniete');
      }
    }
    if (purged > 0) this.logger.log(`migration secret retention: purged ${purged} bundle(s)`);

    // Przypomnienie dla obsługi: hasła zlecenia w ATTENTION znikną za 3 dni. Raz na zlecenie (zdarzenie usługi).
    const bliskoWygasniecia = await this.prisma.migrationRequest.findMany({
      where: {
        secretsPurgedAt: null,
        status: MigrationStatus.ATTENTION,
        attentionAt: { lt: przypomnienieCutoff, gte: attentionCutoff },
      },
      select: { id: true, userId: true, subscriptionId: true, status: true, targetDomain: true },
      take: 100,
    });
    let przypomniano = 0;
    for (const req of bliskoWygasniecia) {
      const juz = await this.prisma.subscriptionEvent.findFirst({
        where: {
          subscriptionId: req.subscriptionId,
          type: 'MIGRATION_SECRETS_EXPIRING',
          details: { path: ['migrationRequestId'], equals: req.id },
        },
        select: { id: true },
      });
      if (juz) continue;
      await this.prisma.subscriptionEvent.create({
        data: {
          subscriptionId: req.subscriptionId,
          type: 'MIGRATION_SECRETS_EXPIRING',
          details: { migrationRequestId: req.id, dni: MIGRATION_SECRET_TTL_ATTENTION_DAYS - MIGRATION_SECRET_PRZYPOMNIENIE_ATTENTION_DAYS },
        },
      });
      await this.powiadomZespolOSekretach(req, 'wygasaja');
      przypomniano += 1;
    }
    return { purged, przypomniano };
  }

  private async powiadomZespolOSekretach(
    req: { id: string; targetDomain: string | null },
    co: 'wygasaja' | 'usuniete',
  ): Promise<void> {
    const domena = req.targetDomain ?? '–';
    const zostalo = MIGRATION_SECRET_TTL_ATTENTION_DAYS - MIGRATION_SECRET_PRZYPOMNIENIE_ATTENTION_DAYS;
    const tresc =
      co === 'wygasaja'
        ? {
            title: `Migracja ${domena}: hasła starego hostingu znikną za ${zostalo} dni`,
            body: `Zlecenie czeka na zespół od ${MIGRATION_SECRET_PRZYPOMNIENIE_ATTENTION_DAYS} dni. Po ${MIGRATION_SECRET_TTL_ATTENTION_DAYS} dniach od przekazania usuwamy zapisane hasła źródła – dokończ migrację albo zamknij zlecenie.`,
            severity: 'warning' as const,
          }
        : {
            title: `Migracja ${domena}: hasła starego hostingu usunięte`,
            body: `Minęło ${MIGRATION_SECRET_TTL_ATTENTION_DAYS} dni od przekazania zlecenia zespołowi. Do dokończenia potrzebne będą nowe dane dostępu od klienta.`,
            severity: 'warning' as const,
          };
    const zespol = await this.prisma.user.findMany({
      where: { role: { in: [Role.STAFF, Role.ADMIN] } },
      select: { id: true },
      take: 50,
    });
    for (const czlonek of zespol) {
      await this.notifications.create({
        userId: czlonek.id,
        category: 'SYSTEM',
        ...tresc,
        link: '/migrations',
        dedupeKey: `migration-secrets-${co}:${req.id}`,
      });
    }
  }

  /**
   * Eskalacja do staffa: automat staje, zlecenie ląduje jako „Pilne” na górze
   * kolejki staff + ticket URGENT + powiadomienie in-app dla staff/adminów.
   */
  async escalateToStaff(migrationRequestId: string, reason: string): Promise<void> {
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: migrationRequestId },
      include: {
        subscription: { include: { account: true, user: { select: { id: true, email: true } } } },
      },
    });
    if (!request || request.needsAttention) return;

    const domain = request.targetDomain ?? request.subscription.account?.domain ?? '–';
    let ticketId = request.ticketId;
    if (!ticketId) {
      // Przez TicketsService — opiekun, termin SLA i potwierdzenie dla klienta jak przy zwykłym zgłoszeniu.
      // Treść widzi klient jako swoją wiadomość: bez powodu technicznego (jest w kolejce migracji staff).
      const ticket = await this.tickets.create(request.userId, {
        subject: `Przeniesienie strony ${domain} dokończy nasz zespół`,
        message: `Przenoszenie strony ${domain} zatrzymało się – Verris założył to zgłoszenie automatycznie, żeby zespół dokończył je ręcznie. Nic nie musisz robić, napiszemy tu, gdy skończymy.`,
        department: 'TECHNICAL',
        priority: 'URGENT',
        // PB-43 — obsługa ma przy rozmowie kartę usługi i diagnostykę. Warunek: eskalacja nie może paść na walidacji
        // usługi, gdyby wniosek i usługa miały różnych właścicieli (wtedy zgłoszenie bez usługi, jak dotąd).
        subscriptionId: request.subscription.userId === request.userId ? request.subscriptionId : undefined,
        // Klient dostaje jeden mail „Migrację przejął nasz zespół” (scheduler) z opiekunem, terminem
        // i linkiem do tego zgłoszenia — bez osobnego potwierdzenia zgłoszenia (t1, 08.10: dwa maile).
      }, { bezPotwierdzenia: true });
      ticketId = ticket.id;
    }

    await this.prisma.migrationRequest.update({
      where: { id: request.id },
      data: {
        status: MigrationStatus.ATTENTION,
        needsAttention: true,
        attentionReason: reason,
        attentionAt: new Date(),
        currentStep: 'attention',
        lastError: reason,
        ticketId,
      },
    });

    await this.prisma.subscriptionEvent.create({
      data: {
        subscriptionId: request.subscriptionId,
        type: 'MIGRATION_ESCALATED',
        details: { migrationRequestId: request.id, reason, ticketId },
      },
    });

    await this.audit.record({
      action: MigrationActions.MIGRATION_ESCALATED,
      userId: request.userId,
      details: { migrationRequestId: request.id, subscriptionId: request.subscriptionId, reason, ticketId },
    });

    // Powiadomienie in-app dla całego zespołu (best-effort, z deduplikacją).
    const staff = await this.prisma.user.findMany({
      where: { role: { in: [Role.STAFF, Role.ADMIN] } },
      select: { id: true },
      take: 50,
    });
    for (const member of staff) {
      await this.notifications.create({
        userId: member.id,
        category: 'SYSTEM',
        severity: 'critical',
        title: `Migracja ${domain} wymaga uwagi`,
        body: reason,
        link: '/migrations',
        dedupeKey: `migration-attention:${request.id}`,
      });
    }
  }

  /** Staff: rozwiązanie eskalacji — wznowienie automatu albo zamknięcie zlecenia. */
  async resolveAttentionForStaff(opts: {
    migrationRequestId: string;
    actorUserId: string;
    outcome: 'requeue' | 'completed' | 'failed';
    note?: string | null;
  }): Promise<MigrationRequestSummary> {
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: opts.migrationRequestId },
      include: { workerJobs: true },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    if (!request.needsAttention && request.status !== MigrationStatus.ATTENTION) {
      throw new BadRequestException('Zlecenie nie jest w stanie eskalacji.');
    }

    let status: MigrationStatus;
    if (opts.outcome === 'requeue') {
      // Nieudane joby wracają do kolejki ze świeżym licznikiem prób.
      await this.prisma.migrationWorkerJob.updateMany({
        where: {
          migrationRequestId: request.id,
          status: { in: [MigrationWorkerJobStatus.FAILED, MigrationWorkerJobStatus.RETRYING] },
        },
        data: {
          status: MigrationWorkerJobStatus.QUEUED,
          attempts: 0,
          lastError: null,
          completedAt: null,
        },
      });
      status = this.statusWznowienia(request);
    } else if (opts.outcome === 'completed') {
      status = MigrationStatus.COMPLETED;
    } else {
      status = MigrationStatus.FAILED;
    }

    const updated = await this.prisma.migrationRequest.update({
      where: { id: request.id },
      data: {
        status,
        needsAttention: false,
        attentionReason: null,
        currentStep:
          status === MigrationStatus.RUNNING
            ? 'worker-queue'
            : status === MigrationStatus.QUEUED
              ? 'queued'
              : status === MigrationStatus.COMPLETED
                ? 'done'
                : 'failed',
        completedAt: status === MigrationStatus.RUNNING || status === MigrationStatus.QUEUED ? null : new Date(),
        lastError: status === MigrationStatus.RUNNING || status === MigrationStatus.QUEUED ? null : request.lastError,
      },
    });

    await this.audit.record({
      action: MigrationActions.MIGRATION_ATTENTION_RESOLVED,
      userId: request.userId,
      actorUserId: opts.actorUserId,
      details: {
        migrationRequestId: request.id,
        outcome: opts.outcome,
        note: opts.note ?? null,
      },
    });
    return this.toSummary(updated);
  }

  /** Staff: ponowienie pojedynczego joba (np. po poprawieniu danych po stronie źródła). */
  async retryWorkerJobForStaff(opts: {
    migrationRequestId: string;
    jobId: string;
    actorUserId: string;
  }): Promise<MigrationJobView> {
    const job = await this.prisma.migrationWorkerJob.findFirst({
      where: { id: opts.jobId, migrationRequestId: opts.migrationRequestId },
    });
    if (!job) throw new NotFoundException('Nie znaleziono zadania migracji.');
    if (job.status === MigrationWorkerJobStatus.RUNNING) {
      throw new BadRequestException('Job jest w trakcie wykonywania.');
    }
    const updated = await this.prisma.migrationWorkerJob.update({
      where: { id: job.id },
      data: {
        status: MigrationWorkerJobStatus.QUEUED,
        attempts: 0,
        lastError: null,
        completedAt: null,
      },
    });
    const zlecenie = await this.prisma.migrationRequest.findUniqueOrThrow({
      where: { id: opts.migrationRequestId },
      select: { preBackupAt: true },
    });
    const statusZlecenia = this.statusWznowienia(zlecenie);
    await this.prisma.migrationRequest.update({
      where: { id: opts.migrationRequestId },
      data: {
        status: statusZlecenia,
        needsAttention: false,
        attentionReason: null,
        currentStep: statusZlecenia === MigrationStatus.RUNNING ? 'worker-queue' : 'queued',
        completedAt: null,
      },
    });
    await this.audit.record({
      action: MigrationActions.MIGRATION_WORKER_JOB_RETRIED,
      actorUserId: opts.actorUserId,
      details: { migrationRequestId: opts.migrationRequestId, jobId: job.id, kind: job.kind },
    });
    return this.toJobView(updated);
  }

  /**
   * Delta-sync przed cutoverem: ponowny rsync plików + ostatnia kopia baz + dosync poczty.
   * Dostępne dla zakończonych migracji — imapsync i mirror są idempotentne,
   * dociągają wyłącznie różnice od pierwszego transferu.
   *
   * P2-06 (decyzja 13) — bazy też: MYSQL_DELTA na czas kopiowania włącza na starej stronie tryb konserwacji
   * (sklep nie przyjmuje zamówień, których byśmy nie przenieśli) i podmienia bazę docelową na świeży zrzut.
   * Po nim WP_FIXUP jeszcze raz: ponowne kopiowanie plików nadpisuje wp-config.php wersją ze starego serwera
   * (stare dane bazy), więc bez tego kroku strona po dosynchronizowaniu traciła połączenie z bazą.
   */
  async queueDeltaSync(
    subscriptionId: string,
    userId: string,
    migrationRequestId: string,
  ): Promise<MigrationBundleDetail> {
    await this.assertSubscriptionForUser(subscriptionId, userId);
    const request = await this.prisma.migrationRequest.findFirst({
      where: { id: migrationRequestId, subscriptionId, userId },
      include: { workerJobs: true },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    if (request.status !== MigrationStatus.COMPLETED) {
      throw new BadRequestException('Delta-sync jest dostępny po zakończeniu pierwszego transferu.');
    }
    if (request.secretsPurgedAt) {
      throw new BadRequestException(
        'Dane dostępowe tej migracji zostały usunięte po okresie retencji – delta-sync nie jest już możliwy. ' +
          'Zleć nową migrację, jeśli potrzebujesz dograć zmiany.',
      );
    }
    const pendingDelta = request.workerJobs.some(
      (j) =>
        (j.kind === MigrationWorkerJobKind.FILES_DELTA ||
          j.kind === MigrationWorkerJobKind.MYSQL_DELTA ||
          j.kind === MigrationWorkerJobKind.IMAP_DELTA) &&
        (j.status === MigrationWorkerJobStatus.QUEUED ||
          j.status === MigrationWorkerJobStatus.RUNNING ||
          j.status === MigrationWorkerJobStatus.RETRYING),
    );
    if (pendingDelta) {
      throw new BadRequestException('Delta-sync jest już w kolejce.');
    }

    const bundle = JSON.parse(this.crypto.decrypt(request.sourceBundleEnc)) as {
      ftp?: unknown | null;
      mysql?: unknown[] | null;
      imap?: unknown[] | null;
    };
    const stamp = Date.now();
    const maxSeq = Math.max(0, ...request.workerJobs.map((j) => j.sequence));
    const jobs: Prisma.MigrationWorkerJobCreateManyInput[] = [];
    if (bundle.ftp) {
      jobs.push({
        migrationRequestId: request.id,
        kind: MigrationWorkerJobKind.FILES_DELTA,
        status: MigrationWorkerJobStatus.QUEUED,
        idempotencyKey: `migration:${subscriptionId}:${stamp}:files-delta`,
        sequence: maxSeq + 10,
        payload: { delta: true },
      });
    }
    const bazy = bundle.mysql ?? [];
    bazy.forEach((_, index) => {
      jobs.push({
        migrationRequestId: request.id,
        kind: MigrationWorkerJobKind.MYSQL_DELTA,
        status: MigrationWorkerJobStatus.QUEUED,
        idempotencyKey: `migration:${subscriptionId}:${stamp}:mysql-delta:${index}`,
        sequence: maxSeq + 20 + index,
        payload: { index, delta: true },
      });
    });
    if (bundle.ftp && bazy.length > 0) {
      jobs.push({
        migrationRequestId: request.id,
        kind: MigrationWorkerJobKind.WP_FIXUP,
        status: MigrationWorkerJobStatus.QUEUED,
        idempotencyKey: `migration:${subscriptionId}:${stamp}:wp-fixup-delta`,
        sequence: maxSeq + 20 + bazy.length,
        payload: { delta: true },
      });
    }
    (bundle.imap ?? []).forEach((_, index) => {
      jobs.push({
        migrationRequestId: request.id,
        kind: MigrationWorkerJobKind.IMAP_DELTA,
        status: MigrationWorkerJobStatus.QUEUED,
        idempotencyKey: `migration:${subscriptionId}:${stamp}:imap-delta:${index}`,
        sequence: maxSeq + 21 + bazy.length + index,
        payload: { index, delta: true },
      });
    });
    if (jobs.length === 0) {
      throw new BadRequestException('To zlecenie nie ma źródeł plików, baz ani poczty do delta-synca.');
    }

    await this.prisma.$transaction([
      this.prisma.migrationWorkerJob.createMany({ data: jobs }),
      this.prisma.migrationRequest.update({
        where: { id: request.id },
        data: { status: MigrationStatus.RUNNING, currentStep: 'delta', completedAt: null },
      }),
      this.prisma.subscriptionEvent.create({
        data: {
          subscriptionId,
          type: 'MIGRATION_DELTA_SYNC_QUEUED',
          details: { migrationRequestId: request.id, jobs: jobs.length },
        },
      }),
    ]);

    await this.audit.record({
      action: MigrationActions.MIGRATION_DELTA_SYNC_QUEUED,
      userId,
      actorUserId: userId,
      details: { subscriptionId, migrationRequestId: request.id, jobs: jobs.length },
    });

    return this.getBundleDetailForUser(subscriptionId, userId, request.id);
  }

  /**
   * Anulowanie migracji przez klienta. Dozwolone gdy w toku/oczekuje/eskalacja.
   * Zamykamy zlecenie i wszystkie nieukończone joby (worker przestaje je
   * leasować; job będący akurat w locie zamknie się jako CANCELED przez guard
   * w complete/fail). Idempotentne dla już zakończonych → błąd czytelny.
   */
  async cancelBundle(
    subscriptionId: string,
    userId: string,
    migrationRequestId: string,
  ): Promise<MigrationBundleDetail> {
    await this.assertSubscriptionForUser(subscriptionId, userId);
    const request = await this.prisma.migrationRequest.findFirst({
      where: { id: migrationRequestId, subscriptionId, userId },
      select: { id: true, status: true },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    const cancelable: MigrationStatus[] = [
      MigrationStatus.QUEUED,
      MigrationStatus.RUNNING,
      MigrationStatus.ATTENTION,
    ];
    if (!cancelable.includes(request.status)) {
      throw new BadRequestException(
        'Tej migracji nie można już anulować (jest zakończona lub anulowana).',
      );
    }

    await this.prisma.$transaction([
      this.prisma.migrationWorkerJob.updateMany({
        where: {
          migrationRequestId: request.id,
          status: {
            in: [
              MigrationWorkerJobStatus.QUEUED,
              MigrationWorkerJobStatus.RUNNING,
              MigrationWorkerJobStatus.RETRYING,
            ],
          },
        },
        data: { status: MigrationWorkerJobStatus.CANCELED, completedAt: new Date() },
      }),
      this.prisma.migrationRequest.update({
        where: { id: request.id },
        data: {
          status: MigrationStatus.CANCELED,
          needsAttention: false,
          attentionReason: null,
          currentStep: 'canceled',
          completedAt: new Date(),
        },
      }),
      this.prisma.subscriptionEvent.create({
        data: {
          subscriptionId,
          type: 'MIGRATION_CANCELED',
          details: { migrationRequestId: request.id, canceledBy: 'client' },
        },
      }),
    ]);

    await this.audit.record({
      action: MigrationActions.MIGRATION_CANCELED,
      userId,
      actorUserId: userId,
      details: { subscriptionId, migrationRequestId: request.id },
    });

    return this.getBundleDetailForUser(subscriptionId, userId, request.id);
  }

  /** Szczegóły zlecenia + kroki (bez sekretów) — widok klienta i staffa. */
  async getBundleDetailForUser(
    subscriptionId: string,
    userId: string,
    migrationRequestId: string,
  ): Promise<MigrationBundleDetail> {
    await this.assertSubscriptionForUser(subscriptionId, userId);
    const request = await this.prisma.migrationRequest.findFirst({
      where: { id: migrationRequestId, subscriptionId, userId },
      include: { workerJobs: { orderBy: { sequence: 'asc' } } },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    return {
      ...this.toSummary(request),
      jobs: request.workerJobs.map((j) => this.toJobView(j)),
    };
  }

  /** Szczegóły zlecenia dla staffa (z logami jobów). */
  async getBundleDetailForStaff(migrationRequestId: string) {
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: migrationRequestId },
      include: {
        workerJobs: { orderBy: { sequence: 'asc' } },
        subscription: {
          include: {
            account: true,
            user: { select: { id: true, email: true, firstName: true, lastName: true } },
            plan: { select: { name: true } },
          },
        },
      },
    });
    if (!request) throw new NotFoundException('Nie znaleziono zlecenia migracji.');
    return {
      ...this.toSummary(request),
      clientEmail: request.subscription.user.email,
      clientName:
        [request.subscription.user.firstName, request.subscription.user.lastName]
          .filter(Boolean)
          .join(' ') || null,
      clientUserId: request.subscription.user.id,
      planName: request.subscription.plan?.name ?? null,
      accountDomain: request.subscription.account?.domain ?? null,
      accountUsername: request.subscription.account?.daUsername ?? null,
      serverId: request.subscription.account?.serverId ?? null,
      subscriptionId: request.subscriptionId,
      // Dane wprowadzone przez klienta w formularzu migracyjnym — BEZ haseł.
      // Hasła nadal dostępne wyłącznie przez audytowane `revealSecretsForStaff`.
      // Po retencji (secretsPurgedAt) bundle jest pusty — sygnalizujemy to staffowi.
      secretsPurgedAt: request.secretsPurgedAt?.toISOString() ?? null,
      // PB-45 — migracja przygotowana przez obsługę: kto, dlaczego i co z decyzją klienta.
      zaKlienta: request.requestedByOperatorId
        ? {
            operatorId: request.requestedByOperatorId,
            powod: request.operatorReason,
            wygasa: request.consentExpiresAt?.toISOString() ?? null,
            decyzjaAt: request.consentDecidedAt?.toISOString() ?? null,
            stan: stanProsbyZgody(request, new Date()),
          }
        : null,
      sourceForm: request.secretsPurgedAt ? null : this.decodeSanitizedBundle(request.sourceBundleEnc),
      jobs: request.workerJobs.map((j) => ({
        ...this.toJobView(j),
        log: j.log,
        workerId: j.workerId,
        payload: this.sanitizeJobPayload(j.payload),
      })),
    };
  }

  /**
   * Odszyfrowuje bundle i zwraca podgląd danych z formularza klienta bez
   * jakichkolwiek sekretów (hasła zamienione na `••••••`). Do panelu staffa,
   * żeby operator widział u góry komplet wprowadzonych danych i miał kontrolę
   * nad każdym elementem osobno.
   */
  decodeSanitizedBundle(sourceBundleEnc: string): {
    targetDomain: string | null;
    sourceDomain: string | null;
    notes: string | null;
    ftp: {
      protocol: string;
      host: string;
      port: number;
      username: string;
      remotePath: string;
      hasPassword: boolean;
    } | null;
    mysql: Array<{ host: string; port: number; database: string; username: string; hasPassword: boolean }>;
    imap: Array<{ host: string; port: number; email: string; username: string; hasPassword: boolean }>;
    submittedAt: string | null;
  } | null {
    let bundle: {
      targetDomain?: string | null;
      sourceDomain?: string | null;
      notes?: string | null;
      submittedAt?: string | null;
      ftp?: {
        protocol?: string;
        host?: string;
        port?: number;
        username?: string;
        remotePath?: string;
        password?: string;
      } | null;
      mysql?: Array<{ host?: string; port?: number; database?: string; username?: string; password?: string }>;
      imap?: Array<{ host?: string; port?: number; email?: string; username?: string; password?: string }>;
    };
    try {
      bundle = JSON.parse(this.crypto.decrypt(sourceBundleEnc));
    } catch {
      return null;
    }
    return {
      targetDomain: bundle.targetDomain ?? null,
      sourceDomain: bundle.sourceDomain ?? null,
      notes: bundle.notes ?? null,
      submittedAt: bundle.submittedAt ?? null,
      ftp: bundle.ftp
        ? {
            protocol: bundle.ftp.protocol ?? 'sftp',
            host: bundle.ftp.host ?? '',
            port: bundle.ftp.port ?? 0,
            username: bundle.ftp.username ?? '',
            remotePath: bundle.ftp.remotePath ?? '/',
            hasPassword: !!bundle.ftp.password,
          }
        : null,
      mysql: (bundle.mysql ?? []).map((m) => ({
        host: m.host ?? '',
        port: m.port ?? 0,
        database: m.database ?? '',
        username: m.username ?? '',
        hasPassword: !!m.password,
      })),
      imap: (bundle.imap ?? []).map((m) => ({
        host: m.host ?? '',
        port: m.port ?? 0,
        email: m.email ?? m.username ?? '',
        username: m.username ?? '',
        hasPassword: !!m.password,
      })),
    };
  }

  /** Payload joba do panelu staffa bez sekretów docelowych (hasła baz DA). */
  private sanitizeJobPayload(payload: Prisma.JsonValue | null): Prisma.JsonValue | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
    if ('password' in clone) clone.password = '••••••';
    if (clone.targetDb && typeof clone.targetDb === 'object') {
      clone.targetDb = { ...(clone.targetDb as Record<string, unknown>), password: '••••••' };
    }
    return clone as Prisma.JsonValue;
  }

  async completeWorkerJobFromNode(opts: {
    serverId: string;
    jobId: string;
    bytesTransferred: bigint;
    filesTransferred: number;
    databasesMigrated?: number;
    mailboxesMigrated?: number;
    log?: string | null;
    integrity?: Record<string, unknown> | null;
  }) {
    const job = await this.assertWorkerJobForServer(opts.serverId, opts.jobId);
    // Zapis raportu spójności do payloadu joba (obok progressu).
    const basePayload =
      job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
        ? (job.payload as Record<string, unknown>)
        : {};
    const nextPayload = {
      ...basePayload,
      ...(opts.integrity ? { integrity: opts.integrity } : {}),
    } as Prisma.InputJsonValue;
    const updated = await this.prisma.$transaction(async (tx) => {
      const workerJob = await tx.migrationWorkerJob.update({
        where: { id: job.id },
        data: {
          status: MigrationWorkerJobStatus.COMPLETED,
          completedAt: new Date(),
          log: trimWorkerLog(opts.log),
          lastError: null,
          payload: nextPayload,
        },
      });
      const remaining = await tx.migrationWorkerJob.count({
        where: {
          migrationRequestId: job.migrationRequestId,
          id: { not: job.id },
          status: { in: [MigrationWorkerJobStatus.QUEUED, MigrationWorkerJobStatus.RUNNING, MigrationWorkerJobStatus.RETRYING] },
        },
      });
      // Jeśli klient w międzyczasie anulował zlecenie, nie wskrzeszamy statusu —
      // liczniki nadal zliczamy (audyt tego, co worker zdążył przenieść).
      const current = await tx.migrationRequest.findUnique({
        where: { id: job.migrationRequestId },
        select: { status: true },
      });
      const canceled = current?.status === MigrationStatus.CANCELED;
      await tx.migrationRequest.update({
        where: { id: job.migrationRequestId },
        data: {
          status: canceled
            ? MigrationStatus.CANCELED
            : remaining === 0
              ? MigrationStatus.COMPLETED
              : MigrationStatus.RUNNING,
          currentStep: canceled ? 'canceled' : remaining === 0 ? 'done' : 'worker-queue',
          bytesTransferred: { increment: opts.bytesTransferred },
          filesTransferred: { increment: opts.filesTransferred },
          databasesMigrated: { increment: opts.databasesMigrated ?? 0 },
          mailboxesMigrated: { increment: opts.mailboxesMigrated ?? 0 },
          completedAt: canceled || remaining === 0 ? new Date() : null,
          lastError: null,
        },
      });
      return workerJob;
    });

    await this.audit.record({
      action: MigrationActions.MIGRATION_WORKER_JOB_COMPLETED,
      userId: job.migrationRequest.userId,
      details: {
        migrationRequestId: job.migrationRequestId,
        jobId: job.id,
        serverId: opts.serverId,
        bytesTransferred: opts.bytesTransferred.toString(),
        filesTransferred: opts.filesTransferred,
      },
    });
    const request = await this.prisma.migrationRequest.findUnique({
      where: { id: job.migrationRequestId },
      select: { status: true, subscriptionId: true },
    });
    await this.prisma.subscriptionEvent.create({
      data: {
        subscriptionId: job.migrationRequest.subscriptionId,
        type:
          request?.status === MigrationStatus.COMPLETED
            ? 'MIGRATION_BUNDLE_COMPLETED'
            : 'MIGRATION_WORKER_JOB_COMPLETED',
        details: {
          migrationRequestId: job.migrationRequestId,
          jobId: job.id,
          kind: job.kind,
          nextStatus: request?.status ?? null,
        },
      },
    });
    return { ok: true as const, jobId: updated.id };
  }

  async failWorkerJobFromNode(opts: {
    serverId: string;
    jobId: string;
    error: string;
    log?: string | null;
    retryable?: boolean;
  }) {
    const job = await this.assertWorkerJobForServer(opts.serverId, opts.jobId);

    // Zlecenie anulowane w międzyczasie — nie ponawiamy i nie eskalujemy.
    // Job zamykamy jako CANCELED, request zostaje CANCELED.
    if (job.migrationRequest.status === MigrationStatus.CANCELED) {
      await this.prisma.migrationWorkerJob.update({
        where: { id: job.id },
        data: {
          status: MigrationWorkerJobStatus.CANCELED,
          lastError: opts.error,
          log: trimWorkerLog(opts.log),
          completedAt: new Date(),
        },
      });
      return { ok: true as const, status: MigrationWorkerJobStatus.CANCELED };
    }

    // Test strony w zleceniu bez bazy — błąd strony to oczekiwany skutek (baza zostaje u starego dostawcy):
    // krok kończy się z uwagą dla klienta, migracja się domyka, zespół nic nie dostaje.
    const payloadJoba =
      job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
        ? (job.payload as Record<string, unknown>)
        : {};
    if (job.kind === MigrationWorkerJobKind.HTTP_POST_CHECK && payloadJoba.bezBazy === true) {
      const wynik = await this.completeWorkerJobFromNode({
        serverId: opts.serverId,
        jobId: opts.jobId,
        bytesTransferred: 0n,
        filesTransferred: 0,
        log: opts.log,
      });
      await this.prisma.migrationWorkerJob.update({
        where: { id: job.id },
        data: { lastError: opts.error, payload: { ...payloadJoba, uwaga: 'strona-bez-bazy' } as Prisma.InputJsonValue },
      });
      return wynik;
    }

    const nextStatus =
      opts.retryable === true && job.attempts < job.maxAttempts
        ? MigrationWorkerJobStatus.RETRYING
        : MigrationWorkerJobStatus.FAILED;
    await this.prisma.$transaction(async (tx) => {
      await tx.migrationWorkerJob.update({
        where: { id: job.id },
        data: {
          status: nextStatus,
          lastError: opts.error,
          log: trimWorkerLog(opts.log),
          completedAt: nextStatus === MigrationWorkerJobStatus.FAILED ? new Date() : null,
        },
      });
      if (nextStatus === MigrationWorkerJobStatus.RETRYING) {
        await tx.migrationRequest.update({
          where: { id: job.migrationRequestId },
          data: {
            status: MigrationStatus.RUNNING,
            currentStep: workerStep(job.kind),
            lastError: opts.error,
          },
        });
      }
    });
    await this.audit.record({
      action: MigrationActions.MIGRATION_WORKER_JOB_FAILED,
      userId: job.migrationRequest.userId,
      details: {
        migrationRequestId: job.migrationRequestId,
        jobId: job.id,
        serverId: opts.serverId,
        retryable: opts.retryable === true,
        status: nextStatus,
      },
    });
    await this.prisma.subscriptionEvent.create({
      data: {
        subscriptionId: job.migrationRequest.subscriptionId,
        type:
          nextStatus === MigrationWorkerJobStatus.FAILED
            ? 'MIGRATION_BUNDLE_FAILED'
            : 'MIGRATION_WORKER_JOB_RETRYING',
        details: {
          migrationRequestId: job.migrationRequestId,
          jobId: job.id,
          kind: job.kind,
          retryable: opts.retryable === true,
          error: opts.error,
        },
      },
    });

    // Wyczerpane próby = automat staje, zlecenie idzie do staffa jako „Pilne”.
    if (nextStatus === MigrationWorkerJobStatus.FAILED) {
      await this.escalateToStaff(
        job.migrationRequestId,
        `Krok ${workerStep(job.kind)} nie powiódł się po ${job.attempts}/${job.maxAttempts} próbach: ${opts.error}`,
      );
    }
    return { ok: true as const, status: nextStatus };
  }

  private async assertWorkerJobForServer(serverId: string, jobId: string) {
    const job = await this.prisma.migrationWorkerJob.findUnique({
      where: { id: jobId },
      include: {
        migrationRequest: {
          include: {
            subscription: { include: { account: true } },
          },
        },
      },
    });
    if (!job || job.migrationRequest.subscription.account?.serverId !== serverId) {
      throw new NotFoundException('Migration worker job not found for this node.');
    }
    return job;
  }

  private toSummary(row: {
    id: string;
    status: MigrationStatus;
    currentStep: string | null;
    targetDomain: string | null;
    sourcePanelType: string | null;
    needsAttention: boolean;
    attentionReason: string | null;
    cutoverMode: string | null;
    cutoverAt: Date | null;
    bytesTransferred: bigint;
    filesTransferred: number;
    databasesMigrated: number;
    mailboxesMigrated: number;
    startedAt: Date | null;
    completedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    lastError: string | null;
    ticketId: string | null;
    consentExpiresAt?: Date | null;
    consentDecidedAt?: Date | null;
  }): MigrationRequestSummary {
    return {
      id: row.id,
      status: row.status,
      currentStep: row.currentStep,
      targetDomain: row.targetDomain,
      sourcePanelType: row.sourcePanelType,
      needsAttention: row.needsAttention,
      attentionReason: row.attentionReason,
      cutoverMode: row.cutoverMode,
      cutoverAt: row.cutoverAt?.toISOString() ?? null,
      bytesTransferred: row.bytesTransferred.toString(),
      filesTransferred: row.filesTransferred,
      databasesMigrated: row.databasesMigrated,
      mailboxesMigrated: row.mailboxesMigrated,
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      lastError: row.lastError,
      ticketId: row.ticketId,
      // Tylko prośba wciąż ważna — po terminie (zanim cron ją anuluje) baner już się nie pokazuje.
      consentExpiresAt:
        row.status === MigrationStatus.DRAFT && !row.consentDecidedAt && row.consentExpiresAt && row.consentExpiresAt > new Date()
          ? row.consentExpiresAt.toISOString()
          : null,
    };
  }

  private toJobView(job: {
    id: string;
    kind: MigrationWorkerJobKind;
    status: MigrationWorkerJobStatus;
    sequence: number;
    attempts: number;
    maxAttempts: number;
    lastError: string | null;
    payload: Prisma.JsonValue | null;
    lastHeartbeatAt: Date | null;
    startedAt: Date | null;
    completedAt: Date | null;
  }): MigrationJobView {
    let progress: MigrationJobView['progress'] = null;
    let integrity: Record<string, unknown> | null = null;
    let uwaga: MigrationJobView['uwaga'] = null;
    if (job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)) {
      const payloadObj = job.payload as Record<string, unknown>;
      if (payloadObj.uwaga === 'strona-bez-bazy') uwaga = 'strona-bez-bazy';
      const raw = payloadObj.progress;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const p = raw as Record<string, unknown>;
        progress = {
          bytes: String(p.bytes ?? '0'),
          files: Number(p.files ?? 0),
          note: typeof p.note === 'string' ? p.note : null,
          at: String(p.at ?? ''),
        };
      }
      if (payloadObj.integrity && typeof payloadObj.integrity === 'object' && !Array.isArray(payloadObj.integrity)) {
        integrity = payloadObj.integrity as Record<string, unknown>;
      }
    }
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      sequence: job.sequence,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      lastError: job.lastError,
      progress,
      integrity,
      uwaga,
      lastHeartbeatAt: job.lastHeartbeatAt?.toISOString() ?? null,
      startedAt: job.startedAt?.toISOString() ?? null,
      completedAt: job.completedAt?.toISOString() ?? null,
    };
  }

  async listMigrationTimelineForUser(subscriptionId: string, userId: string): Promise<MigrationViewRow[]> {
    await this.assertSubscriptionForUser(subscriptionId, userId);
    // K2 — klient widzi tylko zdarzenia od ostatniej zmiany właściciela (wcześniejsze: stary hosting poprzedniego).
    const rows = await this.listMigrationTimelineRaw(await zdarzeniaUslugiDlaKlienta(this.prisma, subscriptionId));
    return rows.map((row) => (row.type.startsWith('MIGRATION_INTERNAL_') ? { ...row, details: tylkoDlaKlienta(row.details) } : row));
  }

  async listMigrationTimelineForAdmin(subscriptionId: string): Promise<MigrationViewRow[]> {
    const sub = await this.prisma.subscription.findUnique({ where: { id: subscriptionId }, select: { id: true } });
    if (!sub) throw new NotFoundException('Nie znaleziono usługi.');
    return this.listMigrationTimelineRaw({ subscriptionId });
  }

  private async listMigrationTimelineRaw(zakres: Prisma.SubscriptionEventWhereInput): Promise<MigrationViewRow[]> {
    const rows = await this.prisma.subscriptionEvent.findMany({
      where: { ...zakres, type: { startsWith: 'MIGRATION_' } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { id: true, type: true, createdAt: true, details: true },
    });
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      createdAt: row.createdAt.toISOString(),
      details: this.sanitizeDetails(row.details),
    }));
  }

  private sanitizeDetails(raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const d = { ...(raw as Record<string, unknown>) };
    if ('sourceSecretEnc' in d) {
      d.sourceSecretEnc = '[encrypted]';
    }
    return d;
  }
}

/**
 * PB-44 — migrację wewnętrzną zleca obsługa. W zdarzeniach są: wewnętrzny powód operatora (`notes`), id węzła
 * docelowego, id operatora, login konta na węźle i surowy błąd kopii — klient dostaje tylko to, co jego dotyczy.
 */
const POLA_MIGRACJI_WEWNETRZNEJ_DLA_KLIENTA = ['requestId', 'ticketId', 'requestedAt', 'queuedAt', 'createdAt', 'completedAt', 'accountDomain', 'backupTriggered', 'stage'];

function tylkoDlaKlienta(details: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!details) return null;
  return Object.fromEntries(POLA_MIGRACJI_WEWNETRZNEJ_DLA_KLIENTA.filter((k) => k in details).map((k) => [k, details[k]]));
}

/** E-21 — skrzynka = adres + host + hasło (port domyślnie 993, login = adres); do bundla i workera idą uzupełnione wartości. */
export function normalizujZlecenie(wejscie: CreateMigrationBundleDto): CreateMigrationBundleDto {
  const domena = (d: string | undefined) => (d === undefined ? undefined : d.trim().toLowerCase().replace(/\.$/, '') || undefined);
  const out: CreateMigrationBundleDto = { ...wejscie, targetDomain: domena(wejscie.targetDomain), sourceDomain: domena(wejscie.sourceDomain) };
  if (out.targetDomain === undefined) delete out.targetDomain;
  if (out.sourceDomain === undefined) delete out.sourceDomain;
  return wejscie.imap ? { ...out, imap: wejscie.imap.map(uzupelnijSkrzynke) } : out;
}

/**
 * 14.10 — nazwa domeny w zleceniu migracji (docelowa i źródłowa do `wp search-replace`). Te same reguły co
 * VG_RE_DOMAIN w ops/scripts/lib/migration-input-guard.sh (druga warstwa na węźle).
 */
export const DOMENA_MIGRACJI = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

async function assertSourceHostsPublic(hosts: Array<string | undefined | null>): Promise<void> {
  for (const host of new Set(hosts.filter((h): h is string => !!h && !!h.trim()))) {
    await resolvePublicHost(host.trim());
  }
}

function trimWorkerLog(log: string | null | undefined): string | null {
  if (!log) return null;
  return log.length > 262_144 ? log.slice(-262_144) : log;
}

/**
 * Kolejność kroków (pole `sequence`): pliki → bazy → WP fixup → poczta →
 * post-check HTTP. Lease wykonuje kroki jednego zlecenia ściśle po kolei,
 * dzięki czemu WP_FIXUP zawsze widzi już zaimportowane pliki i bazy.
 */
function buildWorkerJobs(
  subscriptionId: string,
  dto: CreateMigrationBundleDto,
  accountDomain: string | null,
): Prisma.MigrationWorkerJobCreateWithoutMigrationRequestInput[] {
  const stamp = Date.now();
  const targetDomain = dto.targetDomain ?? accountDomain ?? null;
  const jobs: Prisma.MigrationWorkerJobCreateWithoutMigrationRequestInput[] = [];
  if (dto.ftp) {
    jobs.push({
      kind: MigrationWorkerJobKind.FILES_SFTP_RSYNC,
      status: MigrationWorkerJobStatus.QUEUED,
      idempotencyKey: `migration:${subscriptionId}:${stamp}:files`,
      sequence: 10,
      payload: {
        targetPath: 'public_html',
        targetDomain,
        sourceProtocol: dto.ftp.protocol ?? 'sftp',
        sourceHost: dto.ftp.host,
        sourcePort: dto.ftp.port,
        sourceUsername: dto.ftp.username,
        sourceRemotePath: dto.ftp.remotePath ?? '/',
      },
    });
  }
  dto.mysql?.forEach((source, index) => {
    jobs.push({
      kind: MigrationWorkerJobKind.MYSQL_IMPORT,
      status: MigrationWorkerJobStatus.QUEUED,
      idempotencyKey: `migration:${subscriptionId}:${stamp}:mysql:${index}`,
      sequence: 20 + index,
      payload: { index, database: source.database, targetDomain },
    });
  });
  // WP fixup ma sens tylko, gdy przenosimy i pliki, i bazę.
  if (dto.ftp && (dto.mysql?.length ?? 0) > 0) {
    jobs.push({
      kind: MigrationWorkerJobKind.WP_FIXUP,
      status: MigrationWorkerJobStatus.QUEUED,
      idempotencyKey: `migration:${subscriptionId}:${stamp}:wp-fixup`,
      sequence: 50,
      payload: {
        targetDomain,
        sourceDomain: dto.sourceDomain ?? null,
        sourceDatabases: (dto.mysql ?? []).map((m) => m.database),
      },
    });
  }
  dto.imap?.forEach((source, index) => {
    jobs.push({
      kind: MigrationWorkerJobKind.IMAP_SYNC,
      status: MigrationWorkerJobStatus.QUEUED,
      idempotencyKey: `migration:${subscriptionId}:${stamp}:imap:${index}`,
      sequence: 60 + index,
      payload: { index, username: source.username, targetDomain },
    });
  });
  // Test strony tylko, gdy przenosimy stronę (pliki/bazy) — sama poczta nie zmienia tego, co serwuje domena
  // (t1 03.10: migracja skrzynki pokazywała krok „Test działania strony”).
  if (targetDomain && (dto.ftp || (dto.mysql?.length ?? 0) > 0)) {
    jobs.push({
      kind: MigrationWorkerJobKind.HTTP_POST_CHECK,
      status: MigrationWorkerJobStatus.QUEUED,
      idempotencyKey: `migration:${subscriptionId}:${stamp}:http-post-check`,
      sequence: 90,
      // Bez bazy w zleceniu (zakres „Pliki”) strona dynamiczna i tak odpowie błędem bazy — test jest wtedy
      // informacyjny: nie eskaluje, klient dostaje wskazówkę (t1, 08.10: WordPress bez bazy → 500 → „Pilne”).
      payload: { targetDomain, url: `https://${targetDomain}`, bezBazy: (dto.mysql?.length ?? 0) === 0 },
    });
  }
  return jobs;
}

function workerStep(kind: MigrationWorkerJobKind): string {
  switch (kind) {
    case MigrationWorkerJobKind.FILES_SFTP_RSYNC:
      return 'files';
    case MigrationWorkerJobKind.FILES_DELTA:
      return 'files-delta';
    case MigrationWorkerJobKind.MYSQL_IMPORT:
      return 'mysql';
    case MigrationWorkerJobKind.MYSQL_DELTA:
      return 'mysql-delta';
    case MigrationWorkerJobKind.WP_FIXUP:
      return 'wp-fixup';
    case MigrationWorkerJobKind.IMAP_SYNC:
      return 'imap';
    case MigrationWorkerJobKind.IMAP_DELTA:
      return 'imap-delta';
    case MigrationWorkerJobKind.HTTP_POST_CHECK:
      return 'http-post-check';
  }
}


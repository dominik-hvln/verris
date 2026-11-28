/**
 * Centralized list of audit log action codes.
 *
 * `AuditLog.action` is a free-form `String` in the DB schema, but in code we
 * keep all known action codes here so admin panel filters and analytics can
 * group them by category. Adding a new action = adding a constant here +
 * extending the `RODO_ACTIONS` / `SECURITY_ACTIONS` etc. set if relevant.
 */

// ---------------------------------------------------------------------------
// RODO / GDPR (Sprint 1)
// ---------------------------------------------------------------------------

export const RodoActions = {
  CONSENT_GRANTED: 'CONSENT_GRANTED',
  CONSENT_WITHDRAWN: 'CONSENT_WITHDRAWN',
  RE_CONSENT_GRANTED: 'RE_CONSENT_GRANTED',

  MARKETING_OPT_IN: 'MARKETING_OPT_IN',
  MARKETING_OPT_OUT: 'MARKETING_OPT_OUT',

  DATA_EXPORT_REQUESTED: 'DATA_EXPORT_REQUESTED',
  DATA_EXPORT_GENERATED: 'DATA_EXPORT_GENERATED',
  DATA_EXPORT_DOWNLOADED: 'DATA_EXPORT_DOWNLOADED',
  DATA_EXPORT_EXPIRED: 'DATA_EXPORT_EXPIRED',
  DATA_EXPORT_FAILED: 'DATA_EXPORT_FAILED',

  ACCOUNT_DELETION_REQUESTED: 'ACCOUNT_DELETION_REQUESTED',
  ACCOUNT_DELETION_CANCELLED: 'ACCOUNT_DELETION_CANCELLED',
  ACCOUNT_ANONYMIZED: 'ACCOUNT_ANONYMIZED',
  /** DirectAdmin-side hard purge of a hosting account (30 days post-anon). */
  ACCOUNT_DA_PURGED: 'ACCOUNT_DA_PURGED',

  LEGAL_DOC_VERSION_PUBLISHED: 'LEGAL_DOC_VERSION_PUBLISHED',
  LEGAL_DOC_VERSION_RETIRED: 'LEGAL_DOC_VERSION_RETIRED',

  /** B2B clients accepting the current DPA version. */
  DPA_ACCEPTED: 'DPA_ACCEPTED',
  /** Successful issuance of a downloadable signed DPA PDF. */
  DPA_PDF_GENERATED: 'DPA_PDF_GENERATED',

  ADMIN_FORCED_DATA_EXPORT: 'ADMIN_FORCED_DATA_EXPORT',
  ADMIN_FORCED_ACCOUNT_ANONYMIZED: 'ADMIN_FORCED_ACCOUNT_ANONYMIZED',

  RETENTION_PURGE: 'RETENTION_PURGE',
} as const;

export type RodoAction = (typeof RodoActions)[keyof typeof RodoActions];

/**
 * Set of all RODO action codes. Used by admin panel filter
 * `?category=RODO` to scope the audit log view.
 */
export const RODO_ACTION_SET: ReadonlySet<string> = new Set(Object.values(RodoActions));

export function isRodoAction(action: string): boolean {
  return RODO_ACTION_SET.has(action);
}

// ---------------------------------------------------------------------------
// Support / BOK (Sprint 3)
// ---------------------------------------------------------------------------

export const SupportActions = {
  /** Staff/admin uruchomił diagnostykę DNS+TLS z profilu klienta. */
  STAFF_DNS_TLS_DIAGNOSTIC: 'STAFF_DNS_TLS_DIAGNOSTIC',
  /** PB-42 — operator podejrzał sekcję konta klienta (domeny, DNS, poczta, bazy, PHP, SSL, cron, logi, kopie); details.sekcja. */
  OPERATOR_ACCOUNT_VIEWED: 'OPERATOR_ACCOUNT_VIEWED',
  /**
   * Audyt Fali 3 — operator otworzył „Złośliwe pliki floty” (ścieżki plików wielu kont naraz); dziennik zespołu,
   * details: serverId (null = cała flota), kont (ile kont z wykryciem wydano). Odczyt jednego konta — OPERATOR_ACCOUNT_VIEWED.
   */
  FLEET_MALWARE_VIEWED: 'FLEET_MALWARE_VIEWED',
  /** Decyzja 08.10 — operator (staff/admin) otworzył kartę klienta (profil 360° z notatką); details.sekcja = zakładka. */
  OPERATOR_CUSTOMER_CARD_VIEWED: 'OPERATOR_CUSTOMER_CARD_VIEWED',
  /** F2.4 — operator wyeksportował listę (klienci / usługi) do CSV; details: lista, filtry, wierszy. Dane osobowe. */
  OPERATOR_LIST_EXPORTED: 'OPERATOR_LIST_EXPORTED',
  /**
   * F2.2 — operator zmienił coś na koncie klienta z paska akcji karty usługi (reset hasła skrzynki/FTP/bazy, SSL,
   * PHP, kopia, skan, DNS); details: akcja, powod, zgloszenieId, cel, wynik (ok/blad). Klient widzi osobny wpis
   * HOSTING_* jako „obsługa Verris (zgłoszenie #…)” — ten jest dziennikiem zespołu.
   */
  OPERATOR_ACCOUNT_CHANGED: 'OPERATOR_ACCOUNT_CHANGED',
  /**
   * F2.7 — operator zmienił domenę klienta u rejestratora z karty domeny (blokada, kod EPP, NS, odnowienie z portfela
   * albo na koszt Verris, ponowienie rejestracji/transferu); details: domain, akcja, powod, zgloszenieId, wynik.
   * Klient widzi osobny wpis DOMAIN_* jako „obsługa Verris (zgłoszenie #…)” — ten jest dziennikiem zespołu.
   */
  OPERATOR_DOMAIN_CHANGED: 'OPERATOR_DOMAIN_CHANGED',
  /** F3.1 — węzeł usunął z kolejki wiadomości konta (zlecenie „Usuń wiadomości konta z kolejki”); details.usunieto. */
  MAIL_QUEUE_MESSAGES_REMOVED: 'MAIL_QUEUE_MESSAGES_REMOVED',
  /** F3.1 — operator odczytał albo wypchnął kolejkę poczty całego węzła; details.serverId, tryb. */
  NODE_MAIL_QUEUE_VIEWED: 'NODE_MAIL_QUEUE_VIEWED',
  NODE_MAIL_QUEUE_FLUSHED: 'NODE_MAIL_QUEUE_FLUSHED',
  /** F3.2 (D5) — blokady IP fail2ban węzła: odczyt listy, odblokowanie adresu i zmiana białej listy (z powodem). */
  NODE_IP_BLOCKS_VIEWED: 'NODE_IP_BLOCKS_VIEWED',
  NODE_IP_UNBLOCK_QUEUED: 'NODE_IP_UNBLOCK_QUEUED',
  NODE_IP_ALLOWLIST_CHANGED: 'NODE_IP_ALLOWLIST_CHANGED',
  /** F3.1 — najwięksi nadawcy i odrzucenia węzła (agregat z logu poczty) i sprawdzenie IP węzła na listach RBL. */
  NODE_MAIL_STATS_VIEWED: 'NODE_MAIL_STATS_VIEWED',
  NODE_RBL_CHECKED: 'NODE_RBL_CHECKED',
  /** F3.1 — węzeł potwierdził limit wysyłki konta (po zmianie albo odczycie); details.przed, po (null = domyślny). */
  MAIL_SEND_LIMIT_CONFIRMED: 'MAIL_SEND_LIMIT_CONFIRMED',
  /** F3.4 — usługi i logi węzła: sprawdzenie stanu, zlecenie restartu (z powodem), odczyt logu z białej listy. */
  NODE_SERVICES_CHECKED: 'NODE_SERVICES_CHECKED',
  NODE_SERVICE_RESTART_QUEUED: 'NODE_SERVICE_RESTART_QUEUED',
  NODE_LOG_VIEWED: 'NODE_LOG_VIEWED',
  /** F3.8 — mail do klienta z szablonu (karta klienta); details: szablon, temat, zgloszenieId, emailLogId, wynik. */
  OPERATOR_CUSTOMER_MAILED: 'OPERATOR_CUSTOMER_MAILED',
  /** F3.8 — komunikat serwisowy do klientów węzła albo planu: zlecenie (zakres, cel, odbiorców, powód) i zatrzymanie. */
  SERVICE_NOTICE_QUEUED: 'SERVICE_NOTICE_QUEUED',
  SERVICE_NOTICE_STOPPED: 'SERVICE_NOTICE_STOPPED',
} as const;

// ---------------------------------------------------------------------------
// Admin operacyjny (Sprint 4)
// ---------------------------------------------------------------------------

export const AdminCustomerActions = {
  CUSTOMER_LOGIN_BLOCK_UPDATED: 'ADMIN_CUSTOMER_LOGIN_BLOCK_UPDATED',
  CUSTOMER_INTERNAL_NOTE_UPDATED: 'ADMIN_CUSTOMER_INTERNAL_NOTE_UPDATED',
  // PROD-03 — oznaczenie konta jako wewnętrzne (testowe).
  CUSTOMER_INTERNAL_FLAG_UPDATED: 'ADMIN_CUSTOMER_INTERNAL_FLAG_UPDATED',
  // L-11 — dostawca/model poziomów asystenta AI, ceny i limit klienta.
  AI_SETTINGS_UPDATED: 'ADMIN_AI_SETTINGS_UPDATED',
  CUSTOMER_EMAIL_CHANGED: 'ADMIN_CUSTOMER_EMAIL_CHANGED',
  CUSTOMER_PASSWORD_RESET_BY_ADMIN: 'ADMIN_CUSTOMER_PASSWORD_RESET_BY_ADMIN',
  CUSTOMER_GRAFANA_ACCESS_TOGGLED: 'ADMIN_CUSTOMER_GRAFANA_ACCESS_TOGGLED',
  CUSTOMER_CREATED_BY_OPERATOR: 'ADMIN_CUSTOMER_CREATED_BY_OPERATOR',
  // F2.4 — notatki wewnętrzne o kliencie (bez treści w dzienniku).
  CUSTOMER_NOTE_ADDED: 'ADMIN_CUSTOMER_NOTE_ADDED',
  CUSTOMER_NOTE_PINNED: 'ADMIN_CUSTOMER_NOTE_PINNED',
} as const;

/**
 * Akcje powiązane z planami produktowymi i Stripe Price IDs (Sprint 4 / R-05).
 */
export const AdminPlanActions = {
  PLAN_CREATED: 'PLAN_CREATED',
  PLAN_UPDATED: 'PLAN_UPDATED',
  PLAN_DEACTIVATED: 'PLAN_DEACTIVATED',
} as const;

/**
 * Akcje powiązane z fakturowaniem widziane od strony admina (Sprint 4 / R-10).
 */
export const AdminInvoiceActions = {
  INVOICE_PDF_DOWNLOADED_BY_ADMIN: 'ADMIN_INVOICE_PDF_DOWNLOADED',
  INVOICES_CSV_EXPORTED: 'ADMIN_INVOICES_CSV_EXPORTED',
} as const;

/** Decyzja 09.10 — status VAT nabywcy (cena netto poza UE tylko po weryfikacji obsługi). */
export const VatNabywcyActions = {
  ZWERYFIKOWANY: 'VAT_NABYWCA_ZWERYFIKOWANY',
  WERYFIKACJA_COFNIETA: 'VAT_NABYWCA_WERYFIKACJA_COFNIETA',
  DANE_ZMIENIONE: 'VAT_NABYWCA_DANE_ZMIENIONE',
  /** Wpis z migracji 20261009180000 — konto spoza UE do weryfikacji, do tego czasu 23%. */
  WERYFIKACJA_WYMAGANA: 'VAT_NABYWCA_WERYFIKACJA_WYMAGANA',
} as const;

/**
 * Akcje powiązane z infrastrukturą węzłów (maintenance mode, A-08).
 */
export const AdminNodeActions = {
  NODE_MAINTENANCE_MODE_TOGGLED: 'ADMIN_NODE_MAINTENANCE_MODE_TOGGLED',
  // Paczka 137 — wyciszenie węzła (bez alarmów i czerwonego statusu publicznego; SLA bez zmian).
  NODE_MUTED: 'ADMIN_NODE_MUTED',
  NODE_UNMUTED: 'ADMIN_NODE_UNMUTED',
  MAINTENANCE_WINDOW_CREATED: 'ADMIN_MAINTENANCE_WINDOW_CREATED',
  MAINTENANCE_WINDOW_UPDATED: 'ADMIN_MAINTENANCE_WINDOW_UPDATED',
  STATUS_WEBHOOK_ENDPOINT_CREATED: 'ADMIN_STATUS_WEBHOOK_ENDPOINT_CREATED',
  STATUS_WEBHOOK_ENDPOINT_UPDATED: 'ADMIN_STATUS_WEBHOOK_ENDPOINT_UPDATED',
  // Wiadomość systemowa węzła dla konta (WiadomosciWezlaScheduler) — tylko operator, bez userId.
  NODE_SYSTEM_MESSAGE: 'NODE_SYSTEM_MESSAGE',
  // Paczka 137 — serwer WWW węzła (z manifestu / Apache tymczasowo / LiteSpeed) z karty węzła.
  NODE_WEBSERVER_OVERRIDE_SET: 'ADMIN_NODE_WEBSERVER_OVERRIDE_SET',
} as const;

export const ProvisioningActions = {
  PROVISIONING_JOB_QUEUED: 'PROVISIONING_JOB_QUEUED',
  PROVISIONING_JOB_STARTED: 'PROVISIONING_JOB_STARTED',
  PROVISIONING_JOB_RETRYING: 'PROVISIONING_JOB_RETRYING',
  PROVISIONING_JOB_FAILED: 'PROVISIONING_JOB_FAILED',
  PROVISIONING_JOB_COMPLETED: 'PROVISIONING_JOB_COMPLETED',
  PROVISIONING_JOB_RETRIED_BY_ADMIN: 'PROVISIONING_JOB_RETRIED_BY_ADMIN',
  /**
   * X-32 — martwy job usunięty z kolejki ręką operatora.
   *
   * Osobna akcja, a nie wariant retry: w raportach odrzucenie i ponowienie
   * to dwie różne decyzje i nie wolno im się zlewać. Wpis niesie subskrypcję,
   * joba, liczbę prób, ostatni błąd i POWÓD podany przez człowieka.
   */
  PROVISIONING_JOB_DISCARDED_BY_ADMIN: 'PROVISIONING_JOB_DISCARDED_BY_ADMIN',
} as const;

/**
 * Per-account hosting resource changes performed from the client panel
 * (databases, FTP, mailboxes, cron, files). Destructive ones in particular
 * give an audit trail for security/RODO.
 */
export const HostingResourceActions = {
  HOSTING_DB_CREATED: 'HOSTING_DB_CREATED',
  HOSTING_DB_DELETED: 'HOSTING_DB_DELETED',
  HOSTING_FTP_CREATED: 'HOSTING_FTP_CREATED',
  HOSTING_FTP_DELETED: 'HOSTING_FTP_DELETED',
  HOSTING_FTP_PASSWORD_CHANGED: 'HOSTING_FTP_PASSWORD_CHANGED',
  HOSTING_EMAIL_CREATED: 'HOSTING_EMAIL_CREATED',
  HOSTING_EMAIL_DELETED: 'HOSTING_EMAIL_DELETED',
  HOSTING_EMAIL_PASSWORD_CHANGED: 'HOSTING_EMAIL_PASSWORD_CHANGED',
  HOSTING_EMAIL_QUOTA_CHANGED: 'HOSTING_EMAIL_QUOTA_CHANGED',
  HOSTING_CRON_CREATED: 'HOSTING_CRON_CREATED',
  HOSTING_CRON_DELETED: 'HOSTING_CRON_DELETED',
  HOSTING_FILE_DELETED: 'HOSTING_FILE_DELETED',
  HOSTING_FILE_WRITTEN: 'HOSTING_FILE_WRITTEN',
  HOSTING_FILE_RENAMED: 'HOSTING_FILE_RENAMED',
  HOSTING_FILE_UPLOADED: 'HOSTING_FILE_UPLOADED',
  HOSTING_SUBDOMAIN_CREATED: 'HOSTING_SUBDOMAIN_CREATED',
  HOSTING_SUBDOMAIN_DELETED: 'HOSTING_SUBDOMAIN_DELETED',
  HOSTING_EMAIL_FORWARD_CREATED: 'HOSTING_EMAIL_FORWARD_CREATED',
  HOSTING_EMAIL_FORWARD_DELETED: 'HOSTING_EMAIL_FORWARD_DELETED',
  HOSTING_AUTORESPONDER_SET: 'HOSTING_AUTORESPONDER_SET',
  HOSTING_AUTORESPONDER_DELETED: 'HOSTING_AUTORESPONDER_DELETED',
  HOSTING_REDIRECT_CREATED: 'HOSTING_REDIRECT_CREATED',
  HOSTING_REDIRECT_DELETED: 'HOSTING_REDIRECT_DELETED',
  HOSTING_DIRPROTECT_SET: 'HOSTING_DIRPROTECT_SET',
  HOSTING_DIRPROTECT_DELETED: 'HOSTING_DIRPROTECT_DELETED',
  HOSTING_ADDON_DOMAIN_CREATED: 'HOSTING_ADDON_DOMAIN_CREATED',
  HOSTING_ADDON_DOMAIN_DELETED: 'HOSTING_ADDON_DOMAIN_DELETED',
  // Po usunięciu konta, którego domena była poddomeną domeny innego konta: NS/DS zdjęte ze strefy rodzica.
  HOSTING_DNS_DELEGATION_REMOVED: 'HOSTING_DNS_DELEGATION_REMOVED',
  // H-16 — po przeniesieniu konta na inny węzeł: NS delegacji w strefie rodzica przepięte na serwery nazw nowego węzła.
  HOSTING_DNS_DELEGATION_MOVED: 'HOSTING_DNS_DELEGATION_MOVED',
  HOSTING_DOMAIN_POINTER_CREATED: 'HOSTING_DOMAIN_POINTER_CREATED',
  HOSTING_DOMAIN_POINTER_DELETED: 'HOSTING_DOMAIN_POINTER_DELETED',
  HOSTING_HTACCESS_RULES_SET: 'HOSTING_HTACCESS_RULES_SET',
  HOSTING_QUOTA_ALERT: 'HOSTING_QUOTA_ALERT',
  HOSTING_CATCHALL_SET: 'HOSTING_CATCHALL_SET',
  HOSTING_DKIM_ENABLED: 'HOSTING_DKIM_ENABLED',
  HOSTING_FILE_DOWNLOADED: 'HOSTING_FILE_DOWNLOADED',
  // Paczka 121 – Verris Kreator: strona opublikowana na domenie konta / publikacja wycofana (kopia przywrócona).
  HOSTING_KREATOR_PUBLISHED: 'HOSTING_KREATOR_PUBLISHED',
  HOSTING_KREATOR_UNPUBLISHED: 'HOSTING_KREATOR_UNPUBLISHED',
  // Paczka 124 – przejście strony z kreatora na WordPressa: podgląd (instalacja obok), zamiana, cofnięcie.
  HOSTING_KREATOR_WP_PODGLAD: 'HOSTING_KREATOR_WP_PODGLAD',
  HOSTING_KREATOR_WP_ZAMIANA: 'HOSTING_KREATOR_WP_ZAMIANA',
  HOSTING_KREATOR_WP_COFNIECIE: 'HOSTING_KREATOR_WP_COFNIECIE',
  HOSTING_SPAMFILTER_SET: 'HOSTING_SPAMFILTER_SET',
  HOSTING_DB_ACCESSHOST_ADDED: 'HOSTING_DB_ACCESSHOST_ADDED',
  HOSTING_DB_ACCESSHOST_DELETED: 'HOSTING_DB_ACCESSHOST_DELETED',
  // S-1 — samoobsługowe odtwarzanie z kopii off-site (rclone) w panelu klienta.
  HOSTING_OFFSITE_LIST_QUEUED: 'HOSTING_OFFSITE_LIST_QUEUED',
  HOSTING_OFFSITE_FETCH_QUEUED: 'HOSTING_OFFSITE_FETCH_QUEUED',
  // H-16 — odtworzenie konta z kopii off-site na innym węźle (operator) i przepięcie konta.
  ACCOUNT_RESTORE_TO_NODE_QUEUED: 'ACCOUNT_RESTORE_TO_NODE_QUEUED',
  ACCOUNT_MOVED_TO_NODE: 'ACCOUNT_MOVED_TO_NODE',
  // H-16 (14.10) — konto-sierota na starym węźle: zarchiwizowane i zawieszone, usunięte po dobie (albo od razu).
  ACCOUNT_ORPHAN_SUSPENDED: 'ACCOUNT_ORPHAN_SUSPENDED',
  ACCOUNT_ORPHAN_REMOVED: 'ACCOUNT_ORPHAN_REMOVED',
  // Menedżer plików — operacje dodane w lipcu 2026 (kopiuj / przenieś / rozpakuj / chmod).
  HOSTING_FILE_COPIED: 'HOSTING_FILE_COPIED',
  HOSTING_FILE_MOVED: 'HOSTING_FILE_MOVED',
  HOSTING_FILE_EXTRACTED: 'HOSTING_FILE_EXTRACTED',
  HOSTING_FILE_COMPRESSED: 'HOSTING_FILE_COMPRESSED',
  HOSTING_FILE_CHMOD_SET: 'HOSTING_FILE_CHMOD_SET',
  // Dodatkowi użytkownicy baz MySQL (SPRINT-1a).
  HOSTING_DB_USER_CREATED: 'HOSTING_DB_USER_CREATED',
  HOSTING_DB_USER_DELETED: 'HOSTING_DB_USER_DELETED',
  HOSTING_DB_USER_PASSWORD_CHANGED: 'HOSTING_DB_USER_PASSWORD_CHANGED',
  // Jednorazowy link logowania klienta do phpMyAdmin / webmaila (SPRINT-1c).
  HOSTING_SSO_URL_CREATED: 'HOSTING_SSO_URL_CREATED',
  // Wersja PHP ustawiana per domena, obok selektora per konto (FALA-2b).
  HOSTING_DOMAIN_PHP_SET: 'HOSTING_DOMAIN_PHP_SET',
  HOSTING_PHP_INI_SET: 'HOSTING_PHP_INI_SET',
  // A-06: katalog główny domeny (DocumentRoot przez Custom HTTPD DA).
  HOSTING_DOCROOT_SET: 'HOSTING_DOCROOT_SET',
  // F-06: DNSSEC strefy (CMD_API_DNS_ADMIN action=dnssec).
  HOSTING_DNSSEC_ENABLED: 'HOSTING_DNSSEC_ENABLED',
  HOSTING_DNSSEC_DISABLED: 'HOSTING_DNSSEC_DISABLED',
  HOSTING_DB_EXPORT_QUEUED: 'HOSTING_DB_EXPORT_QUEUED',
  HOSTING_DB_IMPORT_QUEUED: 'HOSTING_DB_IMPORT_QUEUED',
  HOSTING_FILE_RESTORE_QUEUED: 'HOSTING_FILE_RESTORE_QUEUED',
  HOSTING_SSH_ENABLE_QUEUED: 'HOSTING_SSH_ENABLE_QUEUED',
  HOSTING_SSH_DISABLE_QUEUED: 'HOSTING_SSH_DISABLE_QUEUED',
  HOSTING_SSH_KEYS_QUEUED: 'HOSTING_SSH_KEYS_QUEUED',
  HOSTING_WP_UPDATE_QUEUED: 'HOSTING_WP_UPDATE_QUEUED',
  HOSTING_WP_AUTO_UPDATE_SET: 'HOSTING_WP_AUTO_UPDATE_SET',
  HOSTING_WP_CACHE_QUEUED: 'HOSTING_WP_CACHE_QUEUED',
  HOSTING_WP_HARDEN_QUEUED: 'HOSTING_WP_HARDEN_QUEUED',
  HOSTING_MALWARE_SCAN_QUEUED: 'HOSTING_MALWARE_SCAN_QUEUED',
  HOSTING_MALWARE_QUARANTINE_QUEUED: 'HOSTING_MALWARE_QUARANTINE_QUEUED',
  HOSTING_MALWARE_RESTORE_QUEUED: 'HOSTING_MALWARE_RESTORE_QUEUED',
  HOSTING_MALWARE_DELETE_QUEUED: 'HOSTING_MALWARE_DELETE_QUEUED',
  HOSTING_REDIS_ENABLE_QUEUED: 'HOSTING_REDIS_ENABLE_QUEUED',
  HOSTING_REDIS_DISABLE_QUEUED: 'HOSTING_REDIS_DISABLE_QUEUED',
  HOSTING_MEMCACHED_ENABLE_QUEUED: 'HOSTING_MEMCACHED_ENABLE_QUEUED',
  HOSTING_MEMCACHED_DISABLE_QUEUED: 'HOSTING_MEMCACHED_DISABLE_QUEUED',
  HOSTING_PGSQL_CREATE_QUEUED: 'HOSTING_PGSQL_CREATE_QUEUED',
  HOSTING_PGSQL_DELETE_QUEUED: 'HOSTING_PGSQL_DELETE_QUEUED',
  HOSTING_PGSQL_PASSWORD_QUEUED: 'HOSTING_PGSQL_PASSWORD_QUEUED',
  HOSTING_IMAGES_OPTIMIZE_QUEUED: 'HOSTING_IMAGES_OPTIMIZE_QUEUED',
  HOSTING_GIT_CLONE_QUEUED: 'HOSTING_GIT_CLONE_QUEUED',
  HOSTING_GIT_PULL_QUEUED: 'HOSTING_GIT_PULL_QUEUED',
  HOSTING_GIT_WEBHOOK_CREATED: 'HOSTING_GIT_WEBHOOK_CREATED',
  HOSTING_GIT_CONFIG_UPDATED: 'HOSTING_GIT_CONFIG_UPDATED',
  HOSTING_SITE_CLONE_QUEUED: 'HOSTING_SITE_CLONE_QUEUED',
  HOSTING_HTACCESS_QUEUED: 'HOSTING_HTACCESS_QUEUED',
  // B-08/B-09 — operacja na aplikacji Node.js/Python (CloudLinux Selector).
  HOSTING_APP_SELECTOR_QUEUED: 'HOSTING_APP_SELECTOR_QUEUED',
  HOSTING_DB_MAINTENANCE_QUEUED: 'HOSTING_DB_MAINTENANCE_QUEUED',
  HOSTING_DB_PRIVILEGES_QUEUED: 'HOSTING_DB_PRIVILEGES_QUEUED',
  // F2.2 — działania obsługi z paska akcji konta, których serwisy hostingu same nie zapisują (klient widzi je w aktywności).
  HOSTING_SSL_REQUESTED: 'HOSTING_SSL_REQUESTED',
  HOSTING_BACKUP_CREATED: 'HOSTING_BACKUP_CREATED',
  HOSTING_DNS_RECORD_CREATED: 'HOSTING_DNS_RECORD_CREATED',
  HOSTING_DNS_RECORD_UPDATED: 'HOSTING_DNS_RECORD_UPDATED',
  HOSTING_DNS_RECORD_DELETED: 'HOSTING_DNS_RECORD_DELETED',
  HOSTING_PHP_VERSION_CHANGED: 'HOSTING_PHP_VERSION_CHANGED',
  // F3.1 (D3/D4) — poczta konta: blokada i zwolnienie wysyłki, usunięcie wiadomości z kolejki (klient widzi w aktywności).
  HOSTING_MAIL_SENDING_BLOCKED: 'HOSTING_MAIL_SENDING_BLOCKED',
  HOSTING_MAIL_SENDING_UNBLOCKED: 'HOSTING_MAIL_SENDING_UNBLOCKED',
  HOSTING_MAIL_QUEUE_PURGE_QUEUED: 'HOSTING_MAIL_QUEUE_PURGE_QUEUED',
  // F3.2 (D3/D5) — obsługa zdjęła blokadę adresu IP klienta na serwerze („zablokowało mi IP”).
  HOSTING_IP_UNBLOCK_QUEUED: 'HOSTING_IP_UNBLOCK_QUEUED',
  // F3.1 — obsługa zmieniła dobowy limit wysyłki poczty konta (albo przywróciła domyślny).
  HOSTING_MAIL_SEND_LIMIT_CHANGE_QUEUED: 'HOSTING_MAIL_SEND_LIMIT_CHANGE_QUEUED',
} as const;

export const MigrationActions = {
  MIGRATION_BUNDLE_QUEUED: 'MIGRATION_BUNDLE_QUEUED',
  MIGRATION_BUNDLE_PICKED_UP: 'MIGRATION_BUNDLE_PICKED_UP',
  MIGRATION_SECRETS_REVEALED: 'MIGRATION_SECRETS_REVEALED',
  MIGRATION_WORKER_JOB_QUEUED: 'MIGRATION_WORKER_JOB_QUEUED',
  MIGRATION_WORKER_JOB_STARTED: 'MIGRATION_WORKER_JOB_STARTED',
  MIGRATION_WORKER_JOB_COMPLETED: 'MIGRATION_WORKER_JOB_COMPLETED',
  MIGRATION_WORKER_JOB_FAILED: 'MIGRATION_WORKER_JOB_FAILED',
  MIGRATION_POST_CHECK_COMPLETED: 'MIGRATION_POST_CHECK_COMPLETED',
  // Migrator v2 (self-service A→Z)
  MIGRATION_DISCOVERY_RUN: 'MIGRATION_DISCOVERY_RUN',
  MIGRATION_PREFLIGHT_RUN: 'MIGRATION_PREFLIGHT_RUN',
  MIGRATION_ESCALATED: 'MIGRATION_ESCALATED',
  MIGRATION_ATTENTION_RESOLVED: 'MIGRATION_ATTENTION_RESOLVED',
  MIGRATION_WORKER_JOB_RETRIED: 'MIGRATION_WORKER_JOB_RETRIED',
  MIGRATION_DELTA_SYNC_QUEUED: 'MIGRATION_DELTA_SYNC_QUEUED',
  MIGRATION_CUTOVER_REQUESTED: 'MIGRATION_CUTOVER_REQUESTED',
  MIGRATION_CUTOVER_DNS_APPLIED: 'MIGRATION_CUTOVER_DNS_APPLIED',
  MIGRATION_SECRETS_PURGED: 'MIGRATION_SECRETS_PURGED',
  MIGRATION_CANCELED: 'MIGRATION_CANCELED',
  // PB-45 — migracja przygotowana przez obsługę, start dopiero po zgodzie klienta
  MIGRATION_CONSENT_REQUESTED: 'MIGRATION_CONSENT_REQUESTED',
  MIGRATION_CONSENT_ACCEPTED: 'MIGRATION_CONSENT_ACCEPTED',
  MIGRATION_CONSENT_REJECTED: 'MIGRATION_CONSENT_REJECTED',
  MIGRATION_CONSENT_EXPIRED: 'MIGRATION_CONSENT_EXPIRED',
  // D11 — tablica migracji obsługi: etap, terminy/priorytet/przypisanie, checklista, kontakt, raport do klienta.
  MIGRATION_STAGE_CHANGED: 'MIGRATION_STAGE_CHANGED',
  MIGRATION_HANDLING_UPDATED: 'MIGRATION_HANDLING_UPDATED',
  MIGRATION_CHECKLIST_UPDATED: 'MIGRATION_CHECKLIST_UPDATED',
  MIGRATION_CONTACT_LOGGED: 'MIGRATION_CONTACT_LOGGED',
  /** Klient widzi w aktywności: „Raport z przeniesienia — obsługa Verris (zgłoszenie #…)”. */
  MIGRATION_REPORT_SENT: 'MIGRATION_REPORT_SENT',
} as const;

export const TicketOpsActions = {
  TICKET_SLA_UPDATED: 'TICKET_SLA_UPDATED',
  TICKET_ESCALATED: 'TICKET_ESCALATED',
  TICKET_RUNBOOK_APPLIED: 'TICKET_RUNBOOK_APPLIED',
  CUSTOMER_RISK_FLAG_UPDATED: 'CUSTOMER_RISK_FLAG_UPDATED',
  // PB-43 — powiązanie zgłoszenia z usługą i diagnostyka uruchomiona z rozmowy.
  TICKET_SERVICE_LINK_CHANGED: 'TICKET_SERVICE_LINK_CHANGED',
  TICKET_DIAGNOSTICS_RUN: 'TICKET_DIAGNOSTICS_RUN',
  // F2.5 — zgłoszenie założone przez obsługę w imieniu klienta; cofnięcie eskalacji.
  TICKET_OPENED_BY_STAFF: 'TICKET_OPENED_BY_STAFF',
  TICKET_ESCALATION_UNDONE: 'TICKET_ESCALATION_UNDONE',
  // F3.7 — akcje masowe w skrzynce, scalenie zgłoszeń, makro.
  TICKETS_BULK_CHANGED: 'TICKETS_BULK_CHANGED',
  TICKET_MERGED: 'TICKET_MERGED',
} as const;

export const ControlPlaneMailActions = {
  MAILBOX_CREATED: 'MAILBOX_CREATED',
  MAILBOX_UPDATED: 'MAILBOX_UPDATED',
  MAILBOX_PASSWORD_RESET: 'MAILBOX_PASSWORD_RESET',
  MAIL_ALIAS_ADDED: 'MAIL_ALIAS_ADDED',
  MAIL_ALIAS_REMOVED: 'MAIL_ALIAS_REMOVED',
  MAIL_POSTFIX_MAPS_SYNCED: 'MAIL_POSTFIX_MAPS_SYNCED',
  SYSTEM_ADDRESS_CHANGED: 'SYSTEM_ADDRESS_CHANGED',
  MAIL_FORWARD_ADDED: 'MAIL_FORWARD_ADDED',
  MAIL_FORWARD_REMOVED: 'MAIL_FORWARD_REMOVED',
  MAIL_FORWARD_CONFIRMED: 'MAIL_FORWARD_CONFIRMED',
  MAILBOX_IMPORT: 'MAILBOX_IMPORT',
} as const;

export const ProductOpsActions = {
  FEATURE_FLAG_CREATED: 'FEATURE_FLAG_CREATED',
  FEATURE_FLAG_UPDATED: 'FEATURE_FLAG_UPDATED',
  FEATURE_FLAG_OVERRIDE_SET: 'FEATURE_FLAG_OVERRIDE_SET',
  FEATURE_FLAG_PLAN_OVERRIDE_SET: 'FEATURE_FLAG_PLAN_OVERRIDE_SET',
  PRODUCT_ANNOUNCEMENT_CREATED: 'PRODUCT_ANNOUNCEMENT_CREATED',
  PRODUCT_ANNOUNCEMENT_PUBLISHED: 'PRODUCT_ANNOUNCEMENT_PUBLISHED',
  PRODUCT_ANNOUNCEMENT_ARCHIVED: 'PRODUCT_ANNOUNCEMENT_ARCHIVED',
  INCIDENT_COMPOSER_PUBLISHED: 'INCIDENT_COMPOSER_PUBLISHED',
  DOMAIN_ASSISTANT_CHECK_RUN: 'DOMAIN_ASSISTANT_CHECK_RUN',
  BACKUP_RESTORE_PREVIEW_GENERATED: 'BACKUP_RESTORE_PREVIEW_GENERATED',
} as const;

/**
 * Pełny zbiór akcji administracyjnych użyty przez audit viewer (filtr
 * `?category=ADMIN_OPS`).
 */
export const ADMIN_OPS_ACTION_SET: ReadonlySet<string> = new Set([
  ...Object.values(AdminCustomerActions),
  ...Object.values(AdminPlanActions),
  ...Object.values(AdminInvoiceActions),
  ...Object.values(VatNabywcyActions),
  ...Object.values(AdminNodeActions),
  ...Object.values(ProvisioningActions),
  ...Object.values(MigrationActions),
  ...Object.values(TicketOpsActions),
  ...Object.values(ProductOpsActions),
  ...Object.values(ControlPlaneMailActions),
]);

export function isAdminOpsAction(action: string): boolean {
  return ADMIN_OPS_ACTION_SET.has(action);
}

// ---------------------------------------------------------------------------
// PB-47 — role operatorów
// ---------------------------------------------------------------------------

export const StaffRoleActions = {
  /** Zmiana ról operatora; details: { przed: [{id,name}], po: [{id,name}] }, userId = operator, którego dotyczy. */
  STAFF_ROLE_ASSIGNED: 'STAFF_ROLE_ASSIGNED',
  /** Sklonowano rolę (zwykle systemową) jako rolę własną; details: { zRoli, roleId, name }. */
  STAFF_ROLE_CLONED: 'STAFF_ROLE_CLONED',
} as const;

// ---------------------------------------------------------------------------
// PB-48 — wnioski o operację wymagającą wyższego uprawnienia
// ---------------------------------------------------------------------------

export const OperatorRequestActions = {
  /** Złożono wniosek; actor = wnioskujący, userId = klient; details: { wniosekId, typ, payload, uzasadnienie }. */
  OPERATOR_REQUEST_SUBMITTED: 'OPERATOR_REQUEST_SUBMITTED',
  /** Zaakceptowano i wykonano; actor = akceptujący; details: { wniosekId, typ, wnioskujacyUserId, payload, wynik }. */
  OPERATOR_REQUEST_APPROVED: 'OPERATOR_REQUEST_APPROVED',
  /** Odrzucono; actor = decydujący; details: { wniosekId, typ, wnioskujacyUserId, powod }. */
  OPERATOR_REQUEST_REJECTED: 'OPERATOR_REQUEST_REJECTED',
  /** Wnioskujący wycofał wniosek przed decyzją. */
  OPERATOR_REQUEST_CANCELLED: 'OPERATOR_REQUEST_CANCELLED',
  /** Akceptacja, ale wykonanie się nie powiodło; details: { wniosekId, typ, wnioskujacyUserId, blad }. */
  OPERATOR_REQUEST_FAILED: 'OPERATOR_REQUEST_FAILED',
} as const;

// ---------------------------------------------------------------------------
// F3.5 — cykl życia usługi zmieniany przez operatora (karta usługi, wnioski)
// ---------------------------------------------------------------------------

/**
 * Wpisy na koncie klienta (userId = klient, actor = operator albo klient): klient widzi je w „Aktywności konta”
 * jako „obsługa Verris (zgłoszenie #…)” (D3). Dziennik zespołu z powodem to osobny OPERATOR_ACCOUNT_CHANGED.
 */
export const CyklZyciaUslugiActions = {
  /** Rezygnacja na koniec okresu (klient albo obsługa); details: subscriptionId, effectiveAt, domain, zgloszenieId. */
  SUBSCRIPTION_CANCEL_SCHEDULED: 'SUBSCRIPTION_CANCEL_SCHEDULED',
  /** Cofnięcie rezygnacji przed końcem okresu; details: subscriptionId, domain, zgloszenieId. */
  SUBSCRIPTION_CANCEL_REVOKED: 'SUBSCRIPTION_CANCEL_REVOKED',
  /** Zmiana daty odnowienia (przedłużenie gratis albo skrócenie na prośbę klienta); details: przed, po, dni. */
  SUBSCRIPTION_RENEWAL_DATE_CHANGED: 'SUBSCRIPTION_RENEWAL_DATE_CHANGED',
  /** Obietnica zapłaty — wstrzymanie automatycznego zawieszenia do daty; details: do, dni. */
  SUBSCRIPTION_PAYMENT_PROMISE_SET: 'SUBSCRIPTION_PAYMENT_PROMISE_SET',
  SUBSCRIPTION_PAYMENT_PROMISE_REVOKED: 'SUBSCRIPTION_PAYMENT_PROMISE_REVOKED',
  /** Dodatek kupiony przez klienta albo dodany przez obsługę (z portfela klienta albo gratis). */
  ADDON_PURCHASED: 'ADDON_PURCHASED',
  /** M-33 — zlecenie dodatku zrealizowane przez zespół; details: name, slug, zakupId, zgloszenieId (bez notatki). */
  ADDON_FULFILLED: 'ADDON_FULFILLED',
  /** M-33 — odmowa realizacji dodatku ze zwrotem opłaty na portfel; details: name, slug, zakupId, kwota, zgloszenieId. */
  ADDON_REFUNDED: 'ADDON_REFUNDED',
  /** K3 — limity indywidualne usługi ustawione przez administratora; details: subscriptionId, przed, po (bez powodu). */
  SUBSCRIPTION_LIMITS_CUSTOMIZED: 'SUBSCRIPTION_LIMITS_CUSTOMIZED',
  /** K3 — przywrócone limity planu; details: subscriptionId, przed. */
  SUBSCRIPTION_LIMITS_RESET: 'SUBSCRIPTION_LIMITS_RESET',
  /**
   * K2 (PB-53.5) — administrator przeniósł usługę na inne konto klienta. Wpis u obu klientów (aktywność konta,
   * „obsługa Verris”); details: subscriptionId, domain, kierunek (oddana | przyjeta) — bez adresu drugiej strony.
   */
  SUBSCRIPTION_OWNER_CHANGED: 'SUBSCRIPTION_OWNER_CHANGED',
} as const;

// ---------------------------------------------------------------------------
// F3.6 — rozliczenia prowadzone przez Finanse/L4 (portfel klienta)
// ---------------------------------------------------------------------------

/**
 * Wpisy na koncie klienta (userId = klient, actor = operator): klient widzi je w „Aktywności konta” jako
 * „obsługa Verris (zgłoszenie #…)” (D3). Dziennik zespołu z powodem to osobny OPERATOR_ACCOUNT_CHANGED.
 */
export const RozliczeniaOperatoraActions = {
  /** Korekta salda portfela (+/−) przez obsługę; details: walletTxId, kwota (ze znakiem), zgloszenieId. */
  WALLET_OPERATOR_ADJUSTED: 'WALLET_OPERATOR_ADJUSTED',
  /** Wpłata przelewem zaksięgowana na portfel; details: walletTxId, kwota, referencja, zgloszenieId. */
  WALLET_MANUAL_PAYMENT_POSTED: 'WALLET_MANUAL_PAYMENT_POSTED',
} as const;

// ---------------------------------------------------------------------------
// K4 (PB-53.6) — proforma z linkiem do płatności (billing/proforma.service.ts)
// ---------------------------------------------------------------------------

/** userId = klient, actor = operator (wystawienie, anulowanie) albo brak (wpłata). Klient widzi je w „Aktywności konta”. */
export const ProformaActions = {
  /** details: proformaId, numer, kwota, subscriptionId. */
  PROFORMA_WYSTAWIONA: 'PROFORMA_WYSTAWIONA',
  /** details: proformaId, numer, walletTxId, invoiceId, kanal (PAYNOW/PRZELEW). */
  PROFORMA_OPLACONA: 'PROFORMA_OPLACONA',
  /** details: proformaId, numer, powod. */
  PROFORMA_ANULOWANA: 'PROFORMA_ANULOWANA',
  /** Wpłata do proformy, która w chwili księgowania nie była już WYSTAWIONA — K w portfelu, decyzja o zwrocie u Finansów. */
  PROFORMA_WPLATA_NIEPRZYPISANA: 'PROFORMA_WPLATA_NIEPRZYPISANA',
} as const;

// ---------------------------------------------------------------------------
// Zakup usługi przez Paynow (billing.service.ts zaplacZamowieniePaynow / zaplacUslugePaynow)
// ---------------------------------------------------------------------------

/** userId = klient, bez aktora (wpłata przychodzi powiadomieniem Paynow). */
export const ZamowieniePaynowActions = {
  /** details: subscriptionId, typ (nowa/odnowienie), walletTxId. */
  ZAMOWIENIE_PAYNOW_ZREALIZOWANE: 'ZAMOWIENIE_PAYNOW_ZREALIZOWANE',
  /** Wpłata zaksięgowana, realizacja z portfela się nie udała — K w portfelu, alarm dla adminów. details: + powod. */
  ZAMOWIENIE_PAYNOW_NIEZREALIZOWANE: 'ZAMOWIENIE_PAYNOW_NIEZREALIZOWANE',
} as const;

// ---------------------------------------------------------------------------
// Kreator marki (paczka 131) – zdarzenia na koncie klienta (bez treści briefu i plików)
// ---------------------------------------------------------------------------

/** userId = właściciel konta; actorUserId = osoba (subkonto / impersonacja). */
export const KreatorMarkiActions = {
  /** details: markaId, zrodlo. */
  KREATOR_MARKI_UTWORZONO: 'KREATOR_MARKI_UTWORZONO',
  /** details: markaId, seriaId, kierunekId, wersja – znak wydany (odcisk w rejestrze). */
  KREATOR_MARKI_WYBRANO: 'KREATOR_MARKI_WYBRANO',
  /** details: markaId, plikId, typ, bajty – oświadczenie o prawach do pliku z datą. */
  KREATOR_MARKI_WGRANO: 'KREATOR_MARKI_WGRANO',
  /** details: markaId, zgoda ('oswiadczeniePraw' | 'sprawdzilemTmview'), kiedy. */
  KREATOR_MARKI_ZGODA: 'KREATOR_MARKI_ZGODA',
  /** details: markaId, plik (nazwa) albo 'eksport.zip'. */
  KREATOR_MARKI_POBRANO: 'KREATOR_MARKI_POBRANO',
  /** details: markaId; odcisk znaku zostaje w rejestrze bez powiązań. */
  KREATOR_MARKI_USUNIETO: 'KREATOR_MARKI_USUNIETO',
  /** details: zakupId, rodzaj, metoda, kwota, walletTxId, zgodaTresciCyfrowejAt. */
  KREATOR_MARKI_ZAKUP: 'KREATOR_MARKI_ZAKUP',
} as const;

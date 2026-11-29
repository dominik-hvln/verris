import { linijkaAuthorizedKeys, renderInstalacjaPodpisu } from './podpis-skryptow.js';

/**
 * Verris node task agent — LIVE install fragments (hosting profile from admin panel).
 *
 * Architecture:
 * - verris-tasks.timer → verris-tasks.sh (poll lease co ~1 min)
 * - verris-task@.service (systemd template) → verris-task-run.sh (profile + raport)
 * - Logi: /var/log/verris-tasks.log (agent) + /var/log/verris-tasks/<task-id>.log (profil)
 * - Heartbeat co 60 s → POST /agent/tasks/:id/progress (log na żywo w panelu)
 */

/**
 * Bash: jeden wpis klucza deploy control-plane w authorized_keys roota (PB-36) — z from="<control-plane>",
 * bez przekierowań. Poprzednie wpisy (znacznik verris-control-plane, ten sam klucz bez ograniczeń,
 * klucz sprzed rotacji z /etc/verris/deploy-key.last) są usuwane, nie dopisywane obok.
 */
export function renderNodeDeploySshKeyInstallFunctions(): string {
  return `
install_verris_deploy_ssh_key() {
  local line="\${1:-}"
  if [ -z "$line" ] && [ -n "\${VERRIS_DEPLOY_KEY_LINE_B64:-}" ]; then
    line=$(printf '%s' "$VERRIS_DEPLOY_KEY_LINE_B64" | base64 -d 2>/dev/null || true)
  fi
  if [ -z "$line" ] && [ "\${VERRIS_FETCH_DEPLOY_KEY:-0}" = "1" ] && command -v verris-fetch >/dev/null 2>&1; then
    line=$(verris-fetch /agent/tasks/deploy-ssh-pubkey - 15 2>/dev/null \\
      | python3 -c 'import json,sys; print(json.load(sys.stdin).get("authorizedKeysLine") or "")' 2>/dev/null || true)
  fi
  [ -n "$line" ] || return 0
  case "$line" in from=\\"*\\"*' verris-control-plane') ;; *) echo "[verris] Odrzucono wpis klucza deploy bez from=" >&2; return 1 ;; esac
  local f="\${VERRIS_AUTHORIZED_KEYS:-/root/.ssh/authorized_keys}" last="\${VERRIS_DEPLOY_KEY_LAST:-/etc/verris/deploy-key.last}" body prev=""
  body=$(printf '%s' "$line" | awk '{ print $(NF-1) }')
  [ -r "$last" ] && prev=$(cat "$last")
  mkdir -p "$(dirname "$f")" "$(dirname "$last")"
  chmod 700 "$(dirname "$f")"
  touch "$f"
  chmod 600 "$f"
  if grep -qxF -- "$line" "$f" && [ "$(grep -cF -e ' verris-control-plane' -e "$body" \${prev:+-e "$prev"} "$f")" = "1" ]; then
    return 0
  fi
  { grep -vF -e ' verris-control-plane' -e "$body" \${prev:+-e "$prev"} "$f" || true; printf '%s\\n' "$line"; } > "$f.verris-new"
  chmod 600 "$f.verris-new"
  mv -f "$f.verris-new" "$f"
  printf '%s\\n' "$body" > "$last"
  echo "[verris] Klucz deploy control-plane w authorized_keys (tylko z adresów control-plane)"
}`;
}

export function renderNodeDeploySshKeyBootstrapCall(deployPubKeyB64: string | null): string {
  const linia = deployPubKeyB64 ? linijkaAuthorizedKeys(Buffer.from(deployPubKeyB64, 'base64').toString('utf8')) : null;
  if (!linia) {
    return `
# (Brak VERRIS_NODE_DEPLOY_SSH_PUBKEY albo VERRIS_CONTROL_PLANE_IPS na control-plane — pomiń auto-SSH)
`;
  }
  return `
# Control-plane → węzeł (wildcard TLS, ops) — klucz deploy tylko z adresów control-plane (PB-36)
VERRIS_DEPLOY_KEY_LINE_B64="${Buffer.from(linia, 'utf8').toString('base64')}"
${renderNodeDeploySshKeyInstallFunctions()}
install_verris_deploy_ssh_key
`;
}

/** Background runner — invoked as: verris-task-run.sh <instance> (instance = uuid bez myślników). */
export function renderVerrisTaskRunScript(): string {
  return `#!/usr/bin/env bash
# Verris — runner pojedynczego zadania (systemd verris-task@instance).
set -euo pipefail

INSTANCE="\${1:?instance id (uuid bez myślników)}"
CONFIG_FILE="/etc/verris.conf"
AGENT_LOG="/var/log/verris-tasks.log"
LOG_DIR="/var/log/verris-tasks"
STATE_DIR="/var/run/verris-tasks"
JOB_JSON="$STATE_DIR/\${INSTANCE}.json"
PROFILE_BIN="/usr/local/bin/verris-hosting-profile.sh"

REPORTED=0
TASK_ID=""
TASK_LOG=""
HB_PID=""

# Weryfikacja 11.10 — jedna linia na zdarzenie. Pod systemd (StandardOutput=append:/var/log/verris-tasks.log), z crona
# i po exec z verris-tasks.sh stdout to już ten plik, a „tee -a” dopisywało każdą linię drugi raz. Do pliku dopisujemy
# sami tylko wtedy, gdy stdout jest gdzie indziej (np. ręczne uruchomienie z terminala).
STDOUT_ID=$(stat -L -c '%d:%i' "/proc/$$/fd/1" 2>/dev/null || true)
LOG_DO_PLIKU=1
if [ -n "$STDOUT_ID" ] && [ "$STDOUT_ID" = "$(stat -L -c '%d:%i' "$AGENT_LOG" 2>/dev/null || true)" ]; then
  LOG_DO_PLIKU=0
fi
log() {
  echo "[verris-task-run] $*"
  if [ "$LOG_DO_PLIKU" = "1" ]; then echo "[verris-task-run] $*" >> "$AGENT_LOG" 2>/dev/null || true; fi
}

# Weryfikacja 11.10 (t1, FLEET_UPDATE) — jedna kopia runnera na instancję. Druga kopia tej samej instancji (np. fallback
# „exec verris-task-run.sh” z verris-tasks.sh, gdy „systemctl start” zwróci błąd w trakcie zadania) zgłaszała porażkę
# do API i kasowała pid/plik zlecenia oryginału, który dalej pracował. Blokada wyłączna (flock) na pliku w STATE_DIR
# PRZED jakimkolwiek raportem; kto jej nie dostał — kończy się kodem 0, bez raportu i bez sprzątania. Raportuje
# (on_exit) tylko proces, który ją trzyma. Deskryptor 8 nie przechodzi do procesów zadania (8>&-), żeby demon
# zrestartowany przez zadanie nie trzymał blokady po jego końcu. flock(1): https://man7.org/linux/man-pages/man1/flock.1.html
mkdir -p "$STATE_DIR"
exec 8>"$STATE_DIR/\${INSTANCE}.lock"
if ! flock -n 8; then
  log "Instancja $INSTANCE już działa (blokada $STATE_DIR/\${INSTANCE}.lock) — kończę bez raportu."
  exit 0
fi

[ -r "$CONFIG_FILE" ] || { log "Missing $CONFIG_FILE"; exit 1; }
# shellcheck disable=SC1090
source "$CONFIG_FILE"
: "\${VERRIS_API_URL:?missing VERRIS_API_URL}"
: "\${VERRIS_SERVER_ID:?missing VERRIS_SERVER_ID}"
: "\${VERRIS_IDENTITY_TOKEN:?missing VERRIS_IDENTITY_TOKEN}"

[ -f "$JOB_JSON" ] || { log "Missing job file $JOB_JSON"; exit 1; }

TASK_ID=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$JOB_JSON")
TASK_KIND=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("kind") or "")' "$JOB_JSON")
SKIP_BUILD=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("1" if d.get("payload",{}).get("skipBuild", True) else "0")' "$JOB_JSON")
DRY_RUN=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("1" if d.get("payload",{}).get("dryRun") else "0")' "$JOB_JSON")

mkdir -p "$LOG_DIR" "$STATE_DIR"
TASK_LOG="$LOG_DIR/\${TASK_ID}.log"

# Audyt Fali 3 — retencja na węźle: wyjście zadań (log poczty bez maski, lista blokad IP węzła, trafienia WAF,
# nagłówki kolejki) leży najwyżej 30 dni — tyle co wynik w API (RETENCJA_WYNIKOW_ZADAN_DNI). Wyjście zadania trafia
# tylko do jego pliku i do API, nie do logu agenta; log agenta (same linie statusu) rotuje logrotate.
# logrotate(8): https://man7.org/linux/man-pages/man8/logrotate.8.html (weekly, rotate, maxage, copytruncate).
# NIEZWERYFIKOWANE na węźle (czy logrotate biegnie z timera/crona systemu) — sprawdzić na t1.
find "$LOG_DIR" -maxdepth 1 -type f -name '*.log' -mtime +30 -delete 2>/dev/null || true
# Blokady instancji (puste pliki w /var/run) — po dobie żadne zadanie już ich nie trzyma (TimeoutStartSec=7200).
find "$STATE_DIR" -maxdepth 1 -type f -name '*.lock' -mmin +1440 -delete 2>/dev/null || true
if [ -d /etc/logrotate.d ]; then
  cat > /etc/logrotate.d/verris-tasks.new <<'__VERRIS_LOGROTATE__'
/var/log/verris-tasks.log {
    weekly
    rotate 4
    maxage 30
    compress
    missingok
    notifempty
    copytruncate
}
__VERRIS_LOGROTATE__
  mv -f /etc/logrotate.d/verris-tasks.new /etc/logrotate.d/verris-tasks 2>/dev/null || true
fi
echo $$ > "$STATE_DIR/\${INSTANCE}.pid"

# Audyt 13.10 (#13): token węzła nie w argv curl (widoczny w /proc) — nagłówki z deskryptora, printf to builtin.
naglowki_wezla() { printf 'X-Server-Id: %s\\nX-Server-Token: %s\\n' "$VERRIS_SERVER_ID" "$VERRIS_IDENTITY_TOKEN"; }

send_progress() {
  local tail_log="\${1:-}"
  [ -n "$TASK_ID" ] || return 0
  curl -fsS --max-time 20 -X POST -H @<(naglowki_wezla) \\
    -H "Content-Type: application/json" \\
    -d "$(python3 -c 'import json,sys; print(json.dumps({"outputLog": sys.stdin.read()}))' <<< "$tail_log")" \\
    "$VERRIS_API_URL/agent/tasks/$TASK_ID/progress" >/dev/null 2>&1 || true
}

report_fail() {
  local err="$1"
  local out="\${2:-}"
  REPORTED=1
  log "Task $TASK_ID FAILED: $err"
  curl -fsS --max-time 30 -X POST -H @<(naglowki_wezla) \\
    -H "Content-Type: application/json" \\
    -d "$(python3 -c 'import json,sys; err,log=sys.argv[1],sys.argv[2]; print(json.dumps({"error": err, "outputLog": log or None}))' "$err" "$out")" \\
    "$VERRIS_API_URL/agent/tasks/$TASK_ID/fail" >/dev/null 2>&1 || true
}

report_complete() {
  local out="$1"
  REPORTED=1
  if curl -fsS --max-time 30 -X POST -H @<(naglowki_wezla) \\
    -H "Content-Type: application/json" \\
    -d "$(python3 -c 'import json,sys; print(json.dumps({"outputLog": sys.stdin.read()}))' <<< "$out")" \\
    "$VERRIS_API_URL/agent/tasks/$TASK_ID/complete" >/dev/null 2>>"$AGENT_LOG"; then
    log "Task $TASK_ID COMPLETED"
  else
    report_fail "Profil wykonany lokalnie, ale API nie przyjęło potwierdzenia." "$out"
    exit 1
  fi
}

on_exit() {
  local rc=$?
  [ -n "$HB_PID" ] && kill "$HB_PID" 2>/dev/null || true
  rm -f "$STATE_DIR/\${INSTANCE}.pid" "$JOB_JSON"
  if [ "$REPORTED" = "0" ] && [ -n "$TASK_ID" ]; then
    local tail_out
    tail_out=$(tail -c 100000 "$TASK_LOG" 2>/dev/null || true)
    report_fail "Proces zakończył się bez raportu do API (rc=$rc). Sprawdź $TASK_LOG i journalctl -u verris-task@\${INSTANCE}" "$tail_out"
  fi
}
trap on_exit EXIT

log "Starting task $TASK_ID (kind=$TASK_KIND instance=$INSTANCE) → $TASK_LOG"

# Build the command for this task kind. HOSTING_PROFILE runs the cached profile
# binary; per-account tasks (WP_INSTALL, WAF_APPLY) fetch their script from the
# API and export the payload as <PREFIX>_* env vars.
RUN_BIN=""
declare -a RUN_ENV=()

# fetch_task_script <url-path> <dest-bin>
# PB-36 — skrypt musi mieć ważny podpis control-plane (verris-fetch), inaczej nie zostanie uruchomiony.
fetch_task_script() {
  local rc=0
  verris-fetch "\${1}" "\${2}" 60 2>>"$AGENT_LOG" || rc=$?
  if [ "$rc" -ne 0 ]; then
    [ "$rc" -eq 3 ] && report_fail "Skrypt \${1} odrzucony: nieprawidłowy podpis control-plane (PB-36)."
    [ "$rc" -eq 2 ] && report_fail "Brak klucza podpisu control-plane na węźle — uruchom ponownie instalację agenta z panelu."
    [ "$rc" -eq 3 ] || [ "$rc" -eq 2 ] || report_fail "Nie udało się pobrać skryptu \${1} z API (kod $rc)."
    exit 1
  fi
  chmod 755 "\${2}"
}

# payload_env <prefix> <mapping-python-dict>
payload_env() {
  local prefix="\${1}" mapping="\${2}" wynik
  # Noc 15.10 — wartość z nową linią dopisałaby własną „NAZWA=wartość” (np. <PREFIX>_DA_USER innego konta; późniejszy
  # export wygrywa). Jedna bariera w runnerze, niezależna od walidacji w API: takie zadanie jest odrzucane.
  wynik="$(python3 -c "
import json, sys
p = json.load(open(sys.argv[1])).get('payload', {})
m = \${mapping}
for src, dst in m.items():
    if p.get(src) is not None:
        v = str(p[src])
        if any(c in v for c in '\\n\\r\\0'):
            sys.exit(3)
        print(dst + '=' + v)
" "$JOB_JSON")" || { report_fail "Zadanie odrzucone: niedozwolony znak (nowa linia) w danych zadania."; exit 1; }
  # cała linia „NAZWA=wartość” — read z IFS='=' ucina końcowe „=” (np. dopełnienie base64)
  [ -n "$wynik" ] || return 0
  while IFS= read -r linia; do
    if [ -n "$linia" ]; then RUN_ENV+=("\${prefix}_\${linia}"); fi
  done <<< "$wynik"
}

if [ "$TASK_KIND" = "WP_INSTALL" ]; then
  RUN_BIN="/usr/local/bin/verris-wp-install.sh"
  fetch_task_script "/agent/tasks/wp-install/script" "$RUN_BIN"
  payload_env "WP" "{'daUser':'DA_USER','domain':'DOMAIN','dbName':'DB_NAME','dbUser':'DB_USER','dbPass':'DB_PASS','siteTitle':'SITE_TITLE','adminUser':'ADMIN_USER','adminPass':'ADMIN_PASS','adminEmail':'ADMIN_EMAIL','locale':'LOCALE'}"
elif [ "$TASK_KIND" = "WAF_APPLY" ]; then
  RUN_BIN="/usr/local/bin/verris-waf-apply.sh"
  fetch_task_script "/agent/tasks/waf-apply/script" "$RUN_BIN"
  payload_env "WAF" "{'daUser':'DA_USER','domain':'DOMAIN','mode':'MODE'}"
elif [ "$TASK_KIND" = "STAGING_SYNC" ]; then
  RUN_BIN="/usr/local/bin/verris-staging-sync.sh"
  fetch_task_script "/agent/tasks/staging-sync/script" "$RUN_BIN"
  payload_env "STG" "{'daUser':'DA_USER','domain':'DOMAIN','sub':'SUB','direction':'DIRECTION','dbName':'DB_NAME','dbUser':'DB_USER','dbPass':'DB_PASS'}"
elif [ "$TASK_KIND" = "PHP_APPLY" ]; then
  RUN_BIN="/usr/local/bin/verris-php-apply.sh"
  fetch_task_script "/agent/tasks/php-apply/script" "$RUN_BIN"
  payload_env "PHP" "{'daUser':'DA_USER','domain':'DOMAIN','version':'VERSION','extEnable':'EXT_ENABLE','extDisable':'EXT_DISABLE'}"
elif [ "$TASK_KIND" = "APP_INSTALL" ]; then
  RUN_BIN="/usr/local/bin/verris-app-install.sh"
  fetch_task_script "/agent/tasks/app-install/script" "$RUN_BIN"
  payload_env "APP" "{'app':'APP','daUser':'DA_USER','domain':'DOMAIN','dbName':'DB_NAME','dbUser':'DB_USER','dbPass':'DB_PASS','adminUser':'ADMIN_USER','adminPass':'ADMIN_PASS','adminEmail':'ADMIN_EMAIL'}"
elif [ "$TASK_KIND" = "OFFSITE_RESTORE" ]; then
  RUN_BIN="/usr/local/bin/verris-account-restore.sh"
  fetch_task_script "/agent/tasks/offsite-restore/script" "$RUN_BIN"
  payload_env "OFR" "{'mode':'MODE','daUser':'USER','archive':'ARCHIVE','snapshot':'SNAPSHOT','sourcePrefix':'SOURCE_PREFIX','ip':'IP','zrodloServerId':'ZRODLO_SERWER'}"
  # Audyt 13.10 (#11): dane kopii źródła (H-16) skrypt pobiera po identyfikatorze tego zadania.
  RUN_ENV+=("OFR_TASK_ID=$TASK_ID")
elif [ "$TASK_KIND" = "DB_UPGRADE" ]; then
  RUN_BIN="/usr/local/bin/verris-db-upgrade.sh"
  fetch_task_script "/agent/tasks/db-upgrade/script" "$RUN_BIN"
  payload_env "DB" "{'version':'TARGET_VERSION'}"
elif [ "$TASK_KIND" = "ONBOARD_LIVE" ]; then
  RUN_BIN="/usr/local/bin/verris-onboard-live.sh"
  fetch_task_script "/agent/tasks/onboard-live/script" "$RUN_BIN"
elif [ "$TASK_KIND" = "FLEET_UPDATE" ]; then
  RUN_BIN="/usr/local/bin/verris-node-update.sh"
  fetch_task_script "/agent/tasks/node-update/script" "$RUN_BIN"
  payload_env "UPD" "{'wyrownaj':'WYROWNAJ','tryb':'TRYB','cve':'CVE','custombuild':'CUSTOMBUILD'}"
elif [ "$TASK_KIND" = "DB_TRANSFER" ]; then
  RUN_BIN="/usr/local/bin/verris-db-transfer.sh"
  fetch_task_script "/agent/tasks/db-transfer/script" "$RUN_BIN"
  payload_env "DBT" "{'mode':'MODE','daUser':'DA_USER','db':'DB','file':'FILE','user':'USER','privs':'PRIVS'}"
elif [ "$TASK_KIND" = "FILE_RESTORE" ]; then
  RUN_BIN="/usr/local/bin/verris-file-restore.sh"
  fetch_task_script "/agent/tasks/file-restore/script" "$RUN_BIN"
  payload_env "FR" "{'mode':'MODE','daUser':'DA_USER','archive':'ARCHIVE','path':'PATH'}"
elif [ "$TASK_KIND" = "SSH_ACCESS" ]; then
  RUN_BIN="/usr/local/bin/verris-ssh-access.sh"
  fetch_task_script "/agent/tasks/ssh-access/script" "$RUN_BIN"
  payload_env "SSH" "{'mode':'MODE','daUser':'DA_USER','keysB64':'KEYS_B64'}"
elif [ "$TASK_KIND" = "WP_UPDATE" ]; then
  RUN_BIN="/usr/local/bin/verris-wp-update.sh"
  fetch_task_script "/agent/tasks/wp-update/script" "$RUN_BIN"
  payload_env "WPU" "{'mode':'MODE','daUser':'DA_USER','domain':'DOMAIN','core':'CORE','plugins':'PLUGINS','themes':'THEMES','cache':'CACHE','harden':'HARDEN'}"
elif [ "$TASK_KIND" = "DISK_USAGE" ]; then
  RUN_BIN="/usr/local/bin/verris-disk-usage.sh"
  fetch_task_script "/agent/tasks/disk-usage/script" "$RUN_BIN"
  payload_env "DU" "{'daUser':'DA_USER'}"
elif [ "$TASK_KIND" = "MALWARE_SCAN" ]; then
  RUN_BIN="/usr/local/bin/verris-malware-scan.sh"
  fetch_task_script "/agent/tasks/malware-scan/script" "$RUN_BIN"
  payload_env "MS" "{'mode':'MODE','daUser':'DA_USER','pathsB64':'PATHS_B64'}"
elif [ "$TASK_KIND" = "REDIS_ACCESS" ]; then
  RUN_BIN="/usr/local/bin/verris-redis.sh"
  fetch_task_script "/agent/tasks/redis/script" "$RUN_BIN"
  payload_env "RD" "{'mode':'MODE','daUser':'DA_USER','memoryMb':'MEMORY_MB'}"
elif [ "$TASK_KIND" = "MAIL_LOG" ]; then
  RUN_BIN="/usr/local/bin/verris-mail-log.sh"
  fetch_task_script "/agent/tasks/mail-log/script" "$RUN_BIN"
  payload_env "ML" "{'mode':'MODE','domains':'DOMAINS','address':'ADDRESS'}"
elif [ "$TASK_KIND" = "MAIL_QUEUE" ]; then
  RUN_BIN="/usr/local/bin/verris-mail-queue.sh"
  fetch_task_script "/agent/tasks/mail-queue/script" "$RUN_BIN"
  payload_env "MQ" "{'mode':'MODE','daUser':'USER','domains':'DOMAINS','ids':'IDS','szukaj':'SZUKAJ','limit':'LIMIT'}"
elif [ "$TASK_KIND" = "IP_BLOCKS" ]; then
  RUN_BIN="/usr/local/bin/verris-ip-blocks.sh"
  fetch_task_script "/agent/tasks/ip-blocks/script" "$RUN_BIN"
  payload_env "IPB" "{'mode':'MODE','ip':'IP'}"
elif [ "$TASK_KIND" = "WAF_HITS" ]; then
  RUN_BIN="/usr/local/bin/verris-waf-hits.sh"
  fetch_task_script "/agent/tasks/waf-hits/script" "$RUN_BIN"
  payload_env "WH" "{'domains':'DOMAINS'}"
elif [ "$TASK_KIND" = "NODE_SERVICES" ]; then
  RUN_BIN="/usr/local/bin/verris-services.sh"
  fetch_task_script "/agent/tasks/uslugi-wezla/script" "$RUN_BIN"
  payload_env "SVC" "{'mode':'MODE','name':'NAME','onlyDown':'ONLY_DOWN','lines':'LINES','filter':'FILTER','mask':'MASK','domain':'DOMAIN','user':'USER','since':'SINCE','until':'UNTIL'}"
elif [ "$TASK_KIND" = "GIT_DEPLOY" ]; then
  RUN_BIN="/usr/local/bin/verris-git-deploy.sh"
  fetch_task_script "/agent/tasks/git-deploy/script" "$RUN_BIN"
  payload_env "GD" "{'mode':'MODE','daUser':'DA_USER','domain':'DOMAIN','dir':'DIR','url':'URL','branch':'BRANCH','build':'BUILD','envSecret':'ENV_B64','envMode':'ENV_MODE'}"
elif [ "$TASK_KIND" = "SITE_CLONE" ]; then
  RUN_BIN="/usr/local/bin/verris-site-clone.sh"
  fetch_task_script "/agent/tasks/site-clone/script" "$RUN_BIN"
  payload_env "SC" "{'daUser':'DA_USER','source':'SOURCE','target':'TARGET','dbName':'DB_NAME','dbUser':'DB_USER','dbPass':'DB_PASS'}"
elif [ "$TASK_KIND" = "HTACCESS" ]; then
  RUN_BIN="/usr/local/bin/verris-htaccess.sh"
  fetch_task_script "/agent/tasks/htaccess/script" "$RUN_BIN"
  payload_env "HT" "{'mode':'MODE','daUser':'DA_USER','domain':'DOMAIN','indexes':'INDEXES','hsts':'HSTS','e403':'E403','e404':'E404','e500':'E500','dir':'DIR','php':'PHP'}"
elif [ "$TASK_KIND" = "PHP_INFO" ]; then
  RUN_BIN="/usr/local/bin/verris-php-info.sh"
  fetch_task_script "/agent/tasks/php-info/script" "$RUN_BIN"
  payload_env "PI" "{'daUser':'DA_USER','domain':'DOMAIN'}"
elif [ "$TASK_KIND" = "APP_SELECTOR" ]; then
  RUN_BIN="/usr/local/bin/verris-app-selector.sh"
  fetch_task_script "/agent/tasks/app-selector/script" "$RUN_BIN"
  payload_env "AS" "{'mode':'MODE','interpreter':'INTERPRETER','daUser':'DA_USER','root':'ROOT','domain':'DOMAIN','uri':'URI','version':'VERSION','startup':'STARTUP','entry':'ENTRY','envB64':'ENV_B64'}"
elif [ "$TASK_KIND" = "SLOW_SQL" ]; then
  RUN_BIN="/usr/local/bin/verris-slow-sql.sh"
  fetch_task_script "/agent/tasks/slow-sql/script" "$RUN_BIN"
  payload_env "SQ" "{'daUser':'DA_USER'}"
elif [ "$TASK_KIND" = "MEMCACHED_ACCESS" ]; then
  RUN_BIN="/usr/local/bin/verris-memcached.sh"
  fetch_task_script "/agent/tasks/memcached/script" "$RUN_BIN"
  payload_env "MC" "{'mode':'MODE','daUser':'DA_USER','memoryMb':'MEMORY_MB'}"
elif [ "$TASK_KIND" = "IMAGE_OPTIMIZE" ]; then
  RUN_BIN="/usr/local/bin/verris-image-optimize.sh"
  fetch_task_script "/agent/tasks/image-optimize/script" "$RUN_BIN"
  payload_env "IO" "{'daUser':'DA_USER','domain':'DOMAIN','dir':'DIR','metadane':'METADANE'}"
elif [ "$TASK_KIND" = "PGSQL" ]; then
  RUN_BIN="/usr/local/bin/verris-pgsql.sh"
  fetch_task_script "/agent/tasks/pgsql/script" "$RUN_BIN"
  payload_env "PG" "{'mode':'MODE','daUser':'DA_USER','db':'DB','pass':'PASS','max':'MAX'}"
elif [ "$TASK_KIND" = "SITE_STATS" ]; then
  RUN_BIN="/usr/local/bin/verris-site-stats.sh"
  fetch_task_script "/agent/tasks/site-stats/script" "$RUN_BIN"
  payload_env "SS" "{'daUser':'DA_USER','domain':'DOMAIN'}"
elif [ "$TASK_KIND" = "FILE_SEARCH" ]; then
  RUN_BIN="/usr/local/bin/verris-file-search.sh"
  fetch_task_script "/agent/tasks/file-search/script" "$RUN_BIN"
  payload_env "FS" "{'daUser':'DA_USER','domain':'DOMAIN','name':'NAME','text':'TEXT'}"
elif [ "$TASK_KIND" = "KREATOR_WP" ]; then
  # Paczka 124 — strona z Verris Kreatora na WordPressa (podgląd, zamiana, cofnięcie).
  RUN_BIN="/usr/local/bin/verris-kreator-wp.sh"
  fetch_task_script "/agent/tasks/kreator-wp/script" "$RUN_BIN"
  payload_env "KWP" "{'tryb':'TRYB','daUser':'DA_USER','domain':'DOMAIN','dir':'DIR','klucz':'KLUCZ','paczka':'PACZKA','dbName':'DB_NAME','dbUser':'DB_USER','dbPass':'DB_PASS','adminUser':'ADMIN_USER','adminPass':'ADMIN_PASS','adminEmail':'ADMIN_EMAIL','locale':'LOCALE','pliki':'PLIKI','kopia':'KOPIA','kopiaWp':'KOPIA_WP'}"
elif [ "$TASK_KIND" = "HOSTING_PROFILE" ]; then
  flags="-y"
  [ "$SKIP_BUILD" = "1" ] && flags="$flags --skip-build"
  [ "$DRY_RUN" = "1" ] && flags="$flags --dry-run"
  RUN_BIN="$PROFILE_BIN"
  [ -x "$RUN_BIN" ] || { report_fail "Brak $RUN_BIN"; exit 1; }
else
  # Nieznany rodzaj NIE może spaść do profilu hostingu (przekonfigurowanie całego węzła) —
  # agent starszy niż API po prostu odmawia i mówi, co zaktualizować.
  report_fail "Nieznany rodzaj zadania: $TASK_KIND — agent węzła jest starszy niż API (zaktualizuj verris-task-run.sh)."
  exit 1
fi

{
  echo "=== Verris task $TASK_ID (kind=$TASK_KIND) ==="
  echo "Start: $(date -u +%FT%TZ)"
  echo "Command: $RUN_BIN \${flags:-}"
  echo "---"
} >> "$TASK_LOG"

send_progress "$(cat "$TASK_LOG" 2>/dev/null || true)"

(
  while true; do
    sleep 60
    send_progress "$(tail -c 100000 "$TASK_LOG" 2>/dev/null || true)"
  done
) 8>&- &
HB_PID=$!

set +e
# Audyt Fali 3 — bez tee: stdout runnera idzie do /var/log/verris-tasks.log (systemd StandardOutput=append), więc
# tee kopiowało tam całe wyjście każdego zadania (log poczty bez maski, listy IP) bez terminu.
if [ "\${#RUN_ENV[@]}" -gt 0 ]; then
  # Noc 15.10 — dane zadania (hasła WP, bazy) przez export w podpowłoce, nie jako argumenty „env NAZWA=wartość”
  # (widoczne w /proc/<pid>/cmdline i ps dla innych użytkowników węzła).
  ( for kv in "\${RUN_ENV[@]}"; do export "$kv"; done; exec bash "$RUN_BIN" ) >> "$TASK_LOG" 2>&1 8>&-
else
  bash "$RUN_BIN" \${flags:-} >> "$TASK_LOG" 2>&1 8>&-
fi
rc=$?
set -e

kill "$HB_PID" 2>/dev/null || true
wait "$HB_PID" 2>/dev/null || true
HB_PID=""

out=$(tail -c 100000 "$TASK_LOG" 2>/dev/null || true)
echo "---" >> "$TASK_LOG"
echo "End: $(date -u +%FT%TZ) rc=$rc" >> "$TASK_LOG"

if [ "$rc" -eq 0 ]; then
  report_complete "$out"
else
  err=$(printf '%s' "$out" | tail -n 8 | tr '\\n' ' ' | head -c 500)
  report_fail "$err" "$out"
  exit "$rc"
fi
`;
}

/** Polls control-plane and starts verris-task@instance.service. */
export function renderVerrisTasksScript(): string {
  return `#!/usr/bin/env bash
# Verris node task worker — poll lease, dispatch systemd unit.
set -euo pipefail

CONFIG_FILE="/etc/verris.conf"
LOCK="/var/run/verris-tasks.lock"
LOG="/var/log/verris-tasks.log"
PROFILE_BIN="/usr/local/bin/verris-hosting-profile.sh"
STATE_DIR="/var/run/verris-tasks"

[ -r "$CONFIG_FILE" ] || { echo "[verris-tasks] Missing $CONFIG_FILE" >&2; exit 1; }
# shellcheck disable=SC1090
source "$CONFIG_FILE"
: "\${VERRIS_API_URL:?missing VERRIS_API_URL}"
: "\${VERRIS_SERVER_ID:?missing VERRIS_SERVER_ID}"
: "\${VERRIS_IDENTITY_TOKEN:?missing VERRIS_IDENTITY_TOKEN}"

${renderNodeDeploySshKeyInstallFunctions()}
VERRIS_FETCH_DEPLOY_KEY=1
install_verris_deploy_ssh_key || true

exec 9>"$LOCK"
flock -n 9 || exit 0
# Analiza 12.10 — deskryptor 9 (blokada agenta) nie może przejść do procesów zadania: demon uruchomiony przez zadanie
# trzymałby blokadę po jego końcu, a każde kolejne uruchomienie agenta kończyłoby się linię wyżej — węzeł przestaje
# pobierać zadania. Ścieżka awaryjna uruchamia więc runner z „9>&-”; jednostkę zadania startuje systemd (PID 1), bez
# deskryptorów agenta. flock(1): https://man7.org/linux/man-pages/man1/flock.1.html
# n>&- zamyka deskryptor n: https://www.gnu.org/software/bash/manual/html_node/Redirections.html

# Audyt 13.10 (#13): token węzła nie w argv curl (widoczny w /proc) — nagłówki z deskryptora, printf to builtin.
naglowki_wezla() { printf 'X-Server-Id: %s\\nX-Server-Token: %s\\n' "$VERRIS_SERVER_ID" "$VERRIS_IDENTITY_TOKEN"; }

# PB-30 — manifest stosu floty: ten sam plik na każdym węźle, odświeżany co minutę.
if verris-fetch /agent/tasks/stack-env /etc/verris-stack.env.tmp 15 2>>"$LOG" \\
  && grep -q '^VERRIS_STACK_VERSION=' /etc/verris-stack.env.tmp; then
  chmod 0644 /etc/verris-stack.env.tmp && mv -f /etc/verris-stack.env.tmp /etc/verris-stack.env
else
  rm -f /etc/verris-stack.env.tmp
fi

# Paczka 140 — strażnik węzła odświeżany przez agenta, nie tylko przy instalacji agenta z panelu. Po przejściu t1
# na Apache (paczka 137) strażnik z instalacji nadal sprawdzał LiteSpeed i zgłaszał awarię działającego węzła.
# Co najwyżej raz na 10 min; podpis sprawdza verris-fetch; podmiana tylko gdy treść inna i składnia poprawna.
STRAZNIK_BIN=/usr/local/bin/verris-straznik.sh
STRAZNIK_ZNACZNIK=/var/run/verris-straznik.odswiezony
if [ -x "$STRAZNIK_BIN" ] && [ -z "$(find "$STRAZNIK_ZNACZNIK" -mmin -10 2>/dev/null)" ]; then
  touch "$STRAZNIK_ZNACZNIK" 2>/dev/null || true
  if verris-fetch /agent/tasks/straznik/script "$STRAZNIK_BIN.tmp" 30 2>>"$LOG" \\
    && [ -s "$STRAZNIK_BIN.tmp" ] && [ "$(head -c 2 "$STRAZNIK_BIN.tmp")" = '#!' ] \\
    && bash -n "$STRAZNIK_BIN.tmp" 2>>"$LOG"; then
    if cmp -s "$STRAZNIK_BIN.tmp" "$STRAZNIK_BIN"; then
      rm -f "$STRAZNIK_BIN.tmp"
    elif chmod 755 "$STRAZNIK_BIN.tmp" && mv -f "$STRAZNIK_BIN.tmp" "$STRAZNIK_BIN"; then
      echo "$(date -Is) [verris] strażnik węzła odświeżony z control-plane" >>"$LOG"
    else
      rm -f "$STRAZNIK_BIN.tmp"
    fi
  else
    rm -f "$STRAZNIK_BIN.tmp"
  fi
fi

task_instance() { printf '%s' "$1" | tr -d '-'; }

task_is_running() {
  local tid="$1"
  local inst
  inst=$(task_instance "$tid")
  if [ -f "$STATE_DIR/\${inst}.pid" ]; then
    local pid
    pid=$(cat "$STATE_DIR/\${inst}.pid" 2>/dev/null || true)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  if command -v systemctl >/dev/null 2>&1; then
    local state
    state=$(systemctl show -p ActiveState --value "verris-task@\${inst}.service" 2>/dev/null || true)
    case "$state" in active|activating) return 0 ;; esac
  fi
  return 1
}

# PB-36 — zlecenie też musi mieć podpis control-plane (verris-fetch), inaczej nic nie ruszy.
LEASE_JSON=$(verris-fetch /agent/tasks/lease - 15 2>>"$LOG" || true)
if [ -z "$LEASE_JSON" ] || [ "$LEASE_JSON" = "null" ]; then
  exit 0
fi

TASK_ID=$(printf '%s' "$LEASE_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("id") or "")' 2>/dev/null || true)
KIND=$(printf '%s' "$LEASE_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("kind") or "")' 2>/dev/null || true)
if [ -z "$TASK_ID" ]; then
  exit 0
fi

if task_is_running "$TASK_ID"; then
  echo "[verris-tasks] Task $TASK_ID already running at $(date -u +%FT%TZ)" >> "$LOG"
  exit 0
fi

INSTANCE=$(task_instance "$TASK_ID")
echo "[verris-tasks] Dispatching $KIND task $TASK_ID (instance=$INSTANCE) at $(date -u +%FT%TZ)" >> "$LOG"

report_task_fail() {
  local err="$1"
  local detail="\${2:-}"
  echo "[verris-tasks] Task $TASK_ID failed: $err" >> "$LOG"
  curl -fsS --max-time 30 -X POST -H @<(naglowki_wezla) \\
    -H "Content-Type: application/json" \\
    -d "$(python3 -c 'import json,sys; err,log=sys.argv[1],sys.argv[2]; print(json.dumps({"error": err, "outputLog": log or None}))' "$err" "$detail")" \\
    "$VERRIS_API_URL/agent/tasks/$TASK_ID/fail" >/dev/null 2>&1 || true
}

# Analiza 12.10 — „systemctl start --no-block”: systemctl tylko weryfikuje i kolejkuje start jednostki, nie czeka na koniec
# zadania (Type=oneshot — agent czekał do swojego TimeoutStartSec=120, a zadanie zakończone błędem dawało fałszywą
# ścieżkę awaryjną). Wynik raportuje sam runner (complete/fail, on_exit); jedno uruchomienie zlecenia zapewnia lease
# w API (QUEUED→RUNNING raz) i blokada instancji w runnerze. Błąd weryfikacji/kolejkowania nadal daje kod ≠ 0.
# systemctl(1): https://www.freedesktop.org/software/systemd/man/latest/systemctl.html#--no-block
dispatch_hosting_profile() {
  if ! verris-fetch /agent/tasks/hosting-profile/script "$PROFILE_BIN" 60 2>>"$LOG"; then
    report_task_fail "Nie udało się pobrać skryptu profilu z API albo podpis control-plane jest nieprawidłowy."
    exit 1
  fi
  chmod 755 "$PROFILE_BIN"

  # Audyt 13.10 (do potwierdzenia #14): zlecenie niesie hasła klienta (baza, admin WP) — tylko dla roota.
  mkdir -p -m 700 "$STATE_DIR" && chmod 700 "$STATE_DIR"
  ( umask 077; printf '%s' "$LEASE_JSON" > "$STATE_DIR/\${INSTANCE}.json" )

  if command -v systemctl >/dev/null 2>&1 && systemctl cat verris-task@.service >/dev/null 2>&1; then
    if systemctl start --no-block "verris-task@\${INSTANCE}.service" 2>>"$LOG"; then
      echo "[verris-tasks] Started verris-task@\${INSTANCE}.service (log: /var/log/verris-tasks/\${TASK_ID}.log)" >> "$LOG"
      exit 0
    fi
    echo "[verris-tasks] systemctl start verris-task@\${INSTANCE} failed — fallback sync" >> "$LOG"
  fi

  if [ -x /usr/local/bin/verris-task-run.sh ]; then
    exec /usr/local/bin/verris-task-run.sh "$INSTANCE" 9>&-
  fi
  report_task_fail "Brak verris-task@.service i /usr/local/bin/verris-task-run.sh — uruchom install agenta."
  exit 1
}

# A4 — WP_INSTALL i inne zadania per-konto: run-script sam pobiera właściwy
# skrypt (po kind), więc dispatch jest generyczny (zapis job JSON + start unit).
dispatch_generic() {
  # Audyt 13.10 (do potwierdzenia #14): zlecenie niesie hasła klienta (baza, admin WP) — tylko dla roota.
  mkdir -p -m 700 "$STATE_DIR" && chmod 700 "$STATE_DIR"
  ( umask 077; printf '%s' "$LEASE_JSON" > "$STATE_DIR/\${INSTANCE}.json" )
  if command -v systemctl >/dev/null 2>&1 && systemctl cat verris-task@.service >/dev/null 2>&1; then
    if systemctl start --no-block "verris-task@\${INSTANCE}.service" 2>>"$LOG"; then
      echo "[verris-tasks] Started verris-task@\${INSTANCE}.service ($KIND, log: /var/log/verris-tasks/\${TASK_ID}.log)" >> "$LOG"
      exit 0
    fi
    # Weryfikacja 11.10 — fallback bywał cichy; runner sam nie ruszy, jeśli ta instancja już działa (blokada).
    echo "[verris-tasks] systemctl start verris-task@\${INSTANCE} failed — fallback sync" >> "$LOG"
  fi
  if [ -x /usr/local/bin/verris-task-run.sh ]; then
    exec /usr/local/bin/verris-task-run.sh "$INSTANCE" 9>&-
  fi
  report_task_fail "Brak verris-task@.service i /usr/local/bin/verris-task-run.sh — uruchom install agenta."
  exit 1
}

case "$KIND" in
  HOSTING_PROFILE) dispatch_hosting_profile ;;
  WP_INSTALL|WAF_APPLY|STAGING_SYNC|PHP_APPLY|APP_INSTALL|OFFSITE_RESTORE|DB_UPGRADE|FLEET_UPDATE|DB_TRANSFER|FILE_RESTORE|SSH_ACCESS|WP_UPDATE|DISK_USAGE|MALWARE_SCAN|REDIS_ACCESS|MAIL_LOG|GIT_DEPLOY|SITE_CLONE|HTACCESS|PHP_INFO|FILE_SEARCH|APP_SELECTOR|SLOW_SQL|MEMCACHED_ACCESS|SITE_STATS|PGSQL|IMAGE_OPTIMIZE|ONBOARD_LIVE|MAIL_QUEUE|IP_BLOCKS|WAF_HITS|NODE_SERVICES|KREATOR_WP) dispatch_generic ;;
  *)
    report_task_fail "Unknown task kind: $KIND"
    exit 1
    ;;
esac
`;
}

export function renderProbesTasksHook(): string {
  return `
# Backup poll (główny: verris-tasks.timer)
if [ -x /usr/local/bin/verris-tasks.sh ]; then
  /usr/local/bin/verris-tasks.sh || true
fi`;
}

function renderInstallTaskRunScriptFile(): string {
  const runScript = renderVerrisTaskRunScript();
  return `${renderInstalacjaPodpisu()}
TASK_RUN_PATH="/usr/local/bin/verris-task-run.sh"
# Zapis atomowy (nowy plik + mv): instalacja z zadania aktualizacji floty biegnie, gdy verris-task-run.sh
# jest wykonywany — „cat >” na tym samym pliku podmieniłby treść czytaną przez działający bash.
cat > "$TASK_RUN_PATH.new" <<'__VERRIS_TASK_RUN_SCRIPT__'
${runScript}__VERRIS_TASK_RUN_SCRIPT__
chmod 755 "$TASK_RUN_PATH.new" && mv -f "$TASK_RUN_PATH.new" "$TASK_RUN_PATH"
echo "[verris] Installed $TASK_RUN_PATH"`;
}

function renderInstallTasksScriptFile(): string {
  const tasksScript = renderVerrisTasksScript();
  return `${renderInstallTaskRunScriptFile()}
TASKS_PATH="/usr/local/bin/verris-tasks.sh"
cat > "$TASKS_PATH.new" <<'__VERRIS_TASKS_SCRIPT__'
${tasksScript}__VERRIS_TASKS_SCRIPT__
chmod 755 "$TASKS_PATH.new" && mv -f "$TASKS_PATH.new" "$TASKS_PATH"
echo "[verris] Installed $TASKS_PATH"`;
}

function renderTaskSystemdTemplateInstall(): string {
  return `
mkdir -p /var/log/verris-tasks /var/run/verris-tasks
chmod 755 /var/log/verris-tasks
chmod 700 /var/run/verris-tasks

if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
  cat > /etc/systemd/system/verris-task@.service <<'UNIT'
[Unit]
Description=Verris node task %i
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/bash /usr/local/bin/verris-task-run.sh %i
TimeoutStartSec=7200
StandardOutput=append:/var/log/verris-tasks.log
StandardError=append:/var/log/verris-tasks.log

[Install]
WantedBy=multi-user.target
UNIT

  cat > /etc/systemd/system/verris-tasks.service <<'UNIT'
[Unit]
Description=Verris node task poller
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/bash /usr/local/bin/verris-tasks.sh
TimeoutStartSec=120
StandardOutput=append:/var/log/verris-tasks.log
StandardError=append:/var/log/verris-tasks.log
UNIT

  cat > /etc/systemd/system/verris-tasks.timer <<'TIMER'
[Unit]
Description=Poll Verris node tasks every minute

[Timer]
OnBootSec=90s
OnUnitActiveSec=1min
AccuracySec=1s
Persistent=true
Unit=verris-tasks.service

[Install]
WantedBy=timers.target
TIMER

  systemctl daemon-reload
  systemctl enable verris-tasks.timer
  systemctl restart verris-tasks.timer
  echo "[verris] Installed verris-task@.service + verris-tasks.timer"
else
  # Analiza 12.10 — bez „flock -n /var/run/verris-tasks.lock” przed skryptem: verris-tasks.sh blokuje się sam (exec 9>LOCK),
  # a flock(1) z crona zajmował ten sam plik na innym opisie pliku — skrypt nigdy nie dostawał blokady i nic nie pobierał.
  cat > /etc/cron.d/verris-tasks <<'CRON'
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root /usr/local/bin/verris-tasks.sh >> /var/log/verris-tasks.log 2>&1
CRON
  echo "[verris] Installed /etc/cron.d/verris-tasks (brak systemd)"
fi`;
}

/** Installs the on-node LVE agent (verris-lve.sh) + 1-min systemd timer (cron fallback). */
function renderInstallLveAgentFragment(): string {
  return `
# --- Verris LVE agent (limity CloudLinux + telemetria) ---
# shellcheck disable=SC1090
source /etc/verris.conf
LVE_BIN="/usr/local/bin/verris-lve.sh"
# Audyt 13.10 (PB-36, do potwierdzenia #6): usługa roota tylko z podpisem control-plane (verris-fetch), nie gołym curl.
if verris-fetch /agent/tasks/lve/script "$LVE_BIN.tmp" 30 && [ -s "$LVE_BIN.tmp" ]; then
  mv -f "$LVE_BIN.tmp" "$LVE_BIN"; chmod 755 "$LVE_BIN"
  echo "[verris] Installed $LVE_BIN"
else
  rm -f "$LVE_BIN.tmp"
  echo "[verris] WARN: nie pobrano verris-lve.sh z API (podpis/token/URL) — zostaje poprzednia wersja" >&2
fi

if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
  cat > /etc/systemd/system/verris-lve.service <<'UNIT'
[Unit]
Description=Verris LVE agent (reconcile limits + telemetry)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/bash /usr/local/bin/verris-lve.sh
TimeoutStartSec=120
StandardOutput=append:/var/log/verris-lve.log
StandardError=append:/var/log/verris-lve.log
UNIT

  cat > /etc/systemd/system/verris-lve.timer <<'TIMER'
[Unit]
Description=Run Verris LVE agent every minute

[Timer]
OnBootSec=120s
OnUnitActiveSec=1min
AccuracySec=5s
Persistent=true
Unit=verris-lve.service

[Install]
WantedBy=timers.target
TIMER

  systemctl daemon-reload
  systemctl enable verris-lve.timer
  systemctl restart verris-lve.timer
  echo "[verris] Installed verris-lve.timer (1 min)"
else
  cat > /etc/cron.d/verris-lve <<'CRON'
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root flock -n /var/run/verris-lve.lock /usr/local/bin/verris-lve.sh >> /var/log/verris-lve.log 2>&1
CRON
  echo "[verris] Installed /etc/cron.d/verris-lve (brak systemd)"
fi`;
}

/**
 * 13.10 — strażnik węzła (verris-straznik.sh): wykrywa awarię (LVE kont, seria 503, usługa, dysk), zapisuje diagnozę,
 * naprawia i raportuje do panelu. Timer co minutę (cron jako zapas, jak agent LVE).
 */
function renderInstallStraznikFragment(): string {
  return `
# --- Verris strażnik węzła (diagnoza + naprawa + raport) ---
# shellcheck disable=SC1090
source /etc/verris.conf
STRAZNIK_BIN="/usr/local/bin/verris-straznik.sh"
if verris-fetch /agent/tasks/straznik/script "$STRAZNIK_BIN.tmp" 30 && [ -s "$STRAZNIK_BIN.tmp" ]; then
  mv -f "$STRAZNIK_BIN.tmp" "$STRAZNIK_BIN"; chmod 755 "$STRAZNIK_BIN"
  echo "[verris] Installed $STRAZNIK_BIN"
else
  rm -f "$STRAZNIK_BIN.tmp"
  echo "[verris] WARN: nie pobrano verris-straznik.sh z API (podpis/token/URL) — zostaje poprzednia wersja" >&2
fi

if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
  cat > /etc/systemd/system/verris-straznik.service <<'UNIT'
[Unit]
Description=Verris strażnik węzła (wykrycie, diagnoza, naprawa)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/bash /usr/local/bin/verris-straznik.sh
TimeoutStartSec=900
StandardOutput=append:/var/log/verris-straznik.log
StandardError=append:/var/log/verris-straznik.log
UNIT

  cat > /etc/systemd/system/verris-straznik.timer <<'TIMER'
[Unit]
Description=Strażnik węzła Verris co minutę

[Timer]
OnBootSec=90s
OnUnitActiveSec=1min
AccuracySec=5s
Persistent=true
Unit=verris-straznik.service

[Install]
WantedBy=timers.target
TIMER

  systemctl daemon-reload
  systemctl enable verris-straznik.timer
  systemctl restart verris-straznik.timer
  echo "[verris] Installed verris-straznik.timer (1 min)"
else
  cat > /etc/cron.d/verris-straznik <<'CRON'
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root /usr/local/bin/verris-straznik.sh >> /var/log/verris-straznik.log 2>&1
CRON
  echo "[verris] Installed /etc/cron.d/verris-straznik (brak systemd)"
fi`;
}

function renderInstallVerifyFragment(): string {
  return `
echo ""
echo "=== Weryfikacja agenta zadań Verris ==="
FAIL=0
for f in /usr/local/bin/verris-tasks.sh /usr/local/bin/verris-task-run.sh /usr/local/bin/verris-hosting-profile.sh; do
  if [ -x "$f" ] || [ -f "$f" ]; then
    echo "[OK] $f"
    if head -1 "$f" | grep -q '^#!/'; then
      echo "[OK]   shebang: $(head -1 "$f")"
    else
      echo "[FAIL] brak shebang w $f (systemd: Exec format error)"
      FAIL=1
    fi
    if bash -n "$f" 2>/dev/null; then
      echo "[OK]   bash -n"
    else
      echo "[FAIL] bash -n $f"
      FAIL=1
    fi
  else
    echo "[FAIL] brak $f"
    FAIL=1
  fi
done
if /usr/bin/bash /usr/local/bin/verris-tasks.sh 2>/dev/null; then
  echo "[OK] verris-tasks.sh wykonany (poll lease)"
else
  echo "[FAIL] verris-tasks.sh nie wykonuje się — sprawdź /etc/verris.conf"
  FAIL=1
fi
if systemctl is-active --quiet verris-tasks.timer 2>/dev/null; then
  echo "[OK] verris-tasks.timer active"
  systemctl list-timers verris-tasks.timer --no-pager 2>/dev/null | sed -n '1,3p' || true
else
  echo "[WARN] verris-tasks.timer nieaktywny — uruchom: systemctl enable --now verris-tasks.timer"
  FAIL=1
fi
if systemctl cat verris-task@.service >/dev/null 2>&1; then
  echo "[OK] verris-task@.service template"
else
  echo "[FAIL] brak verris-task@.service"
  FAIL=1
fi
# shellcheck disable=SC1090
source /etc/verris.conf
if curl -fsS --max-time 10 -H @<(printf 'X-Server-Id: %s\\nX-Server-Token: %s\\n' "$VERRIS_SERVER_ID" "$VERRIS_IDENTITY_TOKEN") \\
  "$VERRIS_API_URL/agent/tasks/lease" >/dev/null 2>&1; then
  echo "[OK] API lease endpoint"
else
  echo "[WARN] lease endpoint — możliwy brak zadań QUEUED (normalne) lub problem z tokenem"
fi
if verris-fetch /agent/tasks/hosting-profile/script /tmp/verris-profile-check 10 && rm -f /tmp/verris-profile-check; then
  echo "[OK] API hosting-profile script (podpis control-plane poprawny)"
else
  echo "[FAIL] hosting-profile script — brak odpowiedzi albo nieprawidłowy podpis"
  FAIL=1
fi
if [ -x /usr/local/bin/verris-lve.sh ]; then
  echo "[OK] /usr/local/bin/verris-lve.sh"
  if command -v lvectl >/dev/null 2>&1; then
    if /usr/bin/bash /usr/local/bin/verris-lve.sh 2>/dev/null; then
      echo "[OK] verris-lve.sh wykonany (reconcile + telemetria)"
    else
      echo "[WARN] verris-lve.sh zwrócił błąd — sprawdź /var/log/verris-lve.log"
    fi
    if systemctl is-active --quiet verris-lve.timer 2>/dev/null; then
      echo "[OK] verris-lve.timer active"
    else
      echo "[WARN] verris-lve.timer nieaktywny — systemctl enable --now verris-lve.timer"
    fi
  else
    echo "[INFO] lvectl brak — węzeł bez CloudLinux, agent LVE pominie limity"
  fi
else
  echo "[WARN] brak /usr/local/bin/verris-lve.sh (limity CloudLinux nie będą egzekwowane)"
fi
echo ""
echo "Logi agenta:    /var/log/verris-tasks.log"
echo "Logi profilu:   /var/log/verris-tasks/<task-uuid>.log"
echo "Status zadania: systemctl status verris-task@<instance>"
echo "               instance = UUID zadania bez myślników"
if [ "$FAIL" -eq 0 ]; then
  echo "[verris] Agent zadań LIVE-ready. Uruchom profil z panelu admin."
else
  echo "[verris] Weryfikacja wykryła problemy — popraw powyższe [FAIL/WARN] przed prod." >&2
  exit 1
fi`;
}

/**
 * 14.10 — worker migracji odświeżany z agentem (wcześniej tylko przy wdrażaniu węzła: node-onboard-live.sh → --install).
 * Pobiera oba pliki podpisane (verris-fetch), sprawdza składnię i podmienia atomowo, najpierw bibliotekę walidacji
 * (nowy worker może wymagać jej nowych funkcji). Błąd = zostaje poprzednia para plików. Węzeł bez workera: pomijamy
 * (instalacja z zależnościami i użytkownikiem verris-mig to nadal `node-migration-worker.sh --install`).
 */
function renderInstallMigrationWorkerFragment(): string {
  return `
# --- Verris worker migracji (odświeżenie z control-plane) ---
MIG_WORKER_BIN="/usr/local/sbin/verris-migration-worker"
MIG_GUARD_BIN="/usr/local/sbin/verris-migration-guard.sh"
if [ -x "$MIG_WORKER_BIN" ]; then
  if verris-fetch /agent/tasks/migracja/guard "$MIG_GUARD_BIN.new" 60 \\
    && verris-fetch /agent/tasks/migracja/worker "$MIG_WORKER_BIN.new" 60 \\
    && [ -s "$MIG_GUARD_BIN.new" ] && [ -s "$MIG_WORKER_BIN.new" ] \\
    && bash -n "$MIG_GUARD_BIN.new" && bash -n "$MIG_WORKER_BIN.new"; then
    chmod 755 "$MIG_GUARD_BIN.new" "$MIG_WORKER_BIN.new"
    mv -f "$MIG_GUARD_BIN.new" "$MIG_GUARD_BIN"
    mv -f "$MIG_WORKER_BIN.new" "$MIG_WORKER_BIN"
    echo "[verris] Updated $MIG_WORKER_BIN"
  else
    rm -f "$MIG_GUARD_BIN.new" "$MIG_WORKER_BIN.new"
    echo "[verris] WARN: nie pobrano workera migracji z API — zostaje poprzednia wersja" >&2
  fi
else
  echo "[verris] Worker migracji nie jest zainstalowany — pomijam (node-migration-worker.sh --install)"
fi`;
}

/** Bootstrap + legacy install: scripts, systemd units, weryfikacja. */
export function renderBootstrapNodeTasksInstallFragment(): string {
  return `${renderInstallTasksScriptFile()}
${renderTaskSystemdTemplateInstall()}
${renderInstallLveAgentFragment()}
${renderInstallStraznikFragment()}`;
}

/** Pełny skrypt instalacji agenta (panel admin → Pokaż skrypt instalacji). */
export function renderNodeTasksAgentInstallScript(): string {
  return `#!/usr/bin/env bash
# Verris — instalacja agenta zadań (LIVE). Wymaga /etc/verris.conf z bootstrapu.
set -euo pipefail
[ "$(id -u)" = "0" ] || { echo "Uruchom jako root." >&2; exit 1; }
[ -r /etc/verris.conf ] || { echo "Brak /etc/verris.conf — najpierw bootstrap Verris." >&2; exit 1; }

echo "=== Verris node task agent install (agent-3) ==="

${renderInstallTasksScriptFile()}
${renderTaskSystemdTemplateInstall()}
${renderInstallLveAgentFragment()}
${renderInstallStraznikFragment()}
${renderInstallMigrationWorkerFragment()}

PROBES="/usr/local/bin/verris-probes.sh"
if [ -f "$PROBES" ] && ! grep -q 'verris-tasks.sh' "$PROBES"; then
  cat >> "$PROBES" <<'HOOK'

# Verris operator tasks — backup poll (główny: verris-tasks.timer)
if [ -x /usr/local/bin/verris-tasks.sh ]; then
  /usr/local/bin/verris-tasks.sh || true
fi
HOOK
  echo "[verris] Patched verris-probes.sh (backup poll)"
fi

${renderInstallVerifyFragment()}
`;
}

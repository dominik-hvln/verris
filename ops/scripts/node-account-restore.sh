#!/usr/bin/env bash
# =============================================================================
# Verris — self-restore konta klienta z kopii OFF-SITE (S-1 / DR)
# -----------------------------------------------------------------------------
# Domyka lukę „utrata węzła nie może oznaczać utraty danych klienta": pobiera
# archiwum backupu konta z niezależnego storage off-site (rclone) z powrotem na
# węzeł i przywraca je w DirectAdmin. Uzupełnia istniejący self-restore z kopii
# LOKALNych DA (panel) o ścieżkę odtwarzania po awarii/utracie węzła.
#
# Układ off-site (z node-offsite-backup.sh):
#   <RCLONE_REMOTE>/<BACKUP_PREFIX>/<user>/backups/<archiwum>
#   wersje: <RCLONE_REMOTE>/<BACKUP_PREFIX>-versions/<YYYYMMDD>/<user>/backups/…
#
# Użycie:
#   node-account-restore.sh list <user> [YYYYMMDD]        # lista archiwów off-site
#   node-account-restore.sh fetch <user> <archiwum> [YYYYMMDD]   # pobierz na węzeł
#   node-account-restore.sh restore <user> <archiwum> [YYYYMMDD] # pobierz + DA restore
#
# Wymaga: /etc/verris-backup.conf (RCLONE_REMOTE, BACKUP_PREFIX), rclone, DirectAdmin.
# =============================================================================

set -Eeuo pipefail

CONF=/etc/verris.conf
# VERRIS_BACKUP_CONF podmieniany wyłącznie w testach (test/lista-kopii-offsite-blad.spec.ts).
BCONF="${VERRIS_BACKUP_CONF:-/etc/verris-backup.conf}"
log() { echo "[$(date -u +%FT%TZ)] $*" >&2; }
fail() { log "[FAIL] $*"; exit 1; }

[ -r "$BCONF" ] || fail "brak $BCONF (offsite config)"
# shellcheck disable=SC1090
[ -r "$CONF" ] && source "$CONF"; source "$BCONF"
: "${RCLONE_REMOTE:?RCLONE_REMOTE wymagane}"
BACKUP_PREFIX="${BACKUP_PREFIX:-nodes/$(hostname -s)}"
command -v rclone >/dev/null 2>&1 || fail "rclone nie zainstalowany"

# VERRIS_DA_DIR / VERRIS_HOME podmieniane wyłącznie w testach (test/odtworzenie-na-wezle-skrypt.spec.ts).
DA_DIR="${VERRIS_DA_DIR:-/usr/local/directadmin}"
HOME_DIR="${VERRIS_HOME:-/home}"
DA_BIN="$DA_DIR/directadmin"
DA_TASKQ="$DA_DIR/data/task.queue"
# set -e kończył skrypt bez słowa (13.10, H-16 na t2: rc=2, pusty log) — każde nieobsłużone polecenie zostawia ślad.
trap 'log "[FAIL] nieoczekiwany błąd (kod $?) w linii $LINENO: $BASH_COMMAND"' ERR

# Ścieżka off-site do backupów usera (bieżące lub z wersji dnia).
remote_path() {
  local user="$1" snap="${2:-}"
  if [ -n "$snap" ]; then
    printf '%s%s-versions/%s/%s/backups/' "$RCLONE_REMOTE" "$BACKUP_PREFIX" "$snap" "$user"
  else
    printf '%s%s/%s/backups/' "$RCLONE_REMOTE" "$BACKUP_PREFIX" "$user"
  fi
}

cmd_list() {
  local user="$1" snap="${2:-}"; [ -n "$user" ] || fail "podaj usera"
  local p; p="$(remote_path "$user" "$snap")"
  log "off-site archiwa dla ${user}${snap:+ (wersja $snap)}: $p"
  # Wiersze maszynowe (parsowane przez control-plane): nazwa|bajty|data ISO.
  # Prefiks pozwala odfiltrować je z reszty logu zadania.
  # 13.10 (H-16 na t2): błąd rclone (knownhosts: key mismatch) był połykany przez 2>/dev/null i lista wychodziła
  # „pusta” z rc=0 — panel pokazywał „gotowe” bez kopii. Pusto jest tylko wtedy, gdy katalog nie istnieje:
  # kod 3 rclone = „Directory not found” (https://rclone.org/docs/#exit-code). Każdy inny błąd = błąd zadania.
  # TZ=UTC — rclone wypisuje czas bez strefy w strefie procesu; control-plane czyta go jako UTC.
  local found=0 line out rc=0 err
  err="$(mktemp)"
  out="$(TZ=UTC rclone lsf --files-only --format 'pst' --separator '|' "$p" 2>"$err")" || rc=$?
  if [ "$rc" != "0" ] && [ "$rc" != "3" ]; then
    printf 'VERRIS-OFFSITE-ERROR rclone=%s\n' "$rc"
    log "[FAIL] odczyt kopii off-site nieudany (rclone kod $rc): $(tail -c 300 "$err" | tr '\n' ' ')"
    rm -f "$err"
    exit 1
  fi
  rm -f "$err"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf 'VERRIS-OFFSITE-FILE %s\n' "$line"
    found=1
  done < <(printf '%s\n' "$out" | grep -iE '^[^|]+\.(tar\.gz|tar\.zst|tar)\|' || true)
  if [ "$found" = "0" ]; then
    log "(brak archiwow off-site — sprawdz prefix/usera)"
    printf 'VERRIS-OFFSITE-EMPTY\n'
  fi
}

cmd_fetch() {
  local user="$1" archive="$2" snap="${3:-}"
  [ -n "$user" ] && [ -n "$archive" ] || fail "użycie: fetch <user> <archiwum> [YYYYMMDD]"
  local src dst
  src="$(remote_path "$user" "$snap")${archive}"
  dst="${HOME_DIR}/${user}/backups/"
  # Katalog należy do klienta: dowiązanie symboliczne zamiast niego (albo zamiast pliku) skierowałoby
  # zapis roota w dowolne miejsce systemu — odmawiamy, a chown nie idzie za dowiązaniem (-h).
  [ -d "$dst" ] && [ ! -L "${HOME_DIR}/${user}/backups" ] || fail "brak katalogu ${dst} (konto istnieje na tym węźle?)"
  [ ! -L "${dst}${archive}" ] || fail "${dst}${archive} jest dowiązaniem symbolicznym — odmowa"
  log "pobieram ${src} -> ${dst}"
  # Noc 15.10 (przegląd node-root-files): sprawdzenie wyżej i zapis roota to dwie chwile — klient mógł w międzyczasie
  # podmienić ~/backups na dowiązanie. Root tylko czyta z magazynu (rclone cat, https://rclone.org/commands/rclone_cat/),
  # a plik w katalogu konta zapisuje klient (runuser): dowiązanie do cudzego katalogu = odmowa uprawnień, liczy się
  # quota klienta, a chown nie jest potrzebny. Niepełny strumień nie zostawia archiwum (plik tymczasowy + mv).
  # Trzy próby (rclone cat nie ponawia całego pobrania jak copyto --retries). Potok w liście && / || — pułapka ERR nie
  # wypisuje wtedy fałszywego „nieoczekiwany błąd” przy zwykłej nieudanej próbie.
  local proba ps=() udane=0
  for proba in 1 2 3; do
    rclone cat "$src" --low-level-retries 10 \
      | runuser -u "$user" -- sh -c 'umask 077; cat > "$1.verris-tmp"' verris "${dst}${archive}" \
      && ps=("${PIPESTATUS[@]}") || ps=("${PIPESTATUS[@]}")
    # Plik tymczasowy zostaje plikiem docelowym dopiero po udanym odczycie CAŁEGO strumienia (cat po stronie klienta
    # kończy się sukcesem także na urwanym strumieniu).
    if [ "${ps[0]:-1}" = 0 ] && [ "${ps[1]:-1}" = 0 ] \
      && runuser -u "$user" -- mv -f -- "${dst}${archive}.verris-tmp" "${dst}${archive}"; then
      udane=1
      break
    fi
    log "próba ${proba}/3 pobrania nieudana (rclone kod ${ps[0]:-?}, zapis kod ${ps[1]:-?})"
    runuser -u "$user" -- rm -f -- "${dst}${archive}.verris-tmp" 2>/dev/null || true
    [ "$proba" = 3 ] || sleep "${OFR_PONOW_S:-5}"
  done
  [ "$udane" = 1 ] || fail "pobranie archiwum nieudane po 3 próbach (rclone kod ${ps[0]:-?}, zapis kod ${ps[1]:-?})"
  log "pobrano: ${dst}${archive}"
  printf 'VERRIS-OFFSITE-FETCHED %s\n' "${dst}${archive}"
}

# H-16 (t2, 13.10): po odtworzeniu z kopii katalog skrzynki `.INBOX.spam` miał grupę użytkownika zamiast `mail`.
# Dovecot (LMTP, egid=mail) nie mógł założyć w nim cur/ i odrzucał KAŻDĄ wiadomość (451 4.2.0, „fchown … Operation
# not permitted”, https://doc.dovecot.org/latest/core/admin/errors.html#change-group-operation-not-permitted). Na
# węźle źródłowym (t1) te katalogi mają grupę `mail`. Wyrównujemy grupę katalogów poczty po założeniu konta.
# `find` nie wchodzi w dowiązania, a `chgrp -h` zmienia samo dowiązanie, nie jego cel (katalog należy do klienta).
maildir_grupa() {
  local user="$1" grupa="${VERRIS_MAIL_GROUP:-mail}" d
  sleep "${OFR_SETTLE:-60}"   # dataskq zakłada konto, a pocztę rozpakowuje chwilę później
  for d in "${HOME_DIR}/${user}/Maildir" "${HOME_DIR}/${user}/imap"; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    find "$d" -type d ! -group "$grupa" -exec chgrp -h "$grupa" {} + 2>/dev/null \
      || log "UWAGA: nie udało się wyrównać grupy ${grupa} w ${d}"
  done
}

cmd_restore() {
  local user="$1" archive="$2" snap="${3:-}" ip="${4:-}"
  [ -n "$user" ] && [ -n "$archive" ] || fail "użycie: restore <user> <archiwum> [YYYYMMDD]"
  [ -x "$DA_BIN" ] || fail "DirectAdmin nie znaleziony (${DA_BIN})"
  # H-16 — odtworzenie na INNY węzeł (konta tu nie ma): DA dostaje IP tego węzła zamiast IP z archiwum.
  # Dokumentacja DA (Backup/Restore/Migration): „If you want to specify the IP to restore him to
  # (assuming his account doesn't exist yet), then you'd set ip_choice=select&ip=1.2.3.4”.
  local ipchoice="ip_choice=file"
  if [ -n "$ip" ]; then
    [ ! -e "$DA_DIR/data/users/${user}" ] || fail "konto ${user} już istnieje na tym węźle — odtworzenie na inny węzeł nie nadpisuje istniejących kont"
    [ -e "$DA_DIR/data/admin/ips/${ip}" ] || grep -qxF "$ip" "$DA_DIR/data/admin/ip.list" 2>/dev/null \
      || fail "IP ${ip} nie jest skonfigurowane w DirectAdmin tego węzła"
    ipchoice="ip_choice=select&ip=${ip}"
  fi
  # Oficjalna dokumentacja DA (Backup/Restore → admin restore przez task.queue):
  #   action=restore&ip_choice=file&local_path=/home/admin/admin_backups&owner=admin
  #   &select0=user.admin.testuser.tar.gz&type=admin&value=multiple&when=now&where=local
  # owner = administrator, który utworzył konto (creator w user.conf). Archiwum trafia do katalogu
  # administratora, nie do katalogu klienta — tam klient mógłby je podmienić przed przetworzeniem.
  # 13.10 (H-16 na t2): przy odtworzeniu na inny węzeł konta jeszcze nie ma — sed na brakującym user.conf kończył się
  # kodem 2, a pipefail + set -e zabijały skrypt po cichu (rc=2, pusty log). user.conf czytamy tylko, gdy istnieje.
  local owner="" dst
  if [ -f "$DA_DIR/data/users/${user}/user.conf" ]; then
    owner="$(sed -n 's/^creator=//p' "$DA_DIR/data/users/${user}/user.conf" | head -1)"
  fi
  [[ "$owner" =~ ^[a-z][a-z0-9]{0,15}$ ]] || owner=admin
  dst="${HOME_DIR}/${owner}/admin_backups/"
  [ -d "$dst" ] || fail "brak katalogu ${dst}"
  log "pobieram $(remote_path "$user" "$snap")${archive} -> ${dst}"
  rclone copyto "$(remote_path "$user" "$snap")${archive}" "${dst}${archive}" --retries 3 --low-level-retries 10 || fail "rclone copy nieudany"
  chown -h "${owner}:${owner}" "${dst}${archive}" 2>/dev/null || true
  log "zlecam DirectAdmin restore ${archive} dla ${user} (owner=${owner})"
  printf 'action=restore&%s&local_path=%s&owner=%s&select0=%s&type=admin&value=multiple&when=now&where=local\n' \
    "$ipchoice" "${HOME_DIR}/${owner}/admin_backups" "$owner" "$archive" >> "$DA_TASKQ"
  log "✅ Zlecono restore (task.queue). Zweryfikuj w DA → Admin Backup/Transfer."
  [ -n "$ip" ] || return 0
  # Na nowym węźle czekamy, aż DA (dataskq) założy konto — dopiero wtedy panel przepina je na ten węzeł.
  local i
  for i in $(seq 1 "${OFR_WAIT_TRIES:-120}"); do
    if [ -f "$DA_DIR/data/users/${user}/user.conf" ]; then
      maildir_grupa "$user"
      printf 'VERRIS-OFFSITE-RESTORED %s\n' "$user"
      return 0
    fi
    sleep "${OFR_WAIT_SLEEP:-15}"
  done
  fail "DirectAdmin nie założył konta ${user} w 30 minut — sprawdź Admin → Backup/Transfer i /var/log/directadmin/errortaskq.log"
}

# H-16 — porządek po przeniesieniu konta na inny węzeł: zanim panel zawiesi i usunie konto-sierotę na STARYM węźle,
# archiwum konta zostaje na tym węźle (dane nowsze niż kopia off-site, z której odtworzono konto, np. poczta).
# admin-backup jak w node-offsite-backup.sh (oficjalne CLI DirectAdmina: directadmin admin-backup); archiwum w katalogu
# tylko dla roota, 7 dni. VERRIS_ARCH_DIR podmieniany wyłącznie w testach.
ARCH_DIR="${VERRIS_ARCH_DIR:-/root/verris-sieroty}"
cmd_archiwum() {
  local user="$1" owner adir f cel
  [ -f "$DA_DIR/data/users/$user/user.conf" ] || fail "konta $user nie ma na tym węźle"
  owner="$(sed -n 's/^creator=//p' "$DA_DIR/data/users/$user/user.conf" | head -1)"
  [[ "$owner" =~ ^[a-z][a-z0-9]{0,15}$ ]] || owner=admin
  adir="$HOME_DIR/${owner}/admin_backups"
  [ -d "$adir" ] || install -d -m 0700 -o "$owner" -g "$owner" "$adir"
  rm -f "$adir"/user."$owner"."$user".tar.*
  "$DA_BIN" admin-backup --destination="$adir" --user="$user" >&2 || fail "admin-backup $user nie powiódł się"
  f="$(ls -1 "$adir"/user."$owner"."$user".tar.* 2>/dev/null | head -1 || true)"
  { [ -n "$f" ] && [ -s "$f" ]; } || fail "brak archiwum $user po admin-backup"
  install -d -m 0700 "$ARCH_DIR"
  cel="$ARCH_DIR/$(date -u +%Y%m%d-%H%M%S)-$(basename "$f")"
  mv -f -- "$f" "$cel"
  find "$ARCH_DIR" -maxdepth 1 -type f -mtime +7 -delete 2>/dev/null || true
  printf 'VERRIS-ORPHAN-ARCHIVED %s %s\n' "$user" "$cel"
}

# Paczka 141 (G-7) — przeniesienie konta na inny węzeł bez zgłoszenia: na węźle ŹRÓDŁOWYM świeża kopia konta trafia do
# magazynu off-site pod bieżącą kopię konta (ta sama ścieżka co node-offsite-backup.sh: <prefiks>/<login>/backups/),
# a poprzednia wersja do <prefiks>-versions/<RRRRMMDD>/ (rclone --backup-dir, https://rclone.org/docs/#backup-dir-dir).
# Węzeł docelowy odtwarza ją trybem restore (H-16). admin-backup jak w cmd_archiwum (oficjalne CLI DirectAdmina).
cmd_eksport() {
  local user="$1" owner adir f nazwa
  [ -f "$DA_DIR/data/users/$user/user.conf" ] || fail "konta $user nie ma na tym węźle"
  owner="$(sed -n 's/^creator=//p' "$DA_DIR/data/users/$user/user.conf" | head -1)"
  [[ "$owner" =~ ^[a-z][a-z0-9]{0,15}$ ]] || owner=admin
  adir="$HOME_DIR/${owner}/admin_backups"
  [ -d "$adir" ] || install -d -m 0700 -o "$owner" -g "$owner" "$adir"
  rm -f "$adir"/user."$owner"."$user".tar.*
  "$DA_BIN" admin-backup --destination="$adir" --user="$user" >&2 || fail "admin-backup $user nie powiódł się"
  f="$(ls -1 "$adir"/user."$owner"."$user".tar.* 2>/dev/null | head -1 || true)"
  { [ -n "$f" ] && [ -s "$f" ]; } || fail "brak archiwum $user po admin-backup"
  nazwa="$(basename "$f")"
  log "wysyłam ${nazwa} -> $(remote_path "$user")"
  if ! rclone copyto "$f" "$(remote_path "$user")${nazwa}" --retries 3 --low-level-retries 10 \
      --backup-dir "${RCLONE_REMOTE}${BACKUP_PREFIX}-versions/$(date -u +%Y%m%d)"; then
    rm -f -- "$f"
    fail "wysłanie kopii konta $user do magazynu off-site nieudane"
  fi
  rm -f -- "$f"
  printf 'VERRIS-OFFSITE-EXPORTED %s %s\n' "$user" "$nazwa"
}

# Audyt 13.10 (#11) — źródło (H-16) z własnymi danymi kopii: subkonto Storage Boxa TYLKO DO ODCZYTU i klucz crypt
# węzła źródłowego pobrane z control-plane na czas zadania (verris-fetch, podpis). Remote'y rclone z samych zmiennych
# środowiska (https://rclone.org/docs/#config-file — RCLONE_CONFIG_<NAZWA>_<OPCJA>), hasła zaciemnione przez
# `rclone obscure -` ze stdin (https://rclone.org/commands/rclone_obscure/) — bez sekretów w argv i bez zapisu do
# /root/.config/rclone/rclone.conf węzła docelowego. Po zadaniu katalog tymczasowy znika.
zrodlo_z_wlasnymi_danymi() {
  [[ "${OFR_TASK_ID:-}" =~ ^[0-9a-f-]{36}$ ]] || fail "brak identyfikatora zadania — nie pobiorę danych kopii źródła"
  ZR_DIR="$(mktemp -d)"
  chmod 700 "$ZR_DIR"
  trap 'rm -rf "$ZR_DIR"' EXIT
  local rc=0
  verris-fetch "/agent/tasks/offsite-restore/zrodlo/$OFR_TASK_ID" "$ZR_DIR/zrodlo.env" 20 || rc=$?
  [ "$rc" = "0" ] || fail "nie pobrano danych kopii węzła źródłowego (verris-fetch kod $rc)"
  # shellcheck disable=SC1091
  . "$ZR_DIR/zrodlo.env"
  ssh-keyscan -p "$SRC_PORT" -t rsa,ecdsa,ed25519 "$SRC_HOST" 2>/dev/null > "$ZR_DIR/kh" || true
  [ -s "$ZR_DIR/kh" ] || fail "nie pobrano klucza hosta Storage Boxa źródła ($SRC_HOST:$SRC_PORT)"
  ob() { printf '%s' "$1" | rclone obscure -; }
  export RCLONE_CONFIG_ZRODLOSFTP_TYPE=sftp
  export RCLONE_CONFIG_ZRODLOSFTP_HOST="$SRC_HOST"
  export RCLONE_CONFIG_ZRODLOSFTP_PORT="$SRC_PORT"
  export RCLONE_CONFIG_ZRODLOSFTP_USER="$SRC_USER"
  RCLONE_CONFIG_ZRODLOSFTP_PASS="$(ob "$SRC_PASS")"; export RCLONE_CONFIG_ZRODLOSFTP_PASS
  export RCLONE_CONFIG_ZRODLOSFTP_KNOWN_HOSTS_FILE="$ZR_DIR/kh"
  export RCLONE_CONFIG_ZRODLO_TYPE=crypt
  export RCLONE_CONFIG_ZRODLO_REMOTE="zrodlosftp:${SRC_PATH}"
  RCLONE_CONFIG_ZRODLO_PASSWORD="$(ob "$SRC_CRYPT_PASS")"; export RCLONE_CONFIG_ZRODLO_PASSWORD
  RCLONE_CONFIG_ZRODLO_PASSWORD2="$(ob "$SRC_CRYPT_SALT")"; export RCLONE_CONFIG_ZRODLO_PASSWORD2
  unset SRC_PASS SRC_CRYPT_PASS SRC_CRYPT_SALT
  RCLONE_REMOTE="zrodlo:"
  log "kopie źródła: subkonto tylko do odczytu $SRC_USER@$SRC_HOST (dane na czas zadania)"
}

# Walidacja wejscia (obrona w glab — control-plane waliduje to samo).
check_args() {
  local user="$1" archive="${2:-}" snap="${3:-}" prefix="${4:-}" ip="${5:-}"
  [ -z "$prefix" ] || { [[ "$prefix" =~ ^nodes/[a-z0-9][a-z0-9.-]{0,62}$ ]] && [[ "$prefix" != *..* ]]; } || fail "nieprawidlowy prefiks wezla zrodlowego: $prefix"
  [ -z "$ip" ] || [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "nieprawidlowe IP: $ip"
  [[ "$user" =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || fail "nieprawidlowy user: $user"
  if [ -n "$archive" ]; then
    [[ "$archive" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$ ]] || fail "nieprawidlowa nazwa archiwum: $archive"
    case "$archive" in *..*|*/*) fail "nieprawidlowa nazwa archiwum: $archive" ;; esac
  fi
  [ -z "$snap" ] || [[ "$snap" =~ ^[0-9]{8}$ ]] || fail "nieprawidlowa wersja (YYYYMMDD): $snap"
}

# Tryb agenta: bez argumentow, parametry z ENV (zadanie OFFSITE_RESTORE).
#   OFR_MODE=list|fetch|restore|archiwum|eksport  OFR_USER=<da user>  OFR_ARCHIVE=<plik>  OFR_SNAPSHOT=<YYYYMMDD>
#   H-16 (odtworzenie na innym węźle): OFR_SOURCE_PREFIX=nodes/<węzeł źródłowy>  OFR_IP=<IP tego węzła>
#   — kopie czytane z prefiksu węzła źródłowego (ta sama flota = ten sam remote crypt), restore tylko z OFR_IP.
if [ $# -eq 0 ] && [ -n "${OFR_MODE:-}" ]; then
  check_args "${OFR_USER:-}" "${OFR_ARCHIVE:-}" "${OFR_SNAPSHOT:-}" "${OFR_SOURCE_PREFIX:-}" "${OFR_IP:-}"
  [ -z "${OFR_SOURCE_PREFIX:-}" ] || BACKUP_PREFIX="$OFR_SOURCE_PREFIX"
  [ -z "${OFR_ZRODLO_SERWER:-}" ] || zrodlo_z_wlasnymi_danymi
  case "$OFR_MODE" in
    list)    cmd_list  "$OFR_USER" "${OFR_SNAPSHOT:-}" ;;
    fetch)   cmd_fetch "$OFR_USER" "${OFR_ARCHIVE:?OFR_ARCHIVE wymagane}" "${OFR_SNAPSHOT:-}" ;;
    restore) [ -n "${OFR_IP:-}" ] || fail "restore z panelu tylko na inny węzeł (OFR_IP)"
             cmd_restore "$OFR_USER" "${OFR_ARCHIVE:?OFR_ARCHIVE wymagane}" "${OFR_SNAPSHOT:-}" "$OFR_IP" ;;
    archiwum) cmd_archiwum "$OFR_USER" ;;
    eksport) [ -z "${OFR_SOURCE_PREFIX:-}" ] || fail "eksport tylko z własnego prefiksu węzła"
             cmd_eksport "$OFR_USER" ;;
    *)       fail "nieznany OFR_MODE: $OFR_MODE (list|fetch|restore|archiwum|eksport)" ;;
  esac
  exit 0
fi

case "${1:-}" in
  list)    shift; check_args "${1:-}" "" "${2:-}"; cmd_list "$@" ;;
  fetch)   shift; check_args "${1:-}" "${2:-}" "${3:-}"; cmd_fetch "$@" ;;
  restore) shift; check_args "${1:-}" "${2:-}" "${3:-}"; cmd_restore "$@" ;;
  *) echo "Użycie: $0 {list <user> [YYYYMMDD] | fetch <user> <archiwum> [YYYYMMDD] | restore <user> <archiwum> [YYYYMMDD]}"; exit 2 ;;
esac

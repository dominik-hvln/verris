#!/usr/bin/env bash
# Verris — pełna gotowość węzła compute pod LIVE (A→Z).
#
# Uruchom JEDNORAZOWO jako root na węźle PO bootstrapie Verris (/etc/verris.conf)
# i instalacji DirectAdmin + CloudLinux + LiteSpeed.
#
# Co robi (kolejno):
#   1. Preflight stosu (CL, DA, LS, verris.conf)
#   2. Agent zadań Verris (agent-3): timer, systemd template, skrypty z shebang
#   3. Profil hostingowy: Governor/MariaDB z manifestu floty, CustomBuild (skip rebuild), LiteSpeed
#   4. Strona domyślna Verris (szablon DA dla nowych domen)
#   5. Weryfikacja końcowa LIVE (Governor, MariaDB, agent, API)
#
# Użycie:
#   scp -r ops/hosting-default-page ops/scripts root@WĘZEŁ:/root/verris/
#   (cały katalog ops/scripts, RAZEM z podkatalogiem lib/ — worker migracji
#    nie ruszy bez lib/migration-input-guard.sh, patrz Z-03)
#   ssh root@WĘZEŁ 'bash /root/verris/node-live-readiness.sh'
#
# Opcje:
#   --dry-run          tylko plan (deleguje do profilu)
#   --skip-agent       pomiń instalację agenta zadań
#   --skip-profile     pomiń profil hostingowy (tylko agent)
#   --governor-only    tylko Governor + weryfikacja
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="/var/log/verris-live-readiness.log"
TS="$(date -u +%FT%TZ)"

DRY_RUN=0
SKIP_AGENT=0
SKIP_PROFILE=0
GOVERNOR_ONLY=0
FAIL=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --skip-agent) SKIP_AGENT=1 ;;
    --skip-profile) SKIP_PROFILE=1 ;;
    --governor-only) GOVERNOR_ONLY=1; SKIP_AGENT=1 ;;
  esac
done

exec > >(tee -a "$LOG") 2>&1

log_ok()   { echo "[OK] $*"; }
WARN_N=0
PROBLEMY=()
log_fail() { echo "[FAIL] $*" >&2; FAIL=1; PROBLEMY+=("[FAIL] $*"); }
log_warn() { echo "[WARN] $*" >&2; WARN_N=$((WARN_N + 1)); PROBLEMY+=("[WARN] $*"); }
log_info() { echo "[INFO] $*"; }
log_step() { echo ""; echo "========== $* =========="; }

require_root() {
  [ "$(id -u)" = "0" ] || { log_fail "Uruchom jako root"; exit 1; }
}

require_verris_conf() {
  [ -r /etc/verris.conf ] || { log_fail "Brak /etc/verris.conf — najpierw bootstrap Verris z panelu"; exit 1; }
  # shellcheck disable=SC1090
  source /etc/verris.conf
  : "${VERRIS_API_URL:?}"
  : "${VERRIS_SERVER_ID:?}"
  : "${VERRIS_IDENTITY_TOKEN:?}"
  log_ok "/etc/verris.conf (server $VERRIS_SERVER_ID)"
}

require_scripts() {
  local missing=0
  for f in node-hosting-profile.sh node-verris-tasks-install.sh verris-tasks.sh verris-task-run.sh verris-fetch.sh; do
    if [ ! -f "$SCRIPT_DIR/$f" ]; then
      log_fail "Brak $SCRIPT_DIR/$f — skopiuj cały katalog ops/scripts/verris na węzeł"
      missing=1
    fi
  done
  # NODE-02 — bez tej biblioteki bramka po preflighcie nie ma czym zatrzymać.
  if [ ! -f "$SCRIPT_DIR/lib/przerwij-po-etapie.sh" ]; then
    log_fail "Brak $SCRIPT_DIR/lib/przerwij-po-etapie.sh — skopiuj cały katalog razem z lib/"
    missing=1
  fi
  [ "$missing" -eq 0 ] || exit 1
  chmod +x "$SCRIPT_DIR"/*.sh 2>/dev/null || true
  log_ok "Skrypty w $SCRIPT_DIR"
}

preflight_stack() {
  log_step "1/4 Preflight"
  if ! command -v lveinfo >/dev/null 2>&1 && ! command -v cloudlinux-statistic >/dev/null 2>&1; then
    log_fail "Brak CloudLinux LVE"
    return 1
  fi
  log_ok "CloudLinux LVE"

  if [ -x /usr/local/directadmin/directadmin ]; then
    log_ok "DirectAdmin"
  else
    log_warn "DirectAdmin nie wykryty"
  fi

  if [ -x /usr/local/lsws/bin/lswsctrl ]; then
    log_ok "LiteSpeed"
  else
    log_warn "LiteSpeed nie wykryty"
  fi

  if command -v python3 >/dev/null 2>&1; then
    log_ok "python3"
  else
    log_fail "python3 wymagany przez agenta zadań"
  fi

  if command -v curl >/dev/null 2>&1; then
    log_ok "curl"
  else
    log_fail "curl wymagany"
  fi
}

install_task_agent() {
  log_step "2/4 Agent zadań Verris (agent-3)"
  if [ "$SKIP_AGENT" = "1" ]; then
    log_info "Pominięto (--skip-agent / --governor-only)"
    return 0
  fi
  if [ "$DRY_RUN" = "1" ]; then
    log_info "dry-run: bash $SCRIPT_DIR/node-verris-tasks-install.sh"
    return 0
  fi
  # NODE-02 — wcześniej goły `bash …`: błąd kończył skrypt przez `set -e` bez [FAIL] w logu i w raporcie.
  if bash "$SCRIPT_DIR/node-verris-tasks-install.sh"; then
    log_ok "Agent zadań zainstalowany"
  else
    log_fail "Instalacja agenta zadań nie powiodła się (node-verris-tasks-install.sh, rc=$?)"
    return 1
  fi
}

run_hosting_profile() {
  log_step "3/4 Profil hostingowy"
  if [ "$SKIP_PROFILE" = "1" ]; then
    log_info "Pominięto (--skip-profile)"
    return 0
  fi

  local profile_args=(--yes --skip-build)
  if [ "$DRY_RUN" = "1" ]; then
    profile_args=(--dry-run)
  fi
  if [ "$GOVERNOR_ONLY" = "1" ]; then
    profile_args=(--governor-only --yes)
  fi

  install -m 755 "$SCRIPT_DIR/node-hosting-profile.sh" /usr/local/bin/verris-hosting-profile.sh \
    || { log_fail "Nie udało się zainstalować profilu w /usr/local/bin"; return 1; }
  log_ok "Profil → /usr/local/bin/verris-hosting-profile.sh"

  if bash "$SCRIPT_DIR/node-hosting-profile.sh" "${profile_args[@]}"; then
    log_ok "Profil hostingowy zakończony"
  else
    log_fail "Profil hostingowy zakończony błędem (rc=$?)"
    return 1
  fi
}

install_default_hosting_page() {
  log_step "4/5 Strona domyślna Verris (DA template)"
  if [ "$SKIP_PROFILE" = "1" ] || [ "$GOVERNOR_ONLY" = "1" ]; then
    log_info "Pominięto (profil hostingowy wyłączony)"
    return 0
  fi
  if [ ! -x "$SCRIPT_DIR/install-verris-default-page.sh" ]; then
    log_fail "Brak $SCRIPT_DIR/install-verris-default-page.sh — dołącz do bundle onboard"
    return 1
  fi
  # Pakiet onboardu w układzie repo (ops/scripts + ops/hosting-default-page) albo płaski.
  if [ ! -f "$SCRIPT_DIR/hosting-default-page/index.html" ] && [ ! -f "$SCRIPT_DIR/../hosting-default-page/index.html" ]; then
    log_fail "Brak hosting-default-page/ (ops/hosting-default-page obok ops/scripts) — skopiuj pakiet onboardu z kreatora"
    return 1
  fi
  local args=()
  [ "$DRY_RUN" = "1" ] && args+=(--dry-run)
  if bash "$SCRIPT_DIR/install-verris-default-page.sh" "${args[@]}"; then
    log_ok "Szablon domyślnej strony Verris zainstalowany"
  else
    log_fail "install-verris-default-page.sh zakończony błędem (rc=$?)"
    return 1
  fi
}

governor_is_live() {
  local out
  command -v dbctl >/dev/null 2>&1 || return 1
  out="$(dbctl list 2>&1)" || return 1
  grep -qiE "can't connect to socket|governor is not started|not responsive" <<<"$out" && return 1
  return 0
}

# 17.10 (PB-31): raport był zielony, choć panel DA mówił czystym HTTP (ssl=0 po świeżej instalacji). Certyfikat nazwy
# hosta wydaje DA w fazie TLS bootstrapu; sprawdzamy HTTPS z weryfikacją certyfikatu (bez -k), lokalnie (--resolve).
sprawdz_tls_panelu() {
  local host port ssl
  host="$(da config-get servername 2>/dev/null | tr -d '[:space:]')"
  port="$(da config-get port 2>/dev/null | tr -d '[:space:]')"
  case "$port" in ''|*[!0-9]*) port=2222 ;; esac
  ssl="$(da config-get ssl 2>/dev/null | tr -d '[:space:]')"
  if [ "$ssl" = 1 ] && [ -n "$host" ] && curl -sS -o /dev/null -m 10 --resolve "$host:$port:127.0.0.1" "https://$host:$port/" >/dev/null 2>&1; then
    log_ok "panel serwera po HTTPS z ważnym certyfikatem ($host)"
  else
    log_fail "panel serwera bez HTTPS albo bez ważnego certyfikatu nazwy hosta (ssl=${ssl:-?}, host=${host:-?}) — faza TLS bootstrapu albo node-directadmin-tls-http01.sh"
  fi
}

# 19.10 — domyślni użytkownicy obrazów chmurowych (cloud-init) nie mogą mieć sudo ani działającego logowania
# (blokuje ich security-hardening-baseline.sh). Zostawiony `almalinux` z NOPASSWD: ALL = root bez hasła.
sprawdz_uzytkownikow_obrazu() {
  local u znalezione=""
  for u in almalinux cloud-user ec2-user rocky centos; do
    id "$u" >/dev/null 2>&1 || continue
    if sudo -l -U "$u" 2>/dev/null | grep -q 'may run the following'; then
      log_fail "użytkownik obrazu $u ma sudo — security-hardening-baseline.sh (zablokuj_uzytkownikow_obrazu)"
      continue
    fi
    if ! passwd -S "$u" 2>/dev/null | grep -qE '^[^ ]+ (L|LK) '; then
      log_fail "użytkownik obrazu $u ma aktywne hasło — security-hardening-baseline.sh"
      continue
    fi
    znalezione="$znalezione $u"
  done
  if [ -n "$znalezione" ]; then
    log_ok "domyślni użytkownicy obrazu zablokowani:$znalezione"
  else
    log_ok "brak domyślnych użytkowników obrazu z dostępem"
  fi
}

# Decyzja 14 (3.11.2026) — PHP: w PHP Selectorze jest KAŻDA stabilna wersja alt-php z repozytorium CloudLinux od
# VERRIS_PHP_MIN (manifest floty), a domyślne PHP serwera to przedostatnia najnowsza. Te same reguły co profil
# (node-hosting-profile.sh: php_wersje_z_repo, php_domyslna) — profil jedzie jako pojedynczy plik, więc tu kopia
# trzech linii zamiast wspólnej biblioteki. Dokumentacja: https://docs.cloudlinux.com/cloudlinuxos/cloudlinux_os_components/#php-selector
# „Stabilna” = widoczna we włączonych repozytoriach — NIEZWERYFIKOWANE na CL10 (TEST-02).
sprawdz_php() {
  if ! command -v selectorctl >/dev/null 2>&1; then
    log_warn "PHP Selector — brak selectorctl (węzeł bez CloudLinux?)"
    return 0
  fi
  # shellcheck disable=SC1091
  [ -r /etc/verris-stack.env ] && . /etc/verris-stack.env
  local min="${VERRIS_PHP_MIN:-}" z_repo zainst v brak="" lista=""
  if [ -z "$min" ]; then
    log_fail "PHP: manifest floty bez VERRIS_PHP_MIN — pobierz manifest (agent zadań)"
    return 0
  fi
  z_repo=$(dnf -q repoquery --qf '%{name}\n' 'alt-php[0-9][0-9]*-cli' 2>/dev/null | sed -nE 's/^alt-php([0-9])([0-9]+)-cli$/\1.\2/p' | sort -u || true)
  zainst=$(selectorctl --list --interpreter=php 2>/dev/null | awk '{print $1}' || true)
  ge() { local a1="${1%%.*}" a2="${1#*.}" b1="${2%%.*}" b2="${2#*.}"; [ "$a1" -gt "$b1" ] || { [ "$a1" -eq "$b1" ] && [ "$a2" -ge "$b2" ]; }; }
  if [ -z "$z_repo" ]; then
    log_warn "PHP: nie udało się odczytać listy alt-php z repozytorium (dnf repoquery) — nie sprawdzę, czy są wszystkie wersje"
  fi
  for v in $z_repo; do
    ge "$v" "$min" || continue
    grep -qxF -- "$v" <<<"$zainst" || brak="$brak $v"
  done
  for v in $zainst; do
    [[ "$v" =~ ^[0-9]+\.[0-9]+$ ]] && ge "$v" "$min" && lista="$lista $v"
  done
  lista=$(tr ' ' '\n' <<<"$lista" | grep . | sort -t. -k1,1nr -k2,2nr -u | tr '\n' ' ' || true)
  if [ -n "$brak" ]; then
    log_fail "PHP: w repozytorium są wersje$brak, których nie ma w PHP Selectorze — uruchom profil hostingowy"
  elif [ -n "$lista" ]; then
    log_ok "PHP Selector: wszystkie wersje alt-php z repozytorium od $min ($lista)"
  else
    log_fail "PHP Selector: brak wersji alt-php od $min"
  fi
  # Domyślne PHP serwera (CustomBuild — konto bez własnego wyboru) = przedostatnia najnowsza.
  local -a w; read -r -a w <<<"$lista"
  local zalecana="${w[1]:-${w[0]:-}}" serwera
  serwera=$(/usr/local/bin/php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null || true)
  if [ -n "$zalecana" ] && [ -n "$serwera" ] && [ "$serwera" != "$zalecana" ]; then
    log_warn "PHP: domyślne PHP serwera $serwera, zalecana (przedostatnia najnowsza) $zalecana — Admin → Wersje stosu floty → PHP $zalecana i „Wyrównaj flotę”"
  elif [ -n "$zalecana" ]; then
    log_ok "PHP: domyślne PHP serwera $serwera = przedostatnia najnowsza"
  fi
}

# Decyzja 24 (4.11.2026) — krótkie nazwy PHP: dla każdej zainstalowanej wersji alt-php dowiązanie
# /usr/local/bin/phpXY → /opt/alt/phpXY/usr/bin/php (panel klienta podpowiada je w zakładce Cron), bez dowiązań do
# odinstalowanych wersji, ścieżki w /etc/cagefs/conf.d/verris-php-aliasy.cfg (node-hosting-profile.sh:
# configure_php_aliases). Obecność w skeletonie CageFS — tylko ostrzeżenie: NIEZWERYFIKOWANE, jak cagefsctl
# przenosi dowiązanie (TEST-02: `cagefsctl --enter <konto>`, `php84 -v`).
# Katalogi z env tylko dla testów (php-wszystkie-wersje.spec.ts).
sprawdz_php_aliasy() {
  local alt="${VERRIS_ALT_DIR:-/opt/alt}" bindir="${VERRIS_BIN_DIR:-/usr/local/bin}" cfsdir="${VERRIS_CAGEFS_CONF_DIR:-/etc/cagefs/conf.d}"
  local skel="${VERRIS_CAGEFS_SKELETON:-/usr/share/cagefs-skeleton}" f v l cel zle="" ok="" poza_klatka=""
  for f in "$alt"/php[0-9][0-9]*/usr/bin/php; do
    [ -x "$f" ] || continue
    v="${f#"$alt"/php}"; v="${v%%/*}"
    [[ "$v" =~ ^[0-9]{2,3}$ ]] || continue
    l="$bindir/php$v"
    if [ ! -L "$l" ] || [ "$(readlink "$l")" != "$f" ]; then zle="$zle $l (brak dowiązania do $f)"; continue; fi
    if [ -d "$cfsdir" ]; then
      grep -qsE "^paths=(.*[ ,])?${l//./\\.}(,|$| )" "$cfsdir/verris-php-aliasy.cfg" || { zle="$zle $l (brak w CageFS: $cfsdir/verris-php-aliasy.cfg)"; continue; }
      [ ! -d "$skel" ] || [ -e "$skel$l" ] || [ -L "$skel$l" ] || poza_klatka="$poza_klatka $l"
    fi
    ok="$ok php$v"
  done
  for l in "$bindir"/php[0-9][0-9]*; do
    [ -L "$l" ] || continue
    cel="$(readlink "$l")"
    case "$cel" in "$alt"/php[0-9]*/usr/bin/php) [ -x "$cel" ] || zle="$zle $l (wskazuje na odinstalowaną wersję)" ;; esac
  done
  if [ -n "$zle" ]; then
    log_fail "PHP: krótkie nazwy dla crona —$zle; uruchom profil hostingowy"
  elif [ -n "$ok" ]; then
    log_ok "PHP: krótkie nazwy w $bindir:$ok"
  else
    log_warn "PHP: brak alt-php w $alt — brak krótkich nazw dla crona"
  fi
  [ -z "$poza_klatka" ] || log_warn "PHP: brak w skeletonie CageFS:$poza_klatka — cagefsctl --force-update"
}

verify_live_readiness() {
  log_step "5/5 Weryfikacja LIVE"

  sprawdz_tls_panelu
  sprawdz_uzytkownikow_obrazu
  sprawdz_php
  sprawdz_php_aliasy

  # MariaDB
  if getent passwd mysql >/dev/null 2>&1; then
    log_ok "użytkownik mysql"
  else
    log_fail "brak użytkownika mysql"
  fi

  if mysql -e "SELECT 1" >/dev/null 2>&1; then
    log_ok "mysql -e SELECT 1"
  else
    log_fail "MariaDB nie odpowiada"
  fi

  local svc="mariadb"
  systemctl list-unit-files mysqld.service >/dev/null 2>&1 && svc="mysqld"
  if systemctl is-active --quiet "$svc" 2>/dev/null; then
    log_ok "systemctl is-active $svc"
  else
    log_fail "$svc nieaktywny"
  fi

  # Governor
  if governor_is_live; then
    log_ok "dbctl list (Governor aktywny)"
  else
    log_fail "Governor nieaktywny — dbctl list"
  fi

  if systemctl is-active --quiet db_governor 2>/dev/null; then
    log_ok "db_governor active"
  else
    log_warn "db_governor nieaktywny (możliwe na niektórych buildach CL)"
  fi

  # Serwer WWW wg manifestu (paczka 140): węzeł tymczasowo na Apache (VERRIS_WEBSERVER=apache, paczka 137) ma
  # binarkę LiteSpeeda po wygaśnięciu licencji, ale wyłączoną jednostkę – sprawdzamy httpd, nie lswsctrl.
  # shellcheck disable=SC1091
  [ -r /etc/verris-stack.env ] && . /etc/verris-stack.env
  if [ "${VERRIS_WEBSERVER:-}" = "apache" ]; then
    if systemctl is-active --quiet httpd 2>/dev/null; then
      log_ok "Apache (httpd) aktywny – węzeł tymczasowo bez LiteSpeeda"
    else
      log_fail "Apache (httpd) nieaktywny – węzeł ustawiony na Apache (VERRIS_WEBSERVER=apache)"
    fi
  elif [ -x /usr/local/lsws/bin/lswsctrl ]; then
    if /usr/local/lsws/bin/lswsctrl status 2>/dev/null | grep -qi 'running\|online'; then
      log_ok "LiteSpeed running"
    else
      log_warn "LiteSpeed — sprawdź lswsctrl status"
    fi
  fi

  # Agent (jeśli instalowany)
  if [ "$SKIP_AGENT" != "1" ] && [ "$DRY_RUN" != "1" ]; then
    for f in /usr/local/bin/verris-tasks.sh /usr/local/bin/verris-task-run.sh; do
      if [ -x "$f" ] && head -1 "$f" | grep -q '^#!/'; then
        log_ok "$(basename "$f") + shebang"
      else
        log_fail "$f brak lub bez shebang"
      fi
    done

    if systemctl is-active --quiet verris-tasks.timer 2>/dev/null; then
      log_ok "verris-tasks.timer"
    else
      log_fail "verris-tasks.timer nieaktywny"
    fi

    if systemctl cat verris-task@.service >/dev/null 2>&1; then
      log_ok "verris-task@.service"
    else
      log_fail "brak verris-task@.service"
    fi

    # shellcheck disable=SC1090
    source /etc/verris.conf
    if curl -fsS --max-time 15 \
      -H @<(printf 'X-Server-Id: %s\nX-Server-Token: %s\n' "$VERRIS_SERVER_ID" "$VERRIS_IDENTITY_TOKEN") \
      "$VERRIS_API_URL/agent/tasks/lease" >/dev/null 2>&1; then
      log_ok "API lease"
    else
      log_warn "API lease — brak QUEUED OK, ale sprawdź token jeśli agent nie poll'uje"
    fi
  fi

  # CloudLinux LVE
  if command -v lvectl >/dev/null 2>&1; then
    log_ok "lvectl"
  else
    log_warn "lvectl niedostępny"
  fi

  # Poczta / FTP (wymagane dla hostingu współdzielonego)
  if command -v ss >/dev/null 2>&1; then
    if ss -lnt 2>/dev/null | awk '{print $4}' | grep -qE ':993$|:587$'; then
      log_ok "poczta — IMAP/SMTP (:993 lub :587)"
    else
      log_fail "poczta — brak nasłuchu :993/:587 (profil: exim + dovecot)"
    fi
    # Wychodzący SMTP (Exim → MX odbiorców). Hetzner Cloud blokuje 25 i 465 na nowych projektach
    # (docs.hetzner.com/cloud/servers/faq): odblokowanie „limit request” po miesiącu i opłaceniu 1. faktury.
    if timeout 8 bash -c 'exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null; then
      log_ok "wychodzący SMTP :25 (poczta klientów wyjdzie)"
    else
      log_warn "wychodzący SMTP :25 zablokowany — Exim nie doręczy poczty (Hetzner Cloud: wniosek o odblokowanie 25/465 w konsoli → Limits, po 1. opłaconej fakturze)"
    fi
    if ss -lnt 2>/dev/null | awk '{print $4}' | grep -qE ':21$'; then
      log_ok "FTP — :21"
    else
      log_warn "FTP — brak :21 (pure-ftpd/proftpd)"
    fi
  fi
}

print_final_summary() {
  echo ""
  echo "============================================"
  echo " Verris LIVE readiness — $TS"
  echo " Log: $LOG"
  echo "============================================"
  if [ "$FAIL" -eq 0 ]; then
    echo ""
    echo "[OK] Węzeł gotowy pod LIVE provisioning."
    echo ""
    echo "Następne kroki w panelu admin:"
    echo "  1. Test DirectAdmin"
    echo "  2. Sprawdź status probes"
    echo "  3. Smoke provisioning (konto testowe)"
    echo ""
    echo "Profil z panelu (opcjonalnie, idempotentny):"
    echo "  Admin → węzeł → Profil hostingowy → Uruchom"
    return 0
  fi
  echo ""
  echo "[FAIL] Węzeł NIE jest gotowy — napraw pozycje [FAIL] powyżej."
  echo "Diagnostyka:"
  echo "  journalctl -u mariadb -u db_governor -n 50"
  echo "  dbctl list"
  echo "  tail -100 $LOG"
  return 1
}

# PB-30 — manifest stosu floty z control-plane, zanim ruszy profil (agent zadań odświeża go potem co minutę).
pobierz_manifest_stosu() {
  # shellcheck disable=SC1091
  . /etc/verris.conf
  if verris-fetch /agent/tasks/stack-env /etc/verris-stack.env.tmp 15 \
      && grep -q '^VERRIS_STACK_VERSION=' /etc/verris-stack.env.tmp; then
    chmod 0644 /etc/verris-stack.env.tmp && mv -f /etc/verris-stack.env.tmp /etc/verris-stack.env
    log_ok "Manifest stosu floty: $(sed -n "s/^VERRIS_STACK_VERSION='\(.*\)'/\1/p" /etc/verris-stack.env)"
  else
    rm -f /etc/verris-stack.env.tmp
    log_fail "Nie udało się pobrać manifestu stosu z control-plane (/agent/tasks/stack-env)"
  fi
}

# PB-29 — wynik trafia do control-plane: dopiero zielony raport (0 × FAIL) wpuszcza węzeł
# do przydziału nowych kont; czerwony zdejmuje go z puli.
wyslij_raport_onboardu() {
  local rc=$?
  [ "$DRY_RUN" = "1" ] && return 0
  # NODE-02 — przerwanie przez `set -e` bez log_fail (FAIL=0) szło do control-plane jako zielony raport
  # i wpuszczało węzeł do puli. Niezerowe wyjście = czerwony raport, zawsze.
  if [ "$rc" != "0" ] && [ "$FAIL" = "0" ]; then
    FAIL=1
    PROBLEMY+=("[FAIL] Skrypt przerwany przed końcem (kod wyjścia $rc) — szczegóły w $LOG")
  fi
  local body
  body="$(FAIL="$FAIL" WARN_N="$WARN_N" python3 -c '
import json, os, sys
problemy = sys.stdin.read().splitlines()
print(json.dumps({"ok": os.environ["FAIL"] == "0", "fail": int(os.environ["FAIL"]),
                  "warn": int(os.environ["WARN_N"]), "podsumowanie": "\n".join(problemy)[-20000:]}))
' < <(printf '%s\n' "${PROBLEMY[@]+"${PROBLEMY[@]}"}"))" || return 0
  if curl -fsS --max-time 20 -X POST -H 'Content-Type: application/json' \
      -H @<(printf 'X-Server-Id: %s\nX-Server-Token: %s\n' "$VERRIS_SERVER_ID" "$VERRIS_IDENTITY_TOKEN") \
      --data "$body" "$VERRIS_API_URL/agent/tasks/onboard-report" >/dev/null; then
    echo "[OK] Raport gotowości wysłany do control-plane"
  else
    echo "[WARN] Raportu gotowości nie udało się wysłać — węzeł nie dostanie kont, dopóki raport nie dojdzie" >&2
  fi
}

main() {
  echo "=== Verris node LIVE readiness ==="
  echo "Start: $TS"
  echo "Script dir: $SCRIPT_DIR"
  echo "Log: $LOG"

  require_root
  require_verris_conf
  # Raport idzie także przy przerwaniu na bramce etapu — czerwony zdejmuje węzeł z puli.
  trap wyslij_raport_onboardu EXIT
  require_scripts
  # shellcheck source=lib/przerwij-po-etapie.sh
  . "$SCRIPT_DIR/lib/przerwij-po-etapie.sh"

  preflight_stack
  # NODE-02 — brak python3/curl zgłaszał [FAIL] i instalacja agenta ruszała
  # mimo to. Preflight jest bramką; weryfikacja na końcu zbiera wszystko naraz.
  przerwij_po_etapie "preflight"
  # Agent przed manifestem: instaluje verris-fetch, którym manifest jest pobierany (podpis control-plane).
  install_task_agent
  pobierz_manifest_stosu
  # PB-30 — bez manifestu profil nie zna wersji stosu (nie ma już własnych domyślnych).
  przerwij_po_etapie "manifest stosu floty"
  run_hosting_profile
  install_default_hosting_page
  verify_live_readiness
  print_final_summary
}

main "$@"

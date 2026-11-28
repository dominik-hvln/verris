#!/usr/bin/env bash
# =============================================================================
# Verris — zastosowanie trybu ModSecurity WAF per konto (B2).
# Uruchamiany przez agenta zadań z payloadem w env:
#   WAF_DA_USER   login DA konta
#   WAF_DOMAIN    domena
#   WAF_MODE      OFF | DETECTION | ON
#
# Mechanizm: zarządzany blok w .htaccess docroot domeny ustawia SecRuleEngine.
# Idempotentny — blok jest wymieniany w całości przy każdym uruchomieniu.
# WAF_HOME i WAF_HEALTH_BASE (katalog domowy kont, adres kontroli strony) dają się podmienić wyłącznie w testach.
# =============================================================================
set -Eeuo pipefail

: "${WAF_DA_USER:?}"; : "${WAF_DOMAIN:?}"; : "${WAF_MODE:?}"
[[ "$WAF_DA_USER" =~ ^[a-z][a-z0-9]{0,15}$ ]] || { echo "[waf-apply] nieprawidłowy login konta"; exit 1; }
[[ "$WAF_DOMAIN" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]] || { echo "[waf-apply] nieprawidłowa domena"; exit 1; }

DOCROOT="${WAF_HOME:-/home}/${WAF_DA_USER}/domains/${WAF_DOMAIN}/public_html"
HTACCESS="${DOCROOT}/.htaccess"
MARK_BEGIN="# >>> verris-waf (zarządzane — nie edytuj) >>>"
MARK_END="# <<< verris-waf <<<"

log() { echo "[waf-apply] $*"; }
[ -d "$DOCROOT" ] || { log "Brak docroot $DOCROOT"; exit 1; }

case "$WAF_MODE" in
  OFF)        ENGINE="Off" ;;
  DETECTION)  ENGINE="DetectionOnly" ;;
  ON)         ENGINE="On" ;;
  *) log "Nieznany tryb WAF_MODE=$WAF_MODE"; exit 1 ;;
esac

# Edycja jako klient: .htaccess leży w katalogu klienta i może być dowiązaniem symbolicznym — root
# dopisujący do niego (albo robiący chown) zmieniłby dowolny plik systemu (np. /etc/passwd).
# Blok wg dokumentacji LiteSpeed („ModSecurity/WAF in LiteSpeed Web Server”): wyłączenie dla domeny
#   <IfModule mod_security.c> SecRuleEngine Off / SecRequestBodyAccess Off </IfModule>
# ON = bez bloku (obowiązuje konfiguracja serwera z CustomBuild). DetectionOnly w .htaccess nie jest
# opisane w dokumentacji LiteSpeed — dyrektywa Apache, weryfikowana na węźle (D3).
# Paczka 137 — węzeł tymczasowo na Apache (beta bez licencji LiteSpeed): Apache z ModSecurity 2 rozpoznaje moduł jako
# `security2_module` (plik mod_security2.c), nie `mod_security.c` — ten sam zestaw także w <IfModule security2_module>.
# ModSecurity 2 przyjmuje dyrektywy z .htaccess tylko, gdy zbudowano go z obsługą .htaccess — inaczej Apache odpowiada 500,
# dlatego niżej kontrola strony i powrót poprzedniego pliku. [do weryfikacji: docs.directadmin.com (ModSecurity
# w CustomBuild dla Apache) / github.com/owasp-modsecurity/ModSecurity wiki (Reference Manual v2, --enable-htaccess-config)]
waf_blok() { # dyrektywy… → blok dla LiteSpeed (mod_security.c) i Apache (security2_module)
  local m d linie=("$MARK_BEGIN")
  for m in mod_security.c security2_module; do
    linie+=("<IfModule $m>")
    for d in "$@"; do linie+=("  $d"); done
    linie+=("</IfModule>")
  done
  linie+=("$MARK_END")
  printf '%s\n' "${linie[@]}"
}
case "$WAF_MODE" in
  OFF)       BLOK="$(waf_blok "SecRuleEngine Off" "SecRequestBodyAccess Off")" ;;
  DETECTION) BLOK="$(waf_blok "SecRuleEngine DetectionOnly")" ;;
  ON)        BLOK="" ;;
esac

# Kontrola strony przed i po zapisie (jak node-htaccess.sh): vhosty DA są przypięte do IP konta.
IP_KONTA="$(sed -n 's/^ip=//p' "/usr/local/directadmin/data/users/$WAF_DA_USER/user.conf" 2>/dev/null | head -1 || true)"
[[ "$IP_KONTA" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || IP_KONTA=127.0.0.1
http_kod() { curl -s --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 20 -H "Host: $WAF_DOMAIN" "${WAF_HEALTH_BASE:-http://$IP_KONTA}/" 2>/dev/null || true; }
TMP="$(mktemp -d)"; chmod 700 "$TMP"
trap 'rm -rf -- "$TMP"' EXIT
runuser -u "$WAF_DA_USER" -- sh -c '[ ! -f "$1" ] || cat -- "$1"' verris "$HTACCESS" > "$TMP/stary" 2>/dev/null || : > "$TMP/stary"
PRZED="$(http_kod)"
runuser -u "$WAF_DA_USER" -- sh -c '
  set -e
  plik="$1"; poczatek="$2"; koniec="$3"; blok="$4"
  umask 022
  touch "$plik"
  tmp="$plik.verris.$$"
  # Poprzedni zarządzany blok (jeśli jest) wypada; reszta pliku zostaje bez zmian.
  awk -v p="$poczatek" -v k="$koniec" "\$0==p{w=1;next} \$0==k{w=0;next} !w" "$plik" > "$tmp"
  [ -z "$blok" ] || printf "%s\n" "$blok" >> "$tmp"
  cat "$tmp" > "$plik"
  rm -f "$tmp"
' verris "$HTACCESS" "$MARK_BEGIN" "$MARK_END" "$BLOK" || { log "Nie udało się zapisać .htaccess"; exit 1; }

PO="$(http_kod)"
if [[ "$PO" =~ ^5 ]] && [[ ! "$PRZED" =~ ^5 ]]; then
  runuser -u "$WAF_DA_USER" -- sh -c 'cat > "$1"' verris "$HTACCESS" < "$TMP/stary" || true
  log "BŁĄD: serwer odrzucił ustawienia WAF w .htaccess (HTTP $PO) — przywróciliśmy poprzedni plik"
  exit 1
fi

echo "[VERRIS_WAF] domain=${WAF_DOMAIN} mode=${WAF_MODE} engine=${ENGINE}"
log "ModSecurity dla ${WAF_DOMAIN}: ${ENGINE}"

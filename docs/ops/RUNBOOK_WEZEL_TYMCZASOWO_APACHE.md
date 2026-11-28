# Węzeł tymczasowo na Apache (bez licencji LiteSpeed) – runbook

Dla: Dominik (panel admina + SSH jako root na węźle). Paczka 137, 29.11.2026.

Stan wyjściowy (28.11.2026): trial LiteSpeed Enterprise wygasł na t1 (d3.hvln.pl nie działa), na t2 wygasa
za ~3 dni. Licencja LiteSpeed dopiero po zamkniętej becie. Do tego czasu węzeł może pracować na **Apache
z CloudLinux mod_lsapi** – PHP z alt-php (PHP Selector), CageFS i limity LVE działają tak samo.
Tryb jest **odwracalny jednym przełączeniem** (karta węzła → „Serwer WWW”).

> Każde polecenie CustomBuild/CloudLinux poniżej jest oznaczone **[do weryfikacji]** – z sesji przygotowującej
> paczkę nie było dostępu do dokumentacji. Przed pierwszym uruchomieniem sprawdź je na
> docs.directadmin.com (CustomBuild: `webserver`, `php1_mode`, `./build apache`, `./build rewrite_confs`)
> i docs.cloudlinux.com (mod_lsapi PRO na DirectAdmin).

## Co się zmienia na Apache

| Działa jak dotąd | Nie działa / inaczej do powrotu na LiteSpeed |
|---|---|
| Strony PHP (alt-php przez mod_lsapi), PHP per domena i katalog (`<IfModule lsapi_module>` w `.htaccess`) | LSCache (wtyczka LiteSpeed Cache nie ma serwera cache) |
| PHP Selector, CageFS, LVE, MySQL Governor | Per-Client Throttling LiteSpeed (ochrona L7 przed zalewem z jednego IP) |
| Ustawienia PHP z panelu (`php_value` także w `<IfModule lsapi_module>`) | HTTP/3 (QUIC) – Apache go nie obsługuje |
| WAF z panelu (`<IfModule security2_module>`; przy 500 plik wraca) | Aplikacje Python: przez Passenger (alt-mod-passenger), nie lswsgi **[do weryfikacji]** |
| Strażnik węzła: pilnuje `httpd`, nie podnosi `lsws`, `--sprawdz` sprawdza Apache | Wykrywanie serii 503 i błędów LVE z logów LiteSpeed (zostają: błędy LVE w jądrze i sondy stron) |
| Aktualizacje (tryb poprawek): `apachectl graceful` zamiast `lswsctrl restart` | Audyt: pozycja LiteSpeed tylko informacyjnie („węzeł tymczasowo na Apache”) |

Pozostałe miejsca, które nadal zakładają LiteSpeed (poza zakresem paczki): `node-live-readiness.sh`
(tylko WARN przy onboardzie), `node-services.sh` (podgląd logu „www” czyta log LiteSpeed),
`node-app-selector.sh` (wymaga `lswsgi`, gdy na dysku zostało `lswsctrl`).

## 1. Kopia przed zmianą (SSH, root na węźle)

```bash
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p /root/verris-przed-apache-$TS
cp -a /usr/local/directadmin/custombuild/options.conf /root/verris-przed-apache-$TS/
cp -a /etc/httpd/conf /root/verris-przed-apache-$TS/httpd-conf
cp -a /usr/local/directadmin/data/templates/custom /root/verris-przed-apache-$TS/da-templates-custom
cp -a /usr/local/lsws/conf /root/verris-przed-apache-$TS/lsws-conf
cp -a /etc/verris-stack.env /root/verris-przed-apache-$TS/
systemctl is-enabled lsws httpd; systemctl cat httpd | head -5
```

Zapisz wynik ostatniej linii: jeśli `httpd.service` wskazuje na LiteSpeed (`lswsctrl` w `ExecStart`),
to jednostka Apache powstanie dopiero po `./build apache` **[do weryfikacji]**.

## 2. Przełącznik w panelu

Admin → Węzły → karta węzła → zakładka **Aktualizacje** → **Serwer WWW** → „Apache – tymczasowo (bez
licencji LiteSpeed)”, zostaw zaznaczone „Od razu zleć profil hostingu z przebudową” → **Zmień serwer WWW**
(okno ze skutkami, wpis w audycie `ADMIN_NODE_WEBSERVER_OVERRIDE_SET`).

Co się dzieje:
- agent zadań w ciągu minuty zapisuje `/etc/verris-stack.env` z `VERRIS_WEBSERVER='apache'` (tylko ten węzeł;
  manifest floty bez zmian),
- profil hostingu (bez `--skip-build`): `build set webserver apache`, `build set php1_mode lsphp`,
  `build clean`, `build php`, `build apache`, `build rewrite_confs`, potem `systemctl disable --now lsws`
  i `systemctl enable --now httpd`. Bez LSCache, Per-Client Throttling i restartów `lswsctrl`.
- Jeśli jednostki `httpd` nie ma (np. profil z `--skip-build`) albo `httpd.service` to alias `lsws`, profil
  zgłasza `[FAIL]` i **nie wyłącza** LiteSpeed.

Postęp: sekcja „Profil hostingu” na tej samej karcie (30–90 min przebudowy).

## 3. Ręcznie (gdy zadanie profilu nie działa) – SSH, root

Sprawdź manifest (musi być `apache`, inaczej agent za minutę nadpisze ustawienia):

```bash
grep VERRIS_WEBSERVER /etc/verris-stack.env
```

Polecenia CustomBuild **[do weryfikacji w docs.directadmin.com przed uruchomieniem]**:

```bash
cd /usr/local/directadmin/custombuild
./build set webserver apache
./build set php1_mode lsphp
./build apache
./build php
./build rewrite_confs
```

```bash
systemctl cat httpd | grep ExecStart
systemctl disable --now lsws
systemctl enable --now httpd
systemctl is-active httpd
apachectl -M 2>/dev/null | grep -Ei 'lsapi|security2'
```

`lsapi_module` musi być na liście (PHP przez mod_lsapi), `security2_module` – jeśli WAF ma działać
**[do weryfikacji: docs.cloudlinux.com → mod_lsapi PRO]**.

## 4. Sprawdzenie stron

```bash
curl -sI https://d3.hvln.pl | head -5
curl -s https://d3.hvln.pl/verris-sprawdz-404-$RANDOM | grep -c verris-error-page
/usr/local/bin/verris-straznik.sh --sprawdz
```

Oczekiwane: `HTTP/1.1 200` (albo 301/302 strony), `1` (strona błędu Verris) i `VERRIS_STRAZNIK_SPRAWDZ=ok`.

PHP per domena – w panelu klienta zmień wersję PHP domeny testowej (np. na 8.3). Zadanie HTACCESS samo
sprawdza plik kontrolny `.php` i cofa `.htaccess`, jeśli serwer nie poda oczekiwanej wersji. Ręcznie:

```bash
grep -A2 'lsapi_module' /home/<konto>/domains/<domena>/public_html/.htaccess
```

Jeśli zmiana wersji per domena się cofa (komunikat w dzienniku zadania `[htaccess] sonda PHP: …`), handler
`application/x-httpd-alt-phpXX` nie jest obsługiwany przez mod_lsapi na tym węźle – sprawdź w dokumentacji
CloudLinux właściwy handler i zgłoś poprawkę `ops/scripts/node-htaccess.sh` **[do weryfikacji]**.

Strażnik i sondy: w ciągu kilku minut karta węzła → Strażnik nie powinna pokazywać zdarzeń `usluga:lsws`.

## 5. POWRÓT na LiteSpeed (po zakupie licencji)

1. Wpisz licencję LiteSpeed (serial) na węźle wg dokumentacji LiteSpeed/DirectAdmin **[do weryfikacji]**.
2. Admin → karta węzła → **Serwer WWW** → „LiteSpeed” (albo „Z manifestu floty”, jeśli flota jest na
   LiteSpeed) → zostaw „Od razu zleć profil hostingu z przebudową” → **Zmień serwer WWW**.
   Profil: `build set webserver litespeed`, `build php`, `build litespeed`, `lswsctrl restart`, LSCache,
   Per-Client Throttling i handlery alt-php w `httpd_config.xml` wracają same.
3. Profil **nie wyłącza** Apache – zrób to ręcznie, jeśli CustomBuild tego nie zrobił **[do weryfikacji]**:

```bash
grep VERRIS_WEBSERVER /etc/verris-stack.env
systemctl disable --now httpd
systemctl enable --now lsws
/usr/local/lsws/bin/lswsctrl status
curl -sI https://d3.hvln.pl | grep -i '^server'
/usr/local/bin/verris-straznik.sh --sprawdz
```

Uwaga: jeśli `httpd.service` po powrocie to alias `lsws` (tak bywa na DirectAdmin z LiteSpeed), nie wyłączaj
`httpd` – sprawdź najpierw `systemctl cat httpd | grep ExecStart`.

4. Bloki `<IfModule lsapi_module>` w `.htaccess` klientów mogą zostać – LiteSpeed ich nie stosuje.

Awaryjnie (przywrócenie konfiguracji z kroku 1):

```bash
cp -a /root/verris-przed-apache-<TS>/options.conf /usr/local/directadmin/custombuild/options.conf
cd /usr/local/directadmin/custombuild
./build litespeed
./build rewrite_confs
```

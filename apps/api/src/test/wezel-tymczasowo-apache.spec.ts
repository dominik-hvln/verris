import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Paczka 137 — węzeł tymczasowo na Apache (beta bez licencji LiteSpeed; VERRIS_WEBSERVER='apache' z manifestu węzła).
 * Skrypty węzła wykonywane naprawdę na atrapach (systemctl, CustomBuild, lswsctrl). Przed paczką profil decydował po
 * istnieniu lswsctrl (zostaje po wygaśnięciu licencji), budował zawsze `litespeed`, a .htaccess miał PHP tylko dla LiteSpeed.
 */
const SKRYPTY = join(import.meta.dirname, '..', '..', '..', '..', 'ops', 'scripts');
const PROFIL = readFileSync(join(SKRYPTY, 'node-hosting-profile.sh'), 'utf8');
// Wszystko przed częścią główną (definicje funkcji i zmiennych) — bez uruchamiania profilu.
const DEFINICJE = PROFIL.slice(0, PROFIL.indexOf('\nrequire_root\n\necho "=== Verris hosting profile ==="'));

function profil(o: { webserver?: string; skipBuild?: boolean; httpd?: boolean; lsws?: boolean; httpdAliasLsws?: boolean; lswsAlias?: string }) {
  const T = mkdtempSync(join(tmpdir(), 'profil-apache-'));
  const bin = join(T, 'bin');
  const da = join(T, 'da');
  const cb = join(da, 'custombuild');
  mkdirSync(bin, { recursive: true });
  mkdirSync(cb, { recursive: true });
  writeFileSync(join(T, 'wywolania'), '');
  writeFileSync(join(cb, 'options.conf'), 'webserver=litespeed\nphp1_release=8.4\nphp1_mode=lsphp\nredis=yes\nexim=yes\ndovecot=yes\n');
  const stub = (sciezka: string, tresc: string) => {
    writeFileSync(sciezka, `#!/bin/bash\necho "$(basename "$0") $*" >> '${T}/wywolania'\n${tresc}\n`);
    chmodSync(sciezka, 0o755);
  };
  stub(join(da, 'directadmin'), 'true');
  stub(join(cb, 'build'), '[ "$1" = set ] && sed -i "s/^$2=.*/$2=$3/" options.conf; true');
  stub(join(bin, 'systemctl'), [
    'case "$1" in',
    // Jak prawdziwy systemctl: wzorzec dopasowuje PEŁNĄ nazwę jednostki ("httpd" nie pasuje do httpd.service).
    `  list-unit-files) case "$2" in httpd.service) ${o.httpd === false ? 'exit 1' : 'echo "httpd.service enabled enabled"'};; lsws.service) ${o.lsws === false ? 'exit 1' : 'echo "lsws.service alias -"'};; *.service) echo "$2 enabled enabled";; *) exit 1;; esac;;`,
    '  is-active) exit 0;;',
    `  show) case "$5" in httpd) ${o.httpdAliasLsws ? 'echo litespeed.service' : 'echo httpd.service'};; lsws) ${o.lswsAlias ? `echo ${o.lswsAlias}` : 'echo lsws.service'};; *) echo "$5.service";; esac;;`,
    'esac',
  ].join('\n'));
  stub(join(bin, 'lswsctrl'), 'true');
  const skrypt = DEFINICJE.replaceAll('/usr/local/directadmin/directadmin', join(da, 'directadmin'))
    .replaceAll('/usr/local/directadmin/custombuild', cb)
    .replaceAll('/usr/local/lsws/bin/lswsctrl', join(bin, 'lswsctrl'))
    .replaceAll('/etc/verris-stack.env', join(T, 'verris-stack.env'));
  writeFileSync(join(T, 'verris-stack.env'), `VERRIS_WEBSERVER='${o.webserver ?? 'litespeed'}'\nVERRIS_PHP1_RELEASE='8.4'\n`);
  // Plik, nie `bash -c`: skrypt ma > 128 KB (limit długości jednego argumentu).
  writeFileSync(join(T, 'profil.sh'), `${skrypt}\nconfigure_directadmin_custombuild\nconfigure_litespeed\nconfigure_litespeed_throttling\n`);
  const r = spawnSync('bash', [join(T, 'profil.sh'), '--yes', ...(o.skipBuild ? ['--skip-build'] : [])], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: T },
    encoding: 'utf8',
  });
  const wyw = readFileSync(join(T, 'wywolania'), 'utf8').split('\n').filter(Boolean);
  return { wyjscie: r.stdout + r.stderr, kod: r.status, wyw, opcje: readFileSync(join(cb, 'options.conf'), 'utf8') };
}

describe('profil węzła – Apache tymczasowo (bez licencji LiteSpeed)', () => {
  it('apache: webserver=apache, php1_mode=lsphp, build apache + rewrite_confs; lsws wyłączony, httpd włączony; bez lswsctrl', () => {
    const p = profil({ webserver: 'apache' });
    expect(p.kod).toBe(0);
    expect(p.opcje).toContain('webserver=apache');
    expect(p.wyw).toContain('build set php1_mode lsphp');
    expect(p.wyw).toEqual(expect.arrayContaining(['build apache', 'build rewrite_confs']));
    expect(p.wyw).not.toContain('build litespeed');
    expect(p.wyw).toEqual(expect.arrayContaining(['systemctl disable --now lsws.service', 'systemctl enable --now httpd']));
    expect(p.wyw.some((w) => w.startsWith('lswsctrl'))).toBe(false);
    expect(p.wyjscie).toContain('LiteSpeed throttling — brak LSWS albo węzeł na Apache');
  });

  it('apache z --skip-build: bez przebudowy; bez jednostki httpd lsws zostaje nietknięty i jest [FAIL]', () => {
    const p = profil({ webserver: 'apache', skipBuild: true, httpd: false });
    expect(p.wyw.some((w) => /^build (apache|php|clean|rewrite_confs|litespeed)$/.test(w))).toBe(false);
    expect(p.wyw.some((w) => w.startsWith('systemctl disable --now'))).toBe(false);
    expect(p.wyjscie).toContain('[FAIL] Apache: brak jednostki httpd');
  });

  it('apache, a httpd.service to alias lsws (Apache niezbudowany): lsws nie jest wyłączany, [FAIL]', () => {
    const p = profil({ webserver: 'apache', skipBuild: true, httpdAliasLsws: true });
    expect(p.wyw.some((w) => w.startsWith('systemctl disable --now'))).toBe(false);
    expect(p.wyjscie).toContain('[FAIL] Apache: httpd.service wskazuje na LiteSpeed (litespeed.service)');
  });

  it('paczka 138 (t1): lsws to alias litespeed.service – wyłączana prawdziwa jednostka, nie nazwa aliasu', () => {
    const p = profil({ webserver: 'apache', lswsAlias: 'litespeed.service' });
    expect(p.wyw).toContain('systemctl disable --now litespeed.service');
    expect(p.wyw).not.toContain('systemctl disable --now lsws');
    expect(p.wyjscie).toContain('LiteSpeed (litespeed.service) zatrzymany i wyłączony');
  });

  it('litespeed (domyślnie): jak dotąd – build litespeed i lswsctrl restart, lsws nie jest wyłączany', () => {
    const p = profil({});
    expect(p.opcje).toContain('webserver=litespeed');
    expect(p.wyw).toContain('build litespeed');
    expect(p.wyw).not.toContain('build apache');
    expect(p.wyw).toContain('lswsctrl restart');
    expect(p.wyw.some((w) => w.startsWith('systemctl disable --now'))).toBe(false);
  });
});

/** Python z node-htaccess.sh (PY='…') — zapis bloku i odczyt ustawień. */
const PY_HTACCESS = /\nPY='\n([\s\S]*?)\n'\n/.exec(readFileSync(join(SKRYPTY, 'node-htaccess.sh'), 'utf8'))![1];

function htaccess(stary: string, env: Record<string, string>) {
  const T = mkdtempSync(join(tmpdir(), 'htaccess-apache-'));
  writeFileSync(join(T, 'stary'), stary);
  const r = spawnSync('python3', ['-I', '-c', PY_HTACCESS, 'nowy', join(T, 'stary'), join(T, 'nowy')], {
    env: { HT_INDEXES: 'default', HT_HSTS: '0', HT_E403: '', HT_E404: '', HT_E500: '', HT_PHP: '', ...env },
    encoding: 'utf8',
  });
  expect(r.status).toBe(0);
  return existsSync(join(T, 'nowy')) ? readFileSync(join(T, 'nowy'), 'utf8') : '';
}
function odczyt(tresc: string) {
  const T = mkdtempSync(join(tmpdir(), 'htaccess-apache-'));
  writeFileSync(join(T, 'plik'), tresc);
  const r = spawnSync('python3', ['-I', '-c', PY_HTACCESS, 'blok', join(T, 'plik')], { encoding: 'utf8' });
  return JSON.parse(Buffer.from(r.stdout.trim(), 'base64').toString('utf8')) as { php: string };
}

describe('.htaccess – PHP katalogu także dla CloudLinux mod_lsapi (Apache)', () => {
  it('zapis: AddHandler alt-php w <IfModule LiteSpeed> i <IfModule lsapi_module>; reszta pliku zostaje', () => {
    const nowy = htaccess('RewriteEngine On\n', { HT_PHP: '83' });
    expect(nowy).toBe(
      '# BEGIN Verris\n# Ustawienia z panelu Verris — zmieniaj je w panelu, nie tutaj.\n' +
        '<IfModule LiteSpeed>\nAddHandler application/x-httpd-alt-php83 .php\n</IfModule>\n' +
        '<IfModule lsapi_module>\nAddHandler application/x-httpd-alt-php83 .php\n</IfModule>\n# END Verris\n\nRewriteEngine On\n',
    );
    expect(odczyt(nowy).php).toBe('83');
  });

  it('zgodność wstecz: plik sprzed paczki (sam blok LiteSpeed) – odczyt i „zachowaj” dają tę samą wersję w obu blokach', () => {
    const stary = '# BEGIN Verris\n<IfModule LiteSpeed>\nAddHandler application/x-httpd-alt-php81 .php\n</IfModule>\n# END Verris\n';
    expect(odczyt(stary).php).toBe('81');
    const nowy = htaccess(stary, { HT_PHP: 'zachowaj', HT_INDEXES: 'off' });
    expect(nowy.match(/AddHandler application\/x-httpd-alt-php81 \.php/g)).toHaveLength(2);
    expect(nowy).toContain('<IfModule lsapi_module>');
    expect(odczyt('# BEGIN Verris\n<IfModule lsapi_module>\nAddHandler application/x-httpd-alt-php82 .php\n</IfModule>\n# END Verris\n').php).toBe('82');
  });
});

/** node-waf-apply.sh na atrapach runuser/curl; katalog kont i adres kontroli podmienione (WAF_HOME, WAF_HEALTH_BASE). */
function waf(tryb: string, o: { stary?: string; kody?: [string, string] } = {}) {
  const T = mkdtempSync(join(tmpdir(), 'waf-apache-'));
  const bin = join(T, 'bin');
  const docroot = join(T, 'home', 'klient', 'domains', 'sklep.pl', 'public_html');
  mkdirSync(bin, { recursive: true });
  mkdirSync(docroot, { recursive: true });
  if (o.stary !== undefined) writeFileSync(join(docroot, '.htaccess'), o.stary);
  const [przed, po] = o.kody ?? ['200', '200'];
  writeFileSync(join(T, 'licznik'), '0');
  // runuser -u <login> -- polecenie… → polecenie… (w teście bez zmiany użytkownika)
  writeFileSync(join(bin, 'runuser'), '#!/bin/bash\nshift 3\nexec "$@"\n');
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/bash\nn=$(cat '${T}/licznik'); echo $((n + 1)) > '${T}/licznik'\n[ "$n" = 0 ] && printf '${przed}' || printf '${po}'\n`,
  );
  for (const b of ['runuser', 'curl']) chmodSync(join(bin, b), 0o755);
  const r = spawnSync('bash', [join(SKRYPTY, 'node-waf-apply.sh')], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      WAF_DA_USER: 'klient',
      WAF_DOMAIN: 'sklep.pl',
      WAF_MODE: tryb,
      WAF_HOME: join(T, 'home'),
      WAF_HEALTH_BASE: 'http://127.0.0.1:9',
    },
    encoding: 'utf8',
  });
  return { kod: r.status, wyjscie: r.stdout + r.stderr, plik: readFileSync(join(docroot, '.htaccess'), 'utf8') };
}

describe('WAF w .htaccess – także Apache z ModSecurity 2 (security2_module)', () => {
  it('OFF: ten sam zestaw dla LiteSpeed (mod_security.c) i Apache (security2_module); reszta pliku zostaje', () => {
    const w = waf('OFF', { stary: 'RewriteEngine On\n' });
    expect(w.kod).toBe(0);
    expect(w.plik).toBe(
      'RewriteEngine On\n# >>> verris-waf (zarządzane — nie edytuj) >>>\n' +
        '<IfModule mod_security.c>\n  SecRuleEngine Off\n  SecRequestBodyAccess Off\n</IfModule>\n' +
        '<IfModule security2_module>\n  SecRuleEngine Off\n  SecRequestBodyAccess Off\n</IfModule>\n# <<< verris-waf <<<\n',
    );
    // ON zdejmuje blok w całości (oba moduły).
    expect(waf('ON', { stary: w.plik }).plik).toBe('RewriteEngine On\n');
  });

  it('serwer odpowiada 500 po zapisie (ModSecurity 2 bez obsługi .htaccess) → poprzedni plik wraca, zadanie z błędem', () => {
    const w = waf('DETECTION', { stary: 'RewriteEngine On\n', kody: ['200', '500'] });
    expect(w.kod).toBe(1);
    expect(w.wyjscie).toContain('[waf-apply] BŁĄD: serwer odrzucił ustawienia WAF w .htaccess (HTTP 500)');
    expect(w.plik).toBe('RewriteEngine On\n');
  });
});

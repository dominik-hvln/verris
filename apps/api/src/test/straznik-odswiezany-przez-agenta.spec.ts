import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { renderVerrisTasksScript } from '../servers/node-tasks-agent.install.js';

/**
 * Paczka 140 — t1 przeszedł na Apache (paczka 137), a strażnik węzła (/usr/local/bin/verris-straznik.sh) został
 * w wersji z instalacji agenta: „--sprawdz” zgłaszał „LiteSpeed nie działa” na działającym węźle. Strażnik
 * odświeżała tylko instalacja agenta z panelu; Onboard LIVE i deploy go nie ruszały. Teraz agent (co minutę)
 * odświeża go najwyżej raz na 10 minut. Fragment agenta uruchamiamy naprawdę w bashu z atrapą verris-fetch.
 */
function fragmentOdswiezania(): string {
  const s = renderVerrisTasksScript();
  const od = s.indexOf('# Paczka 140 — strażnik węzła odświeżany');
  const doo = s.indexOf('task_instance()', od);
  expect(od).toBeGreaterThan(0);
  return s.slice(od, doo);
}

function srodowisko(nowyStraznik: string | null, opcje: { zainstalowany?: boolean; znacznikSwiezy?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'straznik-140-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const straznik = join(dir, 'verris-straznik.sh');
  const znacznik = join(dir, 'odswiezony');
  const wywolania = join(dir, 'wywolania');
  const log = join(dir, 'agent.log');
  if (opcje.zainstalowany !== false) {
    writeFileSync(straznik, '#!/usr/bin/env bash\necho stary\n');
    chmodSync(straznik, 0o755);
  }
  if (opcje.znacznikSwiezy) writeFileSync(znacznik, '');
  const zrodlo = join(dir, 'z-api.sh');
  if (nowyStraznik !== null) writeFileSync(zrodlo, nowyStraznik);
  // Atrapa verris-fetch: zapisuje wywołanie, kopiuje „odpowiedź API” (podpis sprawdza prawdziwy verris-fetch).
  writeFileSync(
    join(bin, 'verris-fetch'),
    `#!/usr/bin/env bash\necho "$1" >> '${wywolania}'\n[ -f '${zrodlo}' ] || exit 1\ncp '${zrodlo}' "$2"\n`,
  );
  chmodSync(join(bin, 'verris-fetch'), 0o755);
  const skrypt = fragmentOdswiezania()
    .replace('STRAZNIK_BIN=/usr/local/bin/verris-straznik.sh', `STRAZNIK_BIN='${straznik}'`)
    .replace('STRAZNIK_ZNACZNIK=/var/run/verris-straznik.odswiezony', `STRAZNIK_ZNACZNIK='${znacznik}'`);
  expect(skrypt).toContain(straznik);
  expect(skrypt).toContain(znacznik);
  const uruchom = () =>
    execFileSync('bash', ['-c', `set -euo pipefail\nLOG='${log}'\n${skrypt}\necho KONIEC`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    });
  const pobrania = () => (existsSync(wywolania) ? readFileSync(wywolania, 'utf8').trim().split('\n') : []);
  return { dir, straznik, znacznik, uruchom, pobrania, sprzataj: () => rmSync(dir, { recursive: true, force: true }) };
}

const NOWY = '#!/usr/bin/env bash\nwww_dziala() { :; }\necho nowy\n';

describe('Paczka 140 – agent odświeża strażnika węzła', () => {
  it('nowa wersja z API podmienia zainstalowanego strażnika (wykonywalny) i zostawia znacznik', () => {
    const e = srodowisko(NOWY);
    try {
      expect(e.uruchom()).toContain('KONIEC');
      expect(readFileSync(e.straznik, 'utf8')).toBe(NOWY);
      expect(statSync(e.straznik).mode & 0o111).not.toBe(0);
      expect(existsSync(`${e.straznik}.tmp`)).toBe(false);
      expect(e.pobrania()).toEqual(['/agent/tasks/straznik/script']);
      expect(existsSync(e.znacznik)).toBe(true);
    } finally {
      e.sprzataj();
    }
  });

  it('w ciągu 10 minut od odświeżenia nie pobiera ponownie; po 10 minutach – tak', () => {
    const e = srodowisko(NOWY, { znacznikSwiezy: true });
    try {
      e.uruchom();
      expect(e.pobrania()).toEqual([]);
      const dawno = new Date(Date.now() - 11 * 60_000);
      utimesSync(e.znacznik, dawno, dawno);
      e.uruchom();
      expect(e.pobrania()).toHaveLength(1);
      expect(readFileSync(e.straznik, 'utf8')).toBe(NOWY);
    } finally {
      e.sprzataj();
    }
  });

  it('błąd składni, brak shebangu albo pusta odpowiedź – zostaje działający strażnik, agent idzie dalej', () => {
    for (const zla of ['#!/usr/bin/env bash\nif then fi (\n', 'echo bez shebangu\n', '']) {
      const e = srodowisko(zla);
      try {
        expect(e.uruchom()).toContain('KONIEC');
        expect(readFileSync(e.straznik, 'utf8')).toContain('echo stary');
        expect(existsSync(`${e.straznik}.tmp`)).toBe(false);
      } finally {
        e.sprzataj();
      }
    }
  });

  it('API niedostępne (verris-fetch ≠ 0) – bez zmian, agent nie kończy się błędem', () => {
    const e = srodowisko(null);
    try {
      expect(e.uruchom()).toContain('KONIEC');
      expect(readFileSync(e.straznik, 'utf8')).toContain('echo stary');
    } finally {
      e.sprzataj();
    }
  });

  it('ta sama treść – plik nie jest podmieniany (bez zbędnego zapisu)', () => {
    const e = srodowisko('#!/usr/bin/env bash\necho stary\n');
    try {
      const przed = statSync(e.straznik).ino;
      e.uruchom();
      expect(statSync(e.straznik).ino).toBe(przed);
    } finally {
      e.sprzataj();
    }
  });

  it('węzeł bez strażnika (starsza instalacja) – agent go nie instaluje (timer zakłada instalacja z panelu)', () => {
    const e = srodowisko(NOWY, { zainstalowany: false });
    try {
      e.uruchom();
      expect(e.pobrania()).toEqual([]);
      expect(existsSync(e.straznik)).toBe(false);
    } finally {
      e.sprzataj();
    }
  });
});

/** Onboard LIVE na t1 (Apache) kończył się ostrzeżeniem „LiteSpeed – sprawdź lswsctrl status”. */
describe('Paczka 140 – gotowość węzła sprawdza serwer WWW z manifestu', () => {
  const OPS = resolve(import.meta.dirname, '../../../../ops/scripts');

  function fragmentWww(): string {
    const s = readFileSync(join(OPS, 'node-live-readiness.sh'), 'utf8');
    const od = s.indexOf('  # Serwer WWW wg manifestu (paczka 140)');
    const doo = s.indexOf('  # Agent (jeśli instalowany)', od);
    expect(od).toBeGreaterThan(0);
    return s.slice(od, doo);
  }

  function uruchom(webserver: string, httpdAktywny: boolean, lsws: 'running' | 'brak') {
    const dir = mkdtempSync(join(tmpdir(), 'gotowosc-140-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(dir, 'stack.env'), `VERRIS_STACK_VERSION='x'\nVERRIS_WEBSERVER='${webserver}'\n`);
      writeFileSync(join(bin, 'systemctl'), `#!/usr/bin/env bash\n[ "$3" = httpd ] && exit ${httpdAktywny ? 0 : 3}\nexit 3\n`);
      chmodSync(join(bin, 'systemctl'), 0o755);
      const lswsctrl = join(dir, 'lswsctrl');
      if (lsws === 'running') {
        writeFileSync(lswsctrl, '#!/usr/bin/env bash\necho "litespeed is running with PID 1."\n');
        chmodSync(lswsctrl, 0o755);
      }
      const skrypt = fragmentWww()
        .replaceAll('/etc/verris-stack.env', join(dir, 'stack.env'))
        .replaceAll('/usr/local/lsws/bin/lswsctrl', lswsctrl);
      return execFileSync(
        'bash',
        ['-c', `log_ok() { echo "[OK] $*"; }\nlog_warn() { echo "[WARN] $*"; }\nlog_fail() { echo "[FAIL] $*"; }\nf() {\n${skrypt}\n}\nf`],
        { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('Apache z manifestu: httpd aktywny = OK, bez ostrzeżenia o LiteSpeedzie', () => {
    const wynik = uruchom('apache', true, 'brak');
    expect(wynik).toContain('[OK] Apache (httpd) aktywny');
    expect(wynik).not.toContain('LiteSpeed —');
  });

  it('Apache z manifestu: httpd nieaktywny = FAIL', () => {
    expect(uruchom('apache', false, 'brak')).toContain('[FAIL] Apache (httpd) nieaktywny');
  });

  it('LiteSpeed z manifestu: dotychczasowe sprawdzenie lswsctrl', () => {
    expect(uruchom('litespeed', false, 'running')).toContain('[OK] LiteSpeed running');
  });
});

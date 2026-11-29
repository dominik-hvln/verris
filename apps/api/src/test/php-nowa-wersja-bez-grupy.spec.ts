import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Paczka 139 — t1 29.11: alt-php86 8.6.0 był już w repo php-els, ale grupy „alt-php86” jeszcze nie było
 * („Module or Group 'alt-php86' is not available”), więc `dnf groupinstall` nic nie instalował, a profil kończył
 * się [FAIL] „brak wersji 8.6”. Teraz: po nieudanym groupinstall pakiety po nazwie; brak samej najnowszej wersji = [WARN].
 */
const PROFIL = readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'ops', 'scripts', 'node-hosting-profile.sh'), 'utf8');
const wycinek = (od: string, doo: string) => PROFIL.slice(PROFIL.indexOf(od), PROFIL.indexOf(doo, PROFIL.indexOf(od)));
const FUNKCJE = wycinek('php_w_selektorze() {', '# Wersje „X.Y” od najnowszej');

function instaluj(o: { grupa: boolean; pakiety: boolean }) {
  const T = mkdtempSync(join(tmpdir(), 'php86-'));
  const bin = join(T, 'bin');
  mkdirSync(bin);
  writeFileSync(join(T, 'selektor'), '8.5 8.5.13 /opt/alt/php85/usr/bin/php-cgi\n');
  writeFileSync(join(T, 'wywolania'), '');
  const stub = (n: string, t: string) => {
    writeFileSync(join(bin, n), `#!/bin/bash\necho "${n} $*" >> '${T}/wywolania'\n${t}\n`);
    chmodSync(join(bin, n), 0o755);
  };
  stub('selectorctl', `cat '${T}/selektor'`);
  stub('dnf', [
    'case "$1" in',
    `  groupinstall) ${o.grupa ? `echo "8.6 8.6.0 /opt/alt/php86/usr/bin/php-cgi" >> '${T}/selektor'; exit 0` : 'echo "Module or Group not available"; exit 1'};;`,
    `  install) ${o.pakiety ? `echo "8.6 8.6.0 /opt/alt/php86/usr/bin/php-cgi" >> '${T}/selektor'; exit 0` : 'exit 1'};;`,
    'esac',
  ].join('\n'));
  const skrypt = `${FUNKCJE.replaceAll('/var/log/verris-alt-php.log', join(T, 'log'))}\nphp_zainstaluj_wersje 8.6 && echo WYNIK=ok || echo WYNIK=brak\n`;
  const r = spawnSync('bash', ['-c', skrypt], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  return { wynik: r.stdout.trim().split('\n').pop(), wyw: readFileSync(join(T, 'wywolania'), 'utf8') };
}

describe('PHP Selector – nowa wersja w repo bez grupy alt-phpXY', () => {
  it('grupa jest: groupinstall wystarcza, bez instalacji pakietów po nazwie', () => {
    const r = instaluj({ grupa: true, pakiety: false });
    expect(r.wynik).toBe('WYNIK=ok');
    expect(r.wyw).toContain('dnf groupinstall -y alt-php86');
    expect(r.wyw).not.toContain('dnf install');
  });

  it('grupy nie ma (t1 29.11): pakiety po nazwie bez devel/debug i wersja trafia do selektora', () => {
    const r = instaluj({ grupa: false, pakiety: true });
    expect(r.wynik).toBe('WYNIK=ok');
    expect(r.wyw).toContain('dnf install -y --skip-broken alt-php86 alt-php86-* -x alt-php86-*devel* -x alt-php86-*debug*');
  });

  it('ani grupy, ani pakietów: wynik „brak”', () => {
    expect(instaluj({ grupa: false, pakiety: false }).wynik).toBe('WYNIK=brak');
  });

  it('brak tylko najnowszej wersji = [WARN], brak starszej = [FAIL]', () => {
    const blok = wycinek('local php_najnowsza php_brak_nowa=""', 'cldiag --check-php-selector');
    expect(blok).toContain('php_najnowsza="${php_wersje%% *}"');
    expect(blok).toMatch(/if \[ "\$v" = "\$php_najnowsza" \]; then php_brak_nowa="\$v"; else php_brak="\$php_brak \$v"; fi/);
    expect(blok).toContain('log_warn "PHP Selector: najnowsza wersja $php_brak_nowa');
  });
});

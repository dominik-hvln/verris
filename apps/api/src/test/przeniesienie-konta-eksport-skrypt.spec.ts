import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Paczka 141 (G-7) — przeniesienie konta na inny węzeł, krok 1 na węźle źródłowym: node-account-restore.sh, OFR_MODE=eksport.
 * Świeża kopia konta (admin-backup DirectAdmina) trafia do magazynu off-site pod bieżącą kopię konta (ten sam układ co
 * node-offsite-backup.sh), poprzednia do <prefiks>-versions/<dzień>, a w logu zostaje VERRIS-OFFSITE-EXPORTED.
 */
const SKRYPT = join(import.meta.dirname, '..', '..', '..', '..', 'ops', 'scripts', 'node-account-restore.sh');

function uruchom(opcje: { kontoJest?: boolean; adminBackupOk?: boolean; rcloneOk?: boolean; env?: Record<string, string> } = {}) {
  const DIR = mkdtempSync(join(tmpdir(), 'eksport-141-'));
  const bin = join(DIR, 'bin');
  const da = join(DIR, 'da');
  const home = join(DIR, 'home');
  mkdirSync(bin);
  mkdirSync(join(da, 'data', 'users'), { recursive: true });
  mkdirSync(join(home, 'admin', 'admin_backups'), { recursive: true });
  if (opcje.kontoJest !== false) {
    mkdirSync(join(da, 'data', 'users', 'rdeetgju'));
    writeFileSync(join(da, 'data', 'users', 'rdeetgju', 'user.conf'), 'creator=admin\nusertype=user\n');
  }
  // Atrapa DirectAdmina: admin-backup zapisuje archiwum w --destination (oficjalne CLI: directadmin admin-backup).
  writeFileSync(
    join(da, 'directadmin'),
    `#!/bin/bash\necho "$@" >> "${DIR}/da.log"\n[ "$1" = admin-backup ] || exit 7\n${opcje.adminBackupOk === false ? 'exit 1' : ''}\nd="\${2#--destination=}"\necho dane > "$d/user.admin.rdeetgju.tar.zst"\n`,
  );
  chmodSync(join(da, 'directadmin'), 0o755);
  writeFileSync(join(DIR, 'verris-backup.conf'), 'RCLONE_REMOTE="verris-crypt:"\nBACKUP_PREFIX="nodes/t1"\n');
  writeFileSync(join(bin, 'rclone'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${DIR}/rclone.log"\n${opcje.rcloneOk === false ? 'exit 5' : 'exit 0'}\n`);
  chmodSync(join(bin, 'rclone'), 0o755);
  const r = spawnSync('bash', [SKRYPT], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      VERRIS_BACKUP_CONF: join(DIR, 'verris-backup.conf'),
      VERRIS_DA_DIR: da,
      VERRIS_HOME: home,
      OFR_MODE: 'eksport',
      OFR_USER: 'rdeetgju',
      ...opcje.env,
    },
    encoding: 'utf8',
  });
  const czytaj = (f: string) => (existsSync(join(DIR, f)) ? readFileSync(join(DIR, f), 'utf8') : '');
  const wynik = {
    kod: r.status,
    wyjscie: r.stdout,
    log: r.stderr,
    rclone: czytaj('rclone.log'),
    da: czytaj('da.log'),
    zostaloArchiwum: existsSync(join(home, 'admin', 'admin_backups', 'user.admin.rdeetgju.tar.zst')),
  };
  rmSync(DIR, { recursive: true, force: true });
  return wynik;
}

describe('Paczka 141 – eksport konta na węźle źródłowym', () => {
  it('admin-backup konta, wysłanie pod bieżącą kopię konta z wersją poprzedniej, znacznik w logu, bez archiwum na dysku', () => {
    const r = uruchom();
    expect(r.log).not.toContain('nieoczekiwany błąd');
    expect(r.kod).toBe(0);
    expect(r.da).toMatch(/^admin-backup --destination=\S+\/admin\/admin_backups --user=rdeetgju$/m);
    expect(r.rclone).toMatch(/^copyto \S+\/user\.admin\.rdeetgju\.tar\.zst verris-crypt:nodes\/t1\/rdeetgju\/backups\/user\.admin\.rdeetgju\.tar\.zst /m);
    expect(r.rclone).toMatch(/--backup-dir verris-crypt:nodes\/t1-versions\/\d{8}/);
    expect(r.wyjscie).toContain('VERRIS-OFFSITE-EXPORTED rdeetgju user.admin.rdeetgju.tar.zst');
    expect(r.zostaloArchiwum).toBe(false);
  });

  it('nieudany admin-backup albo wysłanie – błąd zadania bez znacznika', () => {
    for (const r of [uruchom({ adminBackupOk: false }), uruchom({ rcloneOk: false })]) {
      expect(r.kod).not.toBe(0);
      expect(r.wyjscie).not.toContain('VERRIS-OFFSITE-EXPORTED');
      expect(r.log).toContain('[FAIL]');
      expect(r.zostaloArchiwum).toBe(false);
    }
  });

  it('konta nie ma na węźle – odmowa bez kopii', () => {
    const r = uruchom({ kontoJest: false });
    expect(r.kod).not.toBe(0);
    expect(r.log).toContain('konta rdeetgju nie ma na tym węźle');
    expect(r.da).toBe('');
  });

  it('eksport nie pisze pod prefiks innego węzła (OFR_SOURCE_PREFIX)', () => {
    const r = uruchom({ env: { OFR_SOURCE_PREFIX: 'nodes/t2' } });
    expect(r.kod).not.toBe(0);
    expect(r.rclone).toBe('');
  });
});

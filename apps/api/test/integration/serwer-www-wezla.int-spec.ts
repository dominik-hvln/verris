import { AuditService } from '../../src/common/audit/audit.service.js';
import { StosWezlaService } from '../../src/servers/stos-wezla.service.js';
import { stosJakoEnv } from '../../src/servers/stos-wezla.js';
import { prisma, rozlacz, utworzWezel, wyczyscBaze } from './setup.js';

/**
 * Paczka 137 — serwer WWW per węzeł na Postgresie: kolumna Server.serwerWww (migracja 20261129120000), CHECK na
 * dozwolone wartości, manifest dla węzła (stack-env) i wpis w audycie.
 */
describe('Paczka 137 – serwer WWW węzła (Postgres)', () => {
  beforeEach(wyczyscBaze);
  afterAll(rozlacz);

  it('Apache dla jednego węzła: jego stack-env ma VERRIS_WEBSERVER=apache, drugi węzeł i flota bez zmian', async () => {
    const p = prisma() as never;
    const stos = new StosWezlaService(p, new AuditService(p));
    const admin = await prisma().user.create({ data: { email: `p137-${Date.now()}@test.verris.pl`, passwordHash: 'x', role: 'ADMIN' } });
    const t1 = await utworzWezel({ name: 't1' });
    const t2 = await utworzWezel({ name: 't2' });
    await stos.ustawSerwerWww(t1.id, 'apache', admin.id);
    expect(stosJakoEnv(await stos.pobierzDlaWezla(t1.id))).toContain("VERRIS_WEBSERVER='apache'");
    expect(stosJakoEnv(await stos.pobierzDlaWezla(t2.id))).toContain("VERRIS_WEBSERVER='litespeed'");
    expect((await stos.pobierz()).webserver).toBe('litespeed');
    expect(await prisma().auditLog.count({ where: { action: 'ADMIN_NODE_WEBSERVER_OVERRIDE_SET' } })).toBe(1);
    // Powrót na LiteSpeed jednym przełączeniem.
    await stos.ustawSerwerWww(t1.id, null, admin.id);
    expect(stosJakoEnv(await stos.pobierzDlaWezla(t1.id))).toContain("VERRIS_WEBSERVER='litespeed'");
  });

  it('CHECK w bazie: inna wartość niż apache / litespeed odpada', async () => {
    const w = await utworzWezel();
    await expect(prisma().server.update({ where: { id: w.id }, data: { serwerWww: 'nginx' } })).rejects.toThrow();
  });
});

import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { StosWezlaService } from './stos-wezla.service.js';
import { NodeTasksAgentController } from './node-tasks.agent.controller.js';
import { SerwerWwwDto } from './stos-wezla.admin.controller.js';
import { STOS_WEZLA, manifestDlaWezla, stosJakoEnv, zgodnoscZManifestem } from './stos-wezla.js';
import { NodeAuditService } from './node-audit.service.js';

/**
 * Paczka 137 — serwer WWW per węzeł na czas bety bez licencji LiteSpeed. Manifest stosu był jeden dla floty
 * (GET /agent/tasks/stack-env bez serverId), więc węzeł bez licencji nie mógł przejść na Apache bez zmiany całej floty.
 */
function uslugi(serwery: Record<string, { serwerWww: string | null }>) {
  const update = vi.fn(async ({ where, data }: { where: { id: string }; data: { serwerWww: string | null } }) => {
    serwery[where.id].serwerWww = data.serwerWww;
    return serwery[where.id];
  });
  const prisma = {
    platformSetting: { findUnique: vi.fn().mockResolvedValue(null) },
    server: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (serwery[where.id] ? { id: where.id, ...serwery[where.id] } : null)),
      update,
    },
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const stos = new StosWezlaService(prisma as never, audit as never);
  return { stos, audit, update };
}

const webserver = (env: string) => /^VERRIS_WEBSERVER='([^']*)'$/m.exec(env)?.[1];

describe('Paczka 137 – serwer WWW per węzeł', () => {
  it('manifestDlaWezla: nadpisanie z karty węzła > manifest; puste i śmieci = manifest floty', () => {
    expect(manifestDlaWezla(STOS_WEZLA, 'apache').webserver).toBe('apache');
    expect(manifestDlaWezla({ ...STOS_WEZLA, webserver: 'apache' }, 'litespeed').webserver).toBe('litespeed');
    expect(manifestDlaWezla(STOS_WEZLA, null).webserver).toBe(STOS_WEZLA.webserver);
    expect(manifestDlaWezla(STOS_WEZLA, 'nginx').webserver).toBe(STOS_WEZLA.webserver);
    // Reszta manifestu bez zmian (wersja manifestu też – nadpisanie nie udaje nowej wersji floty).
    expect(manifestDlaWezla(STOS_WEZLA, 'apache').wersja).toBe(STOS_WEZLA.wersja);
  });

  it('GET /agent/tasks/stack-env podaje VERRIS_WEBSERVER według węzła (req.serverId)', async () => {
    const { stos } = uslugi({ t1: { serwerWww: 'apache' }, t2: { serwerWww: null } });
    // Kontroler ma wiele zależności – do tej trasy potrzebny jest tylko manifest.
    const ctrl = Object.create(NodeTasksAgentController.prototype) as NodeTasksAgentController;
    Object.assign(ctrl, { stos });
    expect(webserver(await ctrl.stackEnv({ serverId: 't1' } as never))).toBe('apache');
    expect(webserver(await ctrl.stackEnv({ serverId: 't2' } as never))).toBe('litespeed');
  });

  it('pobierzDlaWezla: nieznany węzeł albo brak id = manifest floty', async () => {
    const { stos } = uslugi({});
    expect((await stos.pobierzDlaWezla('brak')).webserver).toBe('litespeed');
    expect((await stos.pobierzDlaWezla(undefined)).webserver).toBe('litespeed');
    expect(stosJakoEnv(await stos.pobierzDlaWezla('brak'))).toContain("VERRIS_WEBSERVER='litespeed'");
  });

  it('ustawSerwerWww: zapis + audyt; powrót na manifest = null; bez zmiany = bez wpisu w audycie', async () => {
    const serwery = { t1: { serwerWww: null as string | null } };
    const { stos, audit, update } = uslugi(serwery);
    expect(await stos.ustawSerwerWww('t1', 'apache', 'admin')).toEqual({ serwerWww: 'apache', efektywny: 'apache', manifest: 'litespeed' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ADMIN_NODE_WEBSERVER_OVERRIDE_SET', actorUserId: 'admin', details: expect.objectContaining({ z: null, na: 'apache' }) }),
    );
    await stos.ustawSerwerWww('t1', 'apache', 'admin');
    expect(update).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(await stos.ustawSerwerWww('t1', null, 'admin')).toEqual({ serwerWww: null, efektywny: 'litespeed', manifest: 'litespeed' });
    expect(serwery.t1.serwerWww).toBeNull();
    await expect(stos.ustawSerwerWww('t1', 'nginx' as never, 'admin')).rejects.toMatchObject({ status: 400 });
    await expect(stos.ustawSerwerWww('brak', 'apache', 'admin')).rejects.toMatchObject({ status: 404 });
  });

  it('DTO: apache / litespeed / null przechodzą, inne wartości odpadają', () => {
    const bledy = (v: unknown) => validateSync(plainToInstance(SerwerWwwDto, { serwerWww: v })).length;
    expect(bledy('apache')).toBe(0);
    expect(bledy('litespeed')).toBe(0);
    expect(bledy(null)).toBe(0);
    expect(bledy('nginx')).toBeGreaterThan(0);
    expect(bledy(undefined)).toBeGreaterThan(0);
  });

  it('audyt zgodności: węzeł na Apache – LiteSpeed informacyjnie (bez WARN), na LiteSpeed rozjazd wersji nadal WARN', () => {
    const w = { stackVersion: STOS_WEZLA.wersja, dbVersion: '11.4.13', lsVersion: '6.2.1', phpVersion: '8.4.10' };
    const ls = zgodnoscZManifestem({ ...w, serwerWww: 'apache' }).find((p) => p.co === 'LiteSpeed')!;
    expect(ls).toMatchObject({ zgodne: null, faktyczne: '6.2.1' });
    expect(ls.oczekiwane).toContain('Apache');
    expect(zgodnoscZManifestem(w).find((p) => p.co === 'LiteSpeed')!.zgodne).toBe(false);

    const audyt = Object.create(NodeAuditService.prototype) as { checkZgodnoscStosu: (s: unknown, m: unknown) => { status: string; summary: string } };
    const serwer = { stackVersion: w.stackVersion, dbVersion: w.dbVersion, lsVersion: w.lsVersion, phpDefaultVersion: w.phpVersion };
    const naApache = audyt.checkZgodnoscStosu({ ...serwer, serwerWww: 'apache' }, STOS_WEZLA);
    expect(naApache.status).toBe('OK');
    expect(naApache.summary).toContain('tymczasowo na Apache');
    expect(audyt.checkZgodnoscStosu({ ...serwer, serwerWww: null }, STOS_WEZLA).status).toBe('WARN');
  });
});

import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, ProbeKind, ProbeSeverity, ServerStatus } from '@verris/database';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import { StatusService } from './status.service.js';

/**
 * Paczka 137 — „sonda ma zawsze sprawdzać wszystkie serwery, a nie tylko jeden”. Dotąd sondy zakładał wyłącznie
 * admin ręcznie (probes-admin.service.ts), więc „Strony klientów” mierzyły tylko węzły, o których ktoś pamiętał,
 * a klienci węzła bez sondy nie mieli żadnego pomiaru SLA. Teraz każdy węzeł ACTIVE/MAINTENANCE ma jedną
 * automatyczną sondę stron — zakładaną co minutę (więc najpóźniej minutę po akceptacji węzła) i przy starcie API.
 *
 * Cel sondy: ten sam host co sprawdzenie HTTPS w node-stack-readiness.service.ts (resolveProbeHost): nazwa hosta
 * węzła (FQDN — wymagana przy akceptacji, certyfikat nazwy hosta wystawia DirectAdmin w fazie TLS bootstrapu),
 * potem daHost; dla samego adresu IP — HTTP, bo certyfikatu na IP nie ma. Sonda HTTP(S) uznaje za działający każdy
 * kod < 500 (probe-runner.service.ts), więc strona domyślna serwera WWW wystarczy. [do weryfikacji:
 * docs.directadmin.com — certyfikat nazwy hosta serwowany na :443 przez serwer WWW, nie tylko na porcie panelu]
 *
 * Ręczne sondy zostają nietknięte. Sonda automatyczna wyłączona przez admina zostaje wyłączona (świadoma decyzja;
 * do wyciszenia hałasu służy wyciszenie węzła). Po zmianie nazwy hosta stara sonda automatyczna jest wyłączana,
 * nie usuwana — jej incydenty są podstawą rekompensat SLA.
 */
export const ETYKIETA_SONDY_WEZLA = 'Strony klientów (sonda węzła)';

export function celSondyWezla(s: { hostname: string | null; daHost: string | null; ipAddress: string }): {
  kind: ProbeKind;
  target: string;
} | null {
  const fqdn = [s.hostname, s.daHost].map((h) => h?.trim().toLowerCase() ?? '').find((h) => h.includes('.') && !/^[\d.]+$/.test(h));
  if (fqdn) return { kind: ProbeKind.HTTPS, target: `https://${fqdn}/` };
  const ip = s.ipAddress?.trim();
  if (ip) return { kind: ProbeKind.HTTP, target: `http://${ip.includes(':') ? `[${ip}]` : ip}/` };
  return null;
}

@Injectable()
export class SondyWezlowService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SondyWezlowService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly status: StatusService,
  ) {}

  onApplicationBootstrap(): void {
    void this.tick();
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'status:sondy-wezlow' })
  async tick(): Promise<void> {
    try {
      await this.synchronizuj();
    } catch (err) {
      this.logger.error(`Synchronizacja sond węzłów: ${(err as Error).message}`);
    }
  }

  /** @returns liczba założonych sond. Idempotentne — drugi przebieg nic nie zmienia. */
  async synchronizuj(): Promise<{ zalozone: number; wylaczone: number }> {
    const serwery = await this.prisma.server.findMany({
      where: { status: { in: [ServerStatus.ACTIVE, ServerStatus.MAINTENANCE] } },
      select: {
        id: true,
        hostname: true,
        daHost: true,
        ipAddress: true,
        probes: { where: { kind: { in: [ProbeKind.HTTP, ProbeKind.HTTPS] } }, select: { id: true, kind: true, target: true, automatyczna: true, isEnabled: true } },
      },
    });
    let zalozone = 0;
    let wylaczone = 0;
    for (const s of serwery) {
      const cel = celSondyWezla(s);
      if (!cel) continue;
      const zgodna = (p: { kind: ProbeKind; target: string }) => p.kind === cel.kind && p.target === cel.target;

      for (const stara of s.probes.filter((p) => p.automatyczna && p.isEnabled && !zgodna(p))) {
        await this.prisma.serviceProbe.update({ where: { id: stara.id }, data: { isEnabled: false } });
        await this.audit.record({ action: 'PROBE_UPDATED', details: { probeId: stara.id, serverId: s.id, automatyczna: true, powod: 'zmiana-celu', changes: { isEnabled: false } } });
        wylaczone += 1;
      }
      // Sonda o tym samym celu już jest (automatyczna albo ręczna) — węzeł jest mierzony.
      if (s.probes.some(zgodna)) continue;

      try {
        const sonda = await this.prisma.serviceProbe.create({
          data: {
            serverId: s.id,
            kind: cel.kind,
            target: cel.target,
            label: ETYKIETA_SONDY_WEZLA,
            severity: ProbeSeverity.MAJOR,
            isEnabled: true,
            isPublic: true,
            automatyczna: true,
          },
        });
        await this.audit.record({
          action: 'PROBE_CREATED',
          details: { probeId: sonda.id, serverId: s.id, kind: sonda.kind, target: sonda.target, severity: sonda.severity, automatyczna: true },
        });
        zalozone += 1;
      } catch (err) {
        // Drugi proces API założył ją w tej samej chwili — unikat (serverId, kind, target).
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue;
        throw err;
      }
    }
    if (zalozone || wylaczone) {
      this.status.invalidate();
      this.logger.log(`Sondy węzłów: założone ${zalozone}, wyłączone po zmianie celu ${wylaczone}.`);
    }
    return { zalozone, wylaczone };
  }
}

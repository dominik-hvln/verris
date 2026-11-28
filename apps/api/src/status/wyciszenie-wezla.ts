import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { IsISO8601, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { SubscriptionStatus } from '@verris/database';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AdminNodeActions } from '../common/audit/audit.actions.js';
import { StatusService } from './status.service.js';
import { WYCISZENIE_MAKS_DNI } from './wyciszenie.js';

/**
 * Paczka 137 — wyciszenie węzła (np. węzeł testowy bez licencji LiteSpeed w becie).
 *
 * Wyciszony węzeł (do `Server.wyciszonyDo`):
 *  - publiczna strona statusu pokazuje go jako „prace serwisowe”, nie awarię (bez czerwonego stanu i bez zdarzeń),
 *    a próbki z tego czasu nie wchodzą do publicznej historii dostępności;
 *  - incydent sondy nie wysyła webhooków statusu, Grafana (verris_incidents_open, usługi, heartbeat) go pomija;
 *  - alarmy operacyjne zostają jako powiadomienie w panelu admina, bez e-maili i ntfy (AlarmyService);
 *  - SLA NIE jest zawieszane: incydenty dalej się otwierają i liczą do rekompensat klientów tego węzła. §15 ust. 7
 *    Regulaminu wyłącza tylko prace zapowiedziane co najmniej 48 h wcześniej (do 8 h/mies.) — wyciszenie taką
 *    zapowiedzią nie jest. Klient na tym węźle nadal widzi baner o problemie w swoim panelu.
 */

export class WyciszenieWezlaDto {
  /** ISO 8601 — do kiedy; null = wyłącz wyciszenie. */
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  wyciszonyDo!: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  powod?: string;
}

@Injectable()
export class WyciszenieWezlaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly status: StatusService,
  ) {}

  /** Konta na węźle z opłaconą usługą (nie okres próbny, cena > 0) — tym klientom SLA liczy się mimo wyciszenia. */
  async kontaPlacace(serverId: string): Promise<number> {
    return this.prisma.subscription.count({
      where: {
        status: SubscriptionStatus.ACTIVE,
        isTrial: false,
        priceAmount: { gt: 0 },
        account: { is: { serverId } },
      },
    });
  }

  async ustaw(serverId: string, dto: WyciszenieWezlaDto, actorUserId: string, teraz: Date = new Date()) {
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, name: true, wyciszonyDo: true, wyciszeniePowod: true },
    });
    if (!server) throw new NotFoundException('Nie znaleziono węzła.');

    if (dto.wyciszonyDo === null) {
      const updated = await this.prisma.server.update({
        where: { id: serverId },
        data: { wyciszonyDo: null, wyciszeniePowod: null },
        select: { wyciszonyDo: true, wyciszeniePowod: true },
      });
      await this.audit.record({
        action: AdminNodeActions.NODE_UNMUTED,
        actorUserId,
        details: { serverId, poprzednioDo: server.wyciszonyDo?.toISOString() ?? null, poprzedniPowod: server.wyciszeniePowod },
      });
      this.status.invalidate();
      return { ...updated, kontaPlacace: await this.kontaPlacace(serverId) };
    }

    const powod = dto.powod?.trim() ?? '';
    if (powod.length < 3) throw new BadRequestException('Podaj powód wyciszenia – trafi do dziennika.');
    const do_ = new Date(dto.wyciszonyDo);
    if (Number.isNaN(do_.getTime()) || do_.getTime() <= teraz.getTime()) {
      throw new BadRequestException('Data końca wyciszenia musi być w przyszłości.');
    }
    if (do_.getTime() - teraz.getTime() > WYCISZENIE_MAKS_DNI * 86_400_000) {
      throw new BadRequestException(`Wyciszenie najwyżej na ${WYCISZENIE_MAKS_DNI} dni – później można je przedłużyć.`);
    }

    const updated = await this.prisma.server.update({
      where: { id: serverId },
      data: { wyciszonyDo: do_, wyciszeniePowod: powod },
      select: { wyciszonyDo: true, wyciszeniePowod: true },
    });
    const kontaPlacace = await this.kontaPlacace(serverId);
    await this.audit.record({
      action: AdminNodeActions.NODE_MUTED,
      actorUserId,
      details: { serverId, wyciszonyDo: do_.toISOString(), powod, kontaPlacace },
    });
    this.status.invalidate();
    return { ...updated, kontaPlacace };
  }
}

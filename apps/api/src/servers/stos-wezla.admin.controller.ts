import { Body, Controller, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { Role } from '@verris/database';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { StosWezlaService } from './stos-wezla.service.js';
import { NodeTasksService } from './node-tasks.service.js';
import { DOZWOLONE, SERWERY_WWW, type SerwerWww } from './stos-wezla.js';

class ManifestDto {
  @IsIn(DOZWOLONE.daKanal.map((x) => x.v))
  daKanal!: string;

  @IsOptional() @IsString() @MaxLength(40) @Matches(/^[0-9a-fA-F]*$/)
  daCommit!: string;

  @IsIn(DOZWOLONE.php1.map((x) => x.v))
  php1!: string;

  @IsIn(DOZWOLONE.mariadb.map((x) => x.v))
  mariadb!: string;

  @IsIn(DOZWOLONE.litespeedLinia.map((x) => x.v))
  litespeedLinia!: string;
}

/**
 * PB-33 — „Wersje stosu floty”: manifest w panelu (tylko admin) i wyrównanie floty falą
 * (kanarek → reszta po jednym; PHP/LiteSpeed przez CustomBuild, MariaDB krok po kroku z kopią).
 */
@Controller('admin/stack-manifest')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class StosWezlaAdminController {
  constructor(
    private readonly stos: StosWezlaService,
    private readonly tasks: NodeTasksService,
  ) {}

  @Get()
  widok() {
    return this.stos.widok();
  }

  @Put()
  async zapisz(@CurrentUser() u: { userId: string; actorUserId?: string }, @Body() dto: ManifestDto) {
    await this.stos.zapisz({ ...dto, daCommit: dto.daCommit ?? '' }, u.actorUserId ?? u.userId);
    return this.stos.widok();
  }

  @Post('align')
  wyrownaj(@CurrentUser() u: { userId: string; actorUserId?: string }) {
    return this.tasks.queueFleetUpdate(u.actorUserId ?? u.userId, { wyrownaj: true });
  }
}

/** Paczka 137 — `null` = z manifestu floty. */
export class SerwerWwwDto {
  @ValidateIf((_o, v) => v !== null)
  @IsIn(SERWERY_WWW)
  serwerWww!: SerwerWww | null;

  /** Od razu zleć profil hostingu z przebudową CustomBuild (bez tego zmienia się tylko /etc/verris-stack.env). */
  @IsOptional() @IsBoolean()
  uruchomProfil?: boolean;
}

/**
 * Paczka 137 — „Serwer WWW” na karcie węzła: tymczasowy, odwracalny Apache (CloudLinux mod_lsapi) na czas bety
 * bez licencji LiteSpeed. Tylko ADMIN, audyt ADMIN_NODE_WEBSERVER_OVERRIDE_SET.
 * Runbook: docs/ops/RUNBOOK_WEZEL_TYMCZASOWO_APACHE.md.
 */
@Controller('admin/servers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class SerwerWwwWezlaAdminController {
  constructor(
    private readonly stos: StosWezlaService,
    private readonly tasks: NodeTasksService,
  ) {}

  @Get(':id/serwer-www')
  stan(@Param('id') id: string) {
    return this.stos.stanSerwerWww(id);
  }

  @Patch(':id/serwer-www')
  async ustaw(
    @Param('id') id: string,
    @CurrentUser() u: { userId: string; actorUserId?: string },
    @Body() dto: SerwerWwwDto,
  ) {
    const kto = u.actorUserId ?? u.userId;
    const wynik = await this.stos.ustawSerwerWww(id, dto.serwerWww ?? null, kto);
    // Agent pobiera manifest przed pobraniem zadania w tym samym przebiegu, więc profil widzi już nowy VERRIS_WEBSERVER.
    const profil = dto.uruchomProfil ? await this.tasks.queueHostingProfile(id, kto, { skipBuild: false }) : null;
    return { ...wynik, profil };
  }
}

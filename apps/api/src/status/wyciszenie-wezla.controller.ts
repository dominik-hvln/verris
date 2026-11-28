import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common';
import { Role } from '@verris/database';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { WyciszenieWezlaDto, WyciszenieWezlaService } from './wyciszenie-wezla.js';

/** Paczka 137 — wyciszenie węzła z karty węzła w panelu admina (tylko ADMIN, wpis w dzienniku). */
@Controller('admin/status')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class WyciszenieWezlaController {
  constructor(private readonly wyciszenie: WyciszenieWezlaService) {}

  @Put('servers/:id/wyciszenie')
  @HttpCode(200)
  ustaw(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WyciszenieWezlaDto,
    @CurrentUser() actor: { userId: string },
  ) {
    return this.wyciszenie.ustaw(id, dto, actor.userId);
  }
}

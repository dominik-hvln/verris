import { StosWezlaService } from './stos-wezla.service.js';
import { WykresyFlotyService } from './wykresy-floty.js';
import { PrzegladWezlaService } from './przeglad-wezla.service.js';
import { PrognozaWezlaService } from './prognoza-wezla.js';
import { AiModule } from '../ai/ai.module.js';
import { SerwerWwwWezlaAdminController, StosWezlaAdminController } from './stos-wezla.admin.controller.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { FalaTygodniowaScheduler } from './fala-tygodniowa.scheduler.js';
import { SierotyScheduler } from './sieroty.scheduler.js';
import { OnboardAdminController } from './onboard.admin.controller.js';
import { KopieFlotyService } from './kopie-floty.js';
import { AktualizacjeWezlowService } from './aktualizacje-wezlow.service.js';
import { PocztaWezlaAdminController, PocztaWezlaService } from './poczta-wezla.admin.controller.js';
import { BackupOffsiteService } from './backup-offsite.service.js';
import { Module } from '@nestjs/common';
import { ServersService } from './servers.service.js';
import { ServersController } from './servers.controller.js';
import { ServersAdminController } from './servers.admin.controller.js';
import { NodeTasksAgentController } from './node-tasks.agent.controller.js';
import { NodeSecurityAgentController } from './node-security.agent.controller.js';
import { NodeBackupAgentController } from './node-backup.agent.controller.js';
import { BootstrapTokenService } from './bootstrap-token.service.js';
import { BootstrapTokenGuard } from './guards/bootstrap-token.guard.js';
import { ServerIdentityGuard } from './guards/server-identity.guard.js';
import { DirectAdminService } from './directadmin.service.js';
import { NodeTasksService } from './node-tasks.service.js';
import { NodeAuditService } from './node-audit.service.js';
import { NodeStackReadinessService } from './node-stack-readiness.service.js';
import { OvhClient } from './ovh.client.js';
import { AdresTechnicznyService } from './adres-techniczny.service.js';
import { NodeDnsService } from './node-dns.service.js';
import { NodeBootstrapService } from './node-bootstrap.service.js';
import { NodeBootstrapAgentController } from './node-bootstrap.agent.controller.js';
import { NodeBootstrapAdminController } from './node-bootstrap.admin.controller.js';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module.js';

import { KolejkaPocztyWezlaAdminController, KolejkaPocztyWezlaService } from './kolejka-poczty-wezla.admin.controller.js';
import { BlokadyIpWezlaAdminController, BlokadyIpWezlaService } from './blokady-ip-wezla.admin.controller.js';
import { UslugiWezlaAdminController, UslugiWezlaService } from './uslugi-wezla.admin.controller.js';

import { StraznikWezlaAdminController, StraznikWezlaService } from './straznik-wezla.service.js';
@Module({
  imports: [PlatformSettingsModule, NotificationsModule, AiModule],
  controllers: [
    ServersController,
    StraznikWezlaAdminController,
    KolejkaPocztyWezlaAdminController,
    PocztaWezlaAdminController,
    BlokadyIpWezlaAdminController,
    UslugiWezlaAdminController,
    StosWezlaAdminController,
    SerwerWwwWezlaAdminController,
    OnboardAdminController,
    ServersAdminController,
    NodeTasksAgentController,
    NodeSecurityAgentController,
    NodeBackupAgentController,
    NodeBootstrapAgentController,
    NodeBootstrapAdminController,
  ],
  providers: [
    ServersService,
    StraznikWezlaService,
    KolejkaPocztyWezlaService,
    PocztaWezlaService,
    BlokadyIpWezlaService,
    UslugiWezlaService,
    StosWezlaService,
    PrzegladWezlaService,
    WykresyFlotyService,
    PrognozaWezlaService,
    FalaTygodniowaScheduler,
    SierotyScheduler,
    BackupOffsiteService,
    KopieFlotyService,
    AktualizacjeWezlowService,
    NodeTasksService,
    NodeAuditService,
    NodeStackReadinessService,
    BootstrapTokenService,
    BootstrapTokenGuard,
    ServerIdentityGuard,
    DirectAdminService,
    OvhClient,
    NodeDnsService,
    NodeBootstrapService,
    // Paczka 129 – adres techniczny usługi (strefa DNS domeny technicznej).
    AdresTechnicznyService,
  ],
  exports: [
    ServersService,
    BackupOffsiteService,
    BlokadyIpWezlaService,
    UslugiWezlaService,
    DirectAdminService,
    ServerIdentityGuard,
    NodeTasksService,
    NodeAuditService,
    NodeStackReadinessService,
    NodeDnsService,
    AdresTechnicznyService,
  ],
})
export class ServersModule {}

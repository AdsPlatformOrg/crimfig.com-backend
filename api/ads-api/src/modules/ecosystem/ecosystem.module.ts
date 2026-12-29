import { Module } from '@nestjs/common';
import { EcosystemController } from './ecosystem.controller';
import { AdsStaffGrants } from '../security/ads-staff-grants';
import { AdminPlatformMetricsController } from './admin-platform-metrics.controller';
import { AdminPlatformMetricsService } from './admin-platform-metrics.service';
import { AdminEnvKeysController } from './admin-env-keys.controller';
import { AdminEnvKeysService } from './admin-env-keys.service';

@Module({
  controllers: [EcosystemController, AdminPlatformMetricsController, AdminEnvKeysController],
  providers: [AdsStaffGrants, AdminPlatformMetricsService, AdminEnvKeysService],
})
export class EcosystemModule { }

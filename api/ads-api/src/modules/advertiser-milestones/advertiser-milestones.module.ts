import { Global, Module } from '@nestjs/common';
import { AdvertiserMilestonesController } from './advertiser-milestones.controller';
import { AdvertiserMilestonesService } from './advertiser-milestones.service';
import { AdminRewardsControlsController } from './admin-rewards-controls.controller';
import { ProgramControlsService } from './program-controls.service';
import { RewardChangesController } from './reward-changes.controller';
import { RewardChangesService } from './reward-changes.service';
import { DatabaseModule } from '../database/database.module';

@Global()
@Module({
  imports: [DatabaseModule],
  controllers: [AdvertiserMilestonesController, AdminRewardsControlsController, RewardChangesController],
  providers: [AdvertiserMilestonesService, ProgramControlsService, RewardChangesService],
  exports: [AdvertiserMilestonesService, ProgramControlsService],
})
export class AdvertiserMilestonesModule {}

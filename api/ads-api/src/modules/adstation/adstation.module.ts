import { PublisherInventoryModule } from '../publisher-inventory/publisher-inventory.module';
import { Module } from '@nestjs/common';
import { AdstationController, AdminAdstationDirectCampaignController } from './adstation.controller';
import { AdstationService } from './adstation.service';
import { DatabaseModule } from '../database/database.module';
import { PromotersModule } from '../promoters/promoters.module';
import { UploadsModule } from '../uploads/uploads.module';
import { AdstationUploadController } from './adstation-upload.controller';

@Module({
  imports: [DatabaseModule, PromotersModule, PublisherInventoryModule, UploadsModule],
  controllers: [AdstationController, AdstationUploadController, AdminAdstationDirectCampaignController],
  providers: [AdstationService],
  exports: [AdstationService],
})
export class AdstationModule {}

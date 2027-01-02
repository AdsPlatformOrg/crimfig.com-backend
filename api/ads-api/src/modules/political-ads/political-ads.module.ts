import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { PoliticalAdsController, StaffPoliticalNoticeController } from './political-ads.controller';
import { PoliticalAdsService } from './political-ads.service';

@Module({ imports: [DatabaseModule], controllers: [PoliticalAdsController, StaffPoliticalNoticeController], providers: [PoliticalAdsService] })
export class PoliticalAdsModule {}

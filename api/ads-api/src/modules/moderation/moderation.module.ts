import { Module } from '@nestjs/common';
import { ModerationService } from './moderation.service';
import { ModerationController } from './moderation.controller';
import { CategoryChangesService } from './category-changes.service';
import { CategoryChangesController, StaffCategoryChangesController } from './category-changes.controller';
import { AdsStaffGrants } from '../security/ads-staff-grants';

@Module({
  controllers: [ModerationController, CategoryChangesController, StaffCategoryChangesController],
  providers: [ModerationService, CategoryChangesService, AdsStaffGrants],
  exports: [ModerationService],
})
export class ModerationModule {}

import { Module } from '@nestjs/common';
import { ModerationService } from './moderation.service';
import { ModerationController } from './moderation.controller';
import { CategoryChangesService } from './category-changes.service';
import { CategoryChangesController, StaffCategoryChangesController } from './category-changes.controller';
import { SubmissionReviewService } from './submission-review.service';
import { AdsStaffGrants } from '../security/ads-staff-grants';

@Module({
  controllers: [ModerationController, CategoryChangesController, StaffCategoryChangesController],
  providers: [ModerationService, SubmissionReviewService, CategoryChangesService, AdsStaffGrants],
  exports: [ModerationService],
})
export class ModerationModule {}

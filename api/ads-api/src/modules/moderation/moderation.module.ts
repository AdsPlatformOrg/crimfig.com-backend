import { Module } from '@nestjs/common';
import { ModerationService } from './moderation.service';
import { ModerationController } from './moderation.controller';
import { SubmissionReviewService } from './submission-review.service';
import { AdsStaffGrants } from '../security/ads-staff-grants';

@Module({
  controllers: [ModerationController],
  providers: [ModerationService, SubmissionReviewService, AdsStaffGrants],
  exports: [ModerationService],
})
export class ModerationModule {}

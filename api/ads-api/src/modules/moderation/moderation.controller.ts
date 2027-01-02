import { MutationDto } from '../campaigns/campaigns.controller';
import { ArrayMaxSize, IsArray, IsUUID, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { AdsRoles } from '../security/ads-staff-grants';
import { BadRequestException, Controller, Get, Post, Body, Param, Req, UseGuards, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { ModerationService } from './moderation.service';
import { SubmissionReviewService } from './submission-review.service';
import { IsIn, IsOptional, IsString, IsBoolean, MaxLength } from 'class-validator';
import { documentAdsController } from '../../contracts/ads-contract';

export class ReviewDecisionDto extends MutationDto {
  @IsUUID() submissionId:string;
  @IsIn(['approved', 'rejected'])
  decision: 'approved' | 'rejected';

  @IsOptional()
  @IsString()
  reasonCode?: string;

  @IsOptional()
  @IsString()
  note?: string;

  @IsOptional()
  @IsString()
  advertiserNote?: string;

  @IsOptional()
  @IsString()
  internalNote?: string;
}

export class ReviewReasonDto {
  @IsOptional() @IsString() @MaxLength(50) reasonCode?: string;
  @IsOptional() @IsString() @MaxLength(2000) advertiserNote?: string;
}

export class RejectedAdDto extends ReviewReasonDto {
  @IsUUID() id: string;
}

export class SubmissionReviewDto extends MutationDto {
  @IsUUID() submissionId: string;
  @IsArray() @ArrayMaxSize(1000) @IsUUID(undefined, { each: true }) approvedAdIds: string[];
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => RejectedAdDto) rejectedAds: RejectedAdDto[];
  @IsOptional() @ValidateNested() @Type(() => ReviewReasonDto) rejectCampaign?: ReviewReasonDto;
}

export class StopAdDto extends MutationDto {
  @IsString() @MaxLength(50) reasonCode: string;
  @IsOptional() @IsString() @MaxLength(2000) internalNote?: string;
}

export class PoliticalLabelDto {
  @IsIn(['political', 'not_political']) label: 'political' | 'not_political';
  /** The label staff saw. Leave out when there was none. */
  @IsOptional() @IsIn(['political', 'not_political']) expected?: 'political' | 'not_political';
  @IsUUID() requestId: string;
}

export class ModerationClaimDto extends MutationDto {
  @IsUUID() submissionId:string;
  @IsIn(['reviewer','manager']) stage:'reviewer'|'manager';
  @IsOptional() @IsUUID() claimId?:string;
  @IsOptional() @IsString() @MaxLength(2000) reason?:string;
}

export class EmergencyOverrideDto extends MutationDto {
  @IsUUID() submissionId:string;
  @IsIn(['approved', 'rejected'])
  decision: 'approved' | 'rejected';

  @IsString()
  overrideReason: string;
}

export class SuspendPromoterDto {
  @IsBoolean()
  suspend: boolean;

  @IsOptional()
  @IsString()
  reason?: string;
}

@ApiTags('Admin Moderation')
@AdsRoles('ads_admin', 'ads_reviewer', 'ads_manager', 'ads_support', 'super_admin')
@Controller('admin/ads/moderation')
export class ModerationController {
  constructor(private readonly moderationService: ModerationService, private readonly submissionReviews: SubmissionReviewService) {}

  @Get('items/:targetType/:id/claim')
  async getClaim(@Param('targetType') type:string,@Param('id',new ParseUUIDPipe()) id:string,@Query('stage') stage?:string){return {status:'success',data:await this.moderationService.getClaim(type,id,stage)};}

  @AdsRoles('ads_reviewer','ads_manager','ads_admin','super_admin')
  @Post('items/:targetType/:id/claim')
  async acquireClaim(@Param('targetType') type:string,@Param('id',new ParseUUIDPipe()) id:string,@Body() dto:ModerationClaimDto,@Req() req:any){return {status:'success',data:await this.moderationService.mutateClaim(type,id,'acquire',req.user.sub,dto)};}

  @AdsRoles('ads_reviewer','ads_manager','ads_admin','super_admin')
  @Post('items/:targetType/:id/claim/renew')
  async renewClaim(@Param('targetType') type:string,@Param('id',new ParseUUIDPipe()) id:string,@Body() dto:ModerationClaimDto,@Req() req:any){return {status:'success',data:await this.moderationService.mutateClaim(type,id,'renew',req.user.sub,dto)};}

  @AdsRoles('ads_reviewer','ads_manager','ads_admin','super_admin')
  @Post('items/:targetType/:id/claim/release')
  async releaseClaim(@Param('targetType') type:string,@Param('id',new ParseUUIDPipe()) id:string,@Body() dto:ModerationClaimDto,@Req() req:any){return {status:'success',data:await this.moderationService.mutateClaim(type,id,'release',req.user.sub,dto)};}

  @AdsRoles('ads_admin','super_admin')
  @Post('items/:targetType/:id/claim/takeover')
  async takeoverClaim(@Param('targetType') type:string,@Param('id',new ParseUUIDPipe()) id:string,@Body() dto:ModerationClaimDto,@Req() req:any){return {status:'success',data:await this.moderationService.mutateClaim(type,id,'takeover',req.user.sub,dto)};}

  @Get('operations-summary')
  async operationsSummary(@Query('targetType') targetType?:string) {return {status:'success',data:await this.moderationService.operationsSummary(targetType)};}

  @Get('queue')
  @ApiOperation({ summary: 'Get queue of pending campaigns and creatives' })
  async getQueue(@Req() req: any) {
    const stage = req.query?.stage as 'reviewer' | 'manager' | undefined;
    const queue = await this.moderationService.getQueue(stage, req.query?.page === undefined ? 1 : Number(req.query.page));
    return { status: 'success', data: queue };
  }

  @Get('submissions')
  @ApiOperation({ summary: 'Submissions waiting for review, oldest first' })
  async listSubmissions(@Req() req: any, @Query('page') page?: string) {
    return { status: 'success', data: await this.submissionReviews.list(req.user.sub, page === undefined ? 1 : Number(page)) };
  }

  @Get('submissions/:submissionId')
  @ApiOperation({ summary: 'One submission with every ad that is waiting' })
  async submissionReview(@Param('submissionId', new ParseUUIDPipe()) submissionId: string, @Req() req: any) {
    return { status: 'success', data: await this.submissionReviews.detail(submissionId, req.user.sub) };
  }

  @AdsRoles('ads_reviewer', 'ads_manager', 'ads_admin', 'super_admin')
  @Post('campaigns/:id/review')
  @ApiOperation({ summary: 'Decide every waiting item of one submission at once. Saves everything or nothing' })
  async reviewSubmission(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: SubmissionReviewDto, @Req() req: any) {
    return { status: 'success', data: await this.submissionReviews.review(id, req.user.sub, dto) };
  }

  @Get('items/:targetType/:id')
  async itemDetail(@Param('targetType') type:string, @Param('id',new ParseUUIDPipe()) id:string, @Req() req:any, @Query('page') page?:string) {
    return {status:'success',data:await this.moderationService.itemDetail(type,id,req.user.sub,page === undefined ? 1 : Number(page))};
  }

  @Get('campaigns/:id/review-requests/:requestId')
  async reviewReceipt(@Param('id',new ParseUUIDPipe()) id:string, @Param('requestId',new ParseUUIDPipe()) requestId:string, @Req() req:any) {
    return {status:'success',data:await this.moderationService.reviewReceipt(id,requestId,req.user.sub)};
  }

  @Get('campaigns/:id/submission')
  async submissionDetail(@Param('id',new ParseUUIDPipe()) id:string) {return {status:'success',data:await this.moderationService.submissionDetail(id)};}

  @Get('political-ads')
  @ApiOperation({ summary: 'List running ads by political label, reported ads first' })
  async politicalAds(@Query('show') show?: string, @Query('page') page?: string) {
    if (show && !['unchecked', 'political', 'all'].includes(show)) throw new BadRequestException('Choose a listed filter.');
    return { status: 'success', data: await this.moderationService.politicalAds((show || 'unchecked') as 'unchecked', page ? Number(page) : 1) };
  }

  @AdsRoles('ads_reviewer','ads_manager','ads_admin','super_admin')
  @Post('creatives/:id/political-label')
  @ApiOperation({ summary: 'Say whether an ad is political' })
  async labelPoliticalAd(@Param('id',new ParseUUIDPipe()) id:string,@Body() dto:PoliticalLabelDto,@Req() req:any) {
    return { status: 'success', data: await this.moderationService.labelAd(id, req.user.sub, { ...dto, expected: dto.expected ?? null }) };
  }

  @Get('campaigns/:id/approved-ads')
  @ApiOperation({ summary: 'List approved ads with their latest wording change' })
  async approvedAds(@Param('id',new ParseUUIDPipe()) id:string) {return {status:'success',data:await this.moderationService.approvedAds(id)};}

  @AdsRoles('ads_reviewer','ads_manager','ads_admin','super_admin')
  @Post('creatives/:id/stop')
  @ApiOperation({ summary: 'Stop an approved ad. Its owner must replace it, and the replacement is reviewed' })
  async stopApprovedAd(@Param('id',new ParseUUIDPipe()) id:string,@Body() dto:StopAdDto,@Req() req:any) {
    return {status:'success',data:await this.moderationService.stopApprovedAd(id,req.user.sub,dto)};
  }

  @AdsRoles('super_admin')
  @Get('campaigns/:id/change-audit')
  async changeAudit(@Param('id',new ParseUUIDPipe()) id:string,@Query('offset') offset?:string) {return {status:'success',data:await this.moderationService.changeAudit(id, Number(offset)||0)};}

  @AdsRoles('ads_reviewer', 'ads_admin', 'super_admin')
  @Post('creatives/:id/primary-review')
  @ApiOperation({ summary: 'Tier-1 primary review for creative asset' })
  async primaryReviewCreative(
    @Param('id', new ParseUUIDPipe()) creativeId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewCreativePrimary(creativeId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_manager', 'ads_admin', 'super_admin')
  @Post('creatives/:id/manager-approval')
  @ApiOperation({ summary: 'Tier-2 manager approval for creative asset' })
  async managerApprovalCreative(
    @Param('id', new ParseUUIDPipe()) creativeId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewCreativeManager(creativeId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_reviewer', 'ads_admin', 'super_admin')
  @Post('stacks/:id/primary-review')
  @ApiOperation({ summary: 'Tier-1 primary review for ad stack' })
  async primaryReviewStack(
    @Param('id', new ParseUUIDPipe()) stackId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewStackPrimary(stackId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_manager', 'ads_admin', 'super_admin')
  @Post('stacks/:id/manager-approval')
  @ApiOperation({ summary: 'Tier-2 manager approval for ad stack' })
  async managerApprovalStack(
    @Param('id', new ParseUUIDPipe()) stackId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewStackManager(stackId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_reviewer', 'ads_admin', 'super_admin')
  @Post('creatives/:id/decision')
  @ApiOperation({ summary: 'Approve or reject creative asset (Legacy/fallback)' })
  async reviewCreative(
    @Param('id',new ParseUUIDPipe()) creativeId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewCreative(creativeId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_reviewer', 'ads_admin', 'super_admin')
  @Post('campaigns/:id/primary-review')
  @ApiOperation({ summary: 'Tier-1 primary review by ADS ADMIN Reviewer (under_review -> pending_manager_approval | rejected)' })
  async primaryReviewCampaign(
    @Param('id',new ParseUUIDPipe()) campaignId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewCampaignPrimary(campaignId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_manager', 'ads_admin', 'super_admin')
  @Post('campaigns/:id/manager-approval')
  @ApiOperation({ summary: 'Tier-2 manager approval by ADS ADMIN Reviewer Manager (pending_manager_approval -> active | rejected)' })
  async managerApprovalCampaign(
    @Param('id',new ParseUUIDPipe()) campaignId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewCampaignManager(campaignId, {
      ...dto,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('super_admin')
  @Post('campaigns/:id/emergency-override')
  @ApiOperation({ summary: 'Super Admin emergency override with mandatory documented reason and audit trail' })
  async emergencyOverride(
    @Param('id',new ParseUUIDPipe()) campaignId: string,
    @Body() dto: EmergencyOverrideDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.emergencyOverride(campaignId, {
      reviewerId,
      ...dto,
      decision: dto.decision,
      overrideReason: dto.overrideReason,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_reviewer')
  @Post('campaigns/:id/decision')
  @ApiOperation({ summary: 'Legacy campaign review fallback (calls primary review)' })
  async reviewCampaign(
    @Param('id',new ParseUUIDPipe()) campaignId: string,
    @Body() dto: ReviewDecisionDto,
    @Req() req: any,
  ) {
    const reviewerId = req.user.sub;
    const result = await this.moderationService.reviewCampaign(campaignId, {
      ...dto,
      decision: dto.decision,
      reasonCode: dto.reasonCode,
      note: dto.note,
      reviewerId,
    });
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_admin', 'super_admin')
  @Post('promoters/:id/suspend')
  @ApiOperation({ summary: 'Suspend or unsuspend promoter account' })
  async suspendPromoter(
    @Param('id',new ParseUUIDPipe()) promoterId: string,
    @Body() dto: SuspendPromoterDto,
  ) {
    const result = await this.moderationService.setPromoterSuspension(
      promoterId,
      dto.suspend,
      dto.reason,
    );
    return { status: 'success', data: result };
  }
}

documentAdsController(ModerationController);

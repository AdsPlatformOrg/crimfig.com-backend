import { documentAdsController } from '../../contracts/ads-contract';
import { Optional, ServiceUnavailableException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AdsRoles } from '../security/ads-staff-grants';
import { VerificationService } from '../verification/verification.service';
import { AdsOperationsService } from './ads-operations.service';

@ApiTags('Ads Operations')
@Controller()
export class AdsOperationsController {
  constructor(private readonly operations: AdsOperationsService, @Optional() private readonly verification?: VerificationService) {}

  @AdsRoles('ads_admin', 'super_admin')
  @Post(['adstation/admin/websites/:websiteId/suspend', 'admin/ads/websites/:websiteId/suspend'])
  @ApiOperation({ summary: 'Super Admin: Suspend website direct deal serving' })
  async suspendWebsite(
    @Req() req: any,
    @Param('websiteId') websiteId: string,
    @Body() dto: { reason: string },
  ) {
    const result = await this.operations.updateWebsiteAdstationStatus(
      websiteId,
      true,
      dto.reason,
      req.user?.sub,
    );
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_admin', 'super_admin')
  @Post(['adstation/admin/websites/:websiteId/reinstate', 'admin/ads/websites/:websiteId/reinstate'])
  @ApiOperation({
    summary: 'Super Admin: Reinstate website direct deal serving',
  })
  async reinstateWebsite(
    @Req() req: any,
    @Param('websiteId') websiteId: string,
  ) {
    const result = await this.operations.updateWebsiteAdstationStatus(
      websiteId,
      false,
      undefined,
      req.user?.sub,
    );
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Get(['adstation/admin/websites', 'admin/ads/websites'])
  @ApiOperation({ summary: 'Admin: List all registered promoter websites with pagination, search and filters' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'policyStatus', required: false, type: String })
  @ApiQuery({ name: 'verificationStatus', required: false, type: String })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'domain', 'promoter', 'verificationStatus', 'policyStatus', 'paidEligibility', 'slots'] })
  @ApiQuery({ name: 'sortDirection', required: false, enum: ['asc', 'desc'] })
  async adminListWebsites(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
    @Query('policyStatus') policyStatus?: string,
    @Query('verificationStatus') verificationStatus?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortDirection') sortDirection?: string,
  ) {
    return {
      status: 'success',
      data: await this.operations.adminListWebsites(
        Number(page ?? 1),
        Number(pageSize ?? 25),
        search,
        policyStatus,
        verificationStatus,
        sortBy,
        sortDirection,
      ),
    };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Get(['adstation/admin/websites/:websiteId', 'admin/ads/websites/:websiteId'])
  @ApiOperation({ summary: 'Admin: Get full inspection details for a promoter website' })
  async adminGetWebsite(
    @Param('websiteId', new ParseUUIDPipe()) websiteId: string,
  ) {
    return {
      status: 'success',
      data: await this.operations.adminGetWebsite(websiteId),
    };
  }

  @AdsRoles('ads_admin', 'super_admin')
  @Post(['adstation/admin/websites/:websiteId/ownership-retest', 'admin/ads/websites/:websiteId/ownership-retest'])
  @ApiOperation({ summary: 'Admin: Retest a website ownership proof' })
  async retestOwnership(
    @Req() req: { user: { sub: string } },
    @Param('websiteId', new ParseUUIDPipe()) websiteId: string,
    @Body() dto: { method?: unknown },
  ) {
    if (!this.verification) throw new ServiceUnavailableException('Website ownership checks are unavailable');
    const { isVerified, status, errorMessage, website } = await this.verification.retestWebsite(websiteId, dto?.method, req.user.sub);
    return { status: 'success', data: { isVerified, status, errorMessage, checkedAt: website.lastVerificationAttemptAt } };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Post(['adstation/admin/websites/:websiteId/policy', 'admin/ads/websites/:websiteId/policy'])
  @ApiOperation({
    summary: 'Admin: Approve, reject, or set testing policy status on a promoter website',
  })
  async reviewWebsitePolicy(
    @Req() req: any,
    @Param('websiteId', new ParseUUIDPipe()) websiteId: string,
    @Body()
    dto: {
      decision: 'approved' | 'rejected' | 'testing' | 'suspended';
      reason?: string;
      expectedRevision?: number;
    },
  ) {
    const result = await this.operations.reviewWebsitePolicy(
      websiteId,
      dto.decision,
      dto.reason,
      req.user?.sub,
      dto.expectedRevision,
    );
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer', 'ads_manager', 'ads_support')
  @Get('admin/ads/paid-ads-status')
  @ApiOperation({ summary: 'Admin: Whether paid ads can run, checked with Ads and Billing' })
  async paidAdsStatus() {
    return { status: 'success', data: await this.operations.paidAdsStatus() };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Get(['adstation/admin/auction-decisions', 'admin/ads/auction-decisions'])
  @ApiOperation({
    summary: 'Admin: List recent tamper-evident auction decision snapshots with pagination and search',
  })
  async listAuctionDecisions(
    @Query('limit') limit?: number,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('slotTagId') slotTagId?: string,
    @Query('requestId') requestId?: string,
    @Query('search') search?: string,
    @Query('inventoryClass') inventoryClass?: string,
  ) {
    const decisions = await this.operations.listAuctionDecisions({
      limit,
      page,
      pageSize,
      slotTagId,
      requestId,
      search,
      inventoryClass,
    });
    return { status: 'success', data: decisions };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Get(['adstation/admin/auction-decisions/:requestId', 'admin/ads/auction-decisions/:requestId'])
  @ApiOperation({
    summary: 'Admin: Get single tamper-evident auction decision snapshot by requestId',
  })
  async getAuctionDecision(@Param('requestId') requestId: string) {
    const decision = await this.operations.getAuctionDecision(requestId);
    return { status: 'success', data: decision };
  }

  @AdsRoles('ads_admin', 'super_admin')
  @Get('admin/ads/slots/:id/embed')
  @ApiOperation({ summary: 'Admin: Read the ad code of a slot to send to its website' })
  async adminGetSlotEmbed(@Param('id', ParseUUIDPipe) id: string) {
    return { status: 'success', data: await this.operations.adminGetSlotEmbed(id) };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Post(['adstation/admin/slots/:id/check-installation', 'admin/ads/slots/:id/check-installation'])
  @ApiOperation({
    summary: 'Admin: Verify slot installation evidence on promoter website',
  })
  async adminCheckSlotInstallation(@Param('id', ParseUUIDPipe) id: string) {
    const result = await this.operations.adminCheckSlotInstallation(id);
    return { status: 'success', data: result };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Post(['adstation/admin/slots/:id/lifecycle', 'admin/ads/slots/:id/lifecycle'])
  @ApiOperation({
    summary: 'Admin: Transition slot lifecycle status with validation and audit trail',
  })
  async adminUpdateSlotLifecycle(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('targetLifecycle') targetLifecycle: 'active' | 'testing' | 'paused' | 'suspended',
    @Body('reason') reason: string | undefined,
    @Req() req: any,
  ) {
    const result = await this.operations.adminUpdateSlotLifecycle(
      id,
      targetLifecycle,
      reason,
      req.user?.sub,
    );
    return { status: 'success', data: result };
  }
  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer')
  @Post(['adstation/admin/slots/:id/direct-review', 'admin/ads/slots/:id/direct-review'])
  @ApiOperation({
    summary: 'Admin: Approve or reject an AdStation Direct Ad Slot on its current material revision',
  })
  async adminReviewDirectSlot(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('decision') decision: 'approved' | 'rejected',
    @Body('reason') reason: string | undefined,
    @Req() req: any,
  ) {
    const result = await this.operations.adminReviewDirectSlot(
      id,
      decision,
      reason,
      req.user?.sub,
    );
    return { status: 'success', data: result };
  }
}

documentAdsController(AdsOperationsController);

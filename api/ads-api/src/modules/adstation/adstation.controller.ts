import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Query,
  ParseUUIDPipe,
  BadRequestException,
  Body,
  Param,
  Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { AdstationService } from './adstation.service';
import { AdsRoles } from '../security/ads-staff-grants';
import { networkDeliveryModes, type NetworkDeliveryMode } from './network-delivery-mode';
import { PublisherInventoryController } from '../publisher-inventory/publisher-inventory.controller';
export { CreateSlotDto } from '../publisher-inventory/publisher-inventory.controller';
import { PromotersService } from '../promoters/promoters.service';
import { SetupChecksService } from './setup-checks.service';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsString,
  IsIn,
  IsOptional,
  IsInt,
  IsISO8601,
  Min,
  Max,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class UpdateDeliveryPreferenceDto {
  @IsIn(networkDeliveryModes)
  preference: NetworkDeliveryMode;
}

export class CreateDirectDealDto {
  @IsUUID()
  websiteId: string;

  @IsOptional()
  @IsString()
  slotId?: string;

  /** The slots to run in. Leave out both this and slotId to run in every AdStation slot. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  slotIds?: string[];

  @IsString()
  @MaxLength(150)
  clientName: string;

  @IsString()
  @MaxLength(255)
  campaignTitle: string;

  @IsString()
  destinationUrl: string;

  @IsOptional()
  @IsString()
  headline?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsUUID()
  mediaAssetId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  targetImpressions?: number;

  /** Is this ad about an election, a party, a politician or a political cause? */
  @IsOptional()
  @IsBoolean()
  politicalAnswer?: boolean;

  @IsOptional()
  @IsISO8601({ strict: true })
  startsAt?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  endsAt?: string;
}

class UpdateDirectDealDto extends CreateDirectDealDto {
  @IsOptional()
  @IsIn(['active', 'paused', 'archived'])
  status?: 'active' | 'paused' | 'archived';
}

function directDealDates<T extends CreateDirectDealDto>(dto: T) {
  return { ...dto, startsAt: dto.startsAt ? new Date(dto.startsAt) : undefined,
    endsAt: dto.endsAt ? new Date(dto.endsAt) : undefined };
}

class AcceptDirectTermsDto {
  @IsString()
  @MaxLength(32)
  version!: string;
}

@ApiTags('AdStation')
@Controller('adstation')
export class AdstationController extends PublisherInventoryController {
  constructor(
    private readonly adstationService: AdstationService,
    promotersService: PromotersService,
    setupChecks: SetupChecksService,
  ) { super(adstationService, promotersService, setupChecks); }

  @Get('direct-terms')
  async directTerms(@Req() req: any) {
    const promoter = await this.promotersService.getOrCreatePromoter(req.user.sub, 'WEBSITE');
    return { status: 'success', data: await this.adstationService.directTerms(promoter.id) };
  }

  @Post('direct-terms')
  async acceptDirectTerms(@Req() req: any, @Body() dto: AcceptDirectTermsDto) {
    const promoter = await this.promotersService.getOrCreatePromoter(req.user.sub, 'WEBSITE');
    return { status: 'success', data: await this.adstationService.acceptDirectTerms(promoter.id, dto.version) };
  }

  @Post('websites/:websiteId/slots/:slotId/verify-consideration')
  @ApiOperation({ summary: 'Verify consideration slot status' })
  async verifyConsideration(
    @Req() req: any,
    @Param('websiteId') websiteId: string,
    @Param('slotId') slotId: string,
  ) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const result = await this.adstationService.verifyConsiderationSlot(
      promoter.id,
      websiteId,
      slotId,
    );
    return { status: 'success', data: result };
  }

  @Put('websites/:websiteId/delivery-preference')
  @ApiOperation({
    summary: 'Set website Network delivery preference',
  })
  async setDeliveryPreference(
    @Req() req: any,
    @Param('websiteId') websiteId: string,
    @Body() dto: UpdateDeliveryPreferenceDto,
  ) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const result = await this.adstationService.updateDeliveryPreference(
      promoter.id,
      websiteId,
      dto.preference,
    );
    return { status: 'success', data: result };
  }

  @Get('direct-campaigns')
  @ApiOperation({ summary: 'List direct campaigns across promoter websites' })
  async getAllDirectCampaigns(@Req() req: any) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const campaigns = await this.adstationService.getDirectCampaigns(
      promoter.id,
      '',
    );
    return { status: 'success', data: campaigns };
  }

  @Get('websites/:websiteId/direct-campaigns')
  @ApiOperation({ summary: 'List direct campaigns for website' })
  async getDirectCampaigns(
    @Req() req: any,
    @Param('websiteId') websiteId: string,
  ) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const campaigns = await this.adstationService.getDirectCampaigns(
      promoter.id,
      websiteId,
    );
    return { status: 'success', data: campaigns };
  }

  @Post('direct-campaigns')
  @ApiOperation({
    summary: 'Create direct deal campaign (100% revenue to publisher)',
  })
  async createDirectCampaign(@Req() req: any, @Body() dto: CreateDirectDealDto) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const campaign = await this.adstationService.createDirectCampaign(
      promoter.id,
      directDealDates(dto),
    );
    return { status: 'success', data: campaign };
  }

  @Patch('direct-campaigns/:id')
  async updateDirectCampaign(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDirectDealDto) {
    const promoter = await this.promotersService.getOrCreatePromoter(req.user.sub, 'WEBSITE');
    return { status: 'success', data: await this.adstationService.updateDirectCampaign(promoter.id, id, directDealDates(dto)) };
  }

  @Get('websites/:websiteId/analytics')
  async websiteAnalytics(@Req() req: any, @Param('websiteId', ParseUUIDPipe) websiteId: string,
    @Query('from') from?: string, @Query('to') to?: string) {
    const end = to ? new Date(to) : new Date();
    const start = from ? new Date(from) : new Date(end.getTime() - 30 * 86400000);
    if (!(start < end) || end.getTime() - start.getTime() > 90 * 86400000) {
      throw new BadRequestException('Choose a valid reporting period of up to 90 days.');
    }
    const promoter = await this.promotersService.getOrCreatePromoter(req.user.sub, 'WEBSITE');
    return { status: 'success', data: await this.adstationService.websiteAnalytics(promoter.id, websiteId, start, end) };
  }

  @Post('direct-events')
  @ApiOperation({
    summary: 'Record direct deal impression/click event with idempotency',
  })
  async recordDirectEvent(
    @Req() req: any,
    @Body()
    dto: {
      directCampaignId: string;
      websiteId: string;
      slotId?: string;
      eventType: 'impression' | 'viewable_impression' | 'click' | 'hover';
      idempotencyKey: string;
      isViewable?: boolean;
      viewDurationMs?: number;
    },
  ) {
    if (typeof dto.idempotencyKey !== 'string' || dto.idempotencyKey.startsWith('direct:')) {
      throw new BadRequestException('Invalid Direct event key.');
    }
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const result = await this.adstationService.recordDirectEvent({
      ...dto,
      promoterId: promoter.id,
    });
    return { status: 'success', data: result };
  }

  @Post('slots/:slotId/submit-review')
  @ApiOperation({ summary: 'Publish a draft Direct slot. Slots no longer need staff review (kept for released clients)' })
  async submitDirectSlotForReview(@Req() req: any, @Param('slotId') slotId: string) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const result = await this.adstationService.submitDirectSlotForReview(
      promoter.id,
      slotId,
    );
    return { status: 'success', data: result };
  }

  @Get('websites/:websiteId/health')
  @ApiOperation({
    summary: 'Read whether the website may show ads. Changes nothing',
  })
  async getWebsiteHealth(
    @Req() req: any,
    @Param('websiteId') websiteId: string,
  ) {
    const userId = req.user.sub;
    const promoter = await this.promotersService.getOrCreatePromoter(
      userId,
      'WEBSITE',
    );
    const result = await this.adstationService.checkConsiderationSlotHealth(
      websiteId,
      promoter.id,
    );
    return { status: 'success', data: result };
  }

}

@Controller('admin/adstation/direct-campaigns')
export class AdminAdstationDirectCampaignController {
  constructor(private readonly service: AdstationService) {}

  @Get()
  @AdsRoles('ads_admin', 'super_admin')
  async list(@Query('websiteId', new ParseUUIDPipe({ optional: true })) websiteId?: string,
    @Query('status') status?: 'active' | 'paused' | 'archived' | 'draft' | 'completed', @Query('search') search?: string) {
    if (status && !['active', 'paused', 'archived', 'draft', 'completed'].includes(status)) throw new BadRequestException('Invalid Direct deal status.');
    return { status: 'success', data: await this.service.adminDirectCampaigns(websiteId, status, search?.trim().slice(0, 150)) };
  }

  @Post(':id/remove')
  @AdsRoles('ads_admin', 'super_admin')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: any, @Body('reason') reason: string) {
    return { status: 'success', data: await this.service.removeDirectCampaign(id, req.user.sub, reason) };
  }
}

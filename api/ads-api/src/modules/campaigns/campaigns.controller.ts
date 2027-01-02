import { AdsRoles } from '../security/ads-staff-grants';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  ParseUUIDPipe,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiQuery } from "@nestjs/swagger";
import { documentAdsController } from '../../contracts/ads-contract';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsObject,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  IsISO8601,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { CampaignsService } from "./campaigns.service";
import { Public } from "@crimfig/shared";

export class MutationDto {
  @IsInt() @Min(1) expectedRevision: number;
  @IsUUID() requestId: string;
  @IsOptional() @IsISO8601() expectedUpdatedAt?: string;
}
export class LiveCreativeStatusDto extends MutationDto {
  @IsIn(['active','paused','archived']) status: 'active' | 'paused' | 'archived';
  @IsOptional() @IsUUID() adStackId?: string;
}
export class LiveCreativeContentDto extends MutationDto {
  @IsOptional() @IsString() @MaxLength(100) headline?: string;
  @IsOptional() @IsString() @MaxLength(2000) bodyText?: string;
  @IsOptional() @IsString() @MaxLength(50) ctaText?: string;
  @IsOptional() @IsIn(['legacy','dynamic','single','selected']) sizePolicy?: 'legacy' | 'dynamic' | 'single' | 'selected';
  @IsOptional() @IsArray() @ArrayMaxSize(9) @IsString({each:true}) allowedPresetIds?: string[];
}
export class BeginEditDto extends MutationDto { @IsOptional() @IsUUID() submissionId?:string; }
export class SaveCampaignDto extends MutationDto {
  @IsOptional() @IsString() @MaxLength(255) title?:string;
  @IsOptional() @IsString() @MaxLength(5000) description?:string;
  @IsOptional() @IsString() @MaxLength(80) category?:string;
  @IsOptional() @IsArray() @IsIn(['websites','individuals','mobile_apps'],{each:true}) channels?:string[];
  @IsOptional() @IsNumber() @Min(5) budgetUsd?:number;
  @IsOptional() @IsNumber() @Min(1) dailyBudgetUsd?:number|null;
  @IsOptional() @IsInt() @Min(50) costPerImpressionCents?:number;
  @IsOptional() @IsInt() @Min(10) costPerClickCents?:number;
  @IsOptional() @IsIn(['cpm','cpc']) pricingModel?:'cpm'|'cpc';
  @IsOptional() @IsIn(['banner','card','video','interstitial']) format?:'banner'|'card'|'video'|'interstitial';
  @IsOptional() @IsArray() @IsString({each:true}) targetDevices?:string[];
  @IsOptional() @IsObject() schedule?:object;
  @IsOptional() @IsInt() @Min(1) @Max(100) frequencyCapPerDay?:number;
  @IsOptional() @IsIn(['global','targeted']) geoMode?:'global'|'targeted';
  @IsOptional() @IsArray() @IsString({each:true}) locations?:string[];
  @IsOptional() @IsArray() @ArrayMaxSize(30) stacks?:object[];
  @IsOptional() @IsISO8601() endsAt?: string;
  @IsOptional() @IsBoolean() useBonusCredit?: boolean;
}

export class CreateCampaignDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @IsIn(["websites", "individuals", "mobile_apps"], { each: true })
  channels?: string[];

  @IsNumber()
  @Min(5)
  budgetUsd: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  dailyBudgetUsd?: number;

  @IsOptional()
  @IsNumber()
  @Min(50)
  costPerImpressionCents?: number;

  @IsOptional()
  @IsNumber()
  @Min(10)
  costPerClickCents?: number;

  @IsOptional()
  @IsIn(["banner", "card", "video", "interstitial"])
  format?: "banner" | "card" | "video" | "interstitial";

  @IsOptional()
  @IsIn(["cpm", "cpc"])
  pricingModel?: "cpm" | "cpc";

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(250)
  @IsString({ each: true })
  targetCountries?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(250)
  @IsString({ each: true })
  targetStates?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  targetDevices?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(24)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(23, { each: true })
  targetHours?: number[];

  @IsOptional() @IsObject() schedule?: object;
  @IsOptional() @IsUUID() requestId?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  frequencyCapPerDay?: number;

  @IsOptional()
  @IsIn(["global", "targeted"])
  geoMode?: "global" | "targeted";

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  locations?: string[];

  @IsOptional()
  @IsBoolean()
  useBonusCredit?: boolean;
}

export class AddCreativeDto extends MutationDto {
  /** Is this ad about an election, a party, a politician or a political cause? */
  @IsOptional() @IsBoolean() politicalAnswer?:boolean;
  @IsOptional() @IsIn(['legacy','dynamic','single','selected']) sizePolicy?:'legacy'|'dynamic'|'single'|'selected';
  @IsOptional() @IsArray() @ArrayMaxSize(9) @IsString({each:true}) allowedPresetIds?:string[];
  @IsOptional()
  @IsUUID()
  adStackId?: string;

  @IsOptional()
  @IsIn(["text", "image", "video"])
  adType?: "text" | "image" | "video";

  @IsOptional()
  @IsString()
  @MaxLength(100)
  headline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  bodyText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  ctaText?: string;

  @IsString()
  @MaxLength(2048)
  destinationUrl: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  imageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  videoUrl?: string;

  @IsOptional()
  @IsIn(["banner", "card", "video", "interstitial"])
  adFormat?: "banner" | "card" | "video" | "interstitial";

  @IsOptional()
  @IsIn(["image", "gif", "video"])
  mediaFormat?: "image" | "gif" | "video";

  @IsOptional()
  @IsUUID()
  mediaAssetId?: string;
}

export class ReplaceCreativeDto extends MutationDto {
  /** Is this ad about an election, a party, a politician or a political cause? */
  @IsOptional() @IsBoolean() politicalAnswer?:boolean;
  @IsOptional() @IsIn(['legacy','dynamic','single','selected']) sizePolicy?:'legacy'|'dynamic'|'single'|'selected';
  @IsOptional() @IsArray() @ArrayMaxSize(9) @IsString({each:true}) allowedPresetIds?:string[];
  @IsOptional()
  @IsUUID()
  adStackId?: string;

  @IsOptional()
  @IsIn(["text", "image", "video"])
  adType?: "text" | "image" | "video";

  @IsOptional()
  @IsString()
  @MaxLength(100)
  headline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  bodyText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  ctaText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  destinationUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  imageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  videoUrl?: string;

  @IsOptional()
  @IsIn(["banner", "card", "video", "interstitial"])
  adFormat?: "banner" | "card" | "video" | "interstitial";

  @IsOptional()
  @IsIn(["image", "gif", "video"])
  mediaFormat?: "image" | "gif" | "video";

  @IsOptional()
  @IsUUID()
  mediaAssetId?: string;
}

export class CreateStackDto extends MutationDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;
}

export class UpdateStackDto extends MutationDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsIn(["inherit", "global", "targeted"])
  geoMode?: "inherit" | "global" | "targeted";

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  locations?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  targetDevices?: string[] | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(24)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(23, { each: true })
  targetHours?: number[] | null;

  @IsOptional() @IsObject() schedule?: object;
}

@ApiTags("Campaigns")
@Controller("campaigns")
export class CampaignsController {
  @Patch(':id/live-settings')
  async liveSettings(@Param('id',new ParseUUIDPipe()) id:string,@Req() req:any,@Body() dto:SaveCampaignDto) {
    return {status:'success',data:await this.campaignsService.saveCampaign(id,req.user.sub,dto,true)};
  }

  @Patch(':id/ad-stacks/:stackId/live-settings')
  async liveStackSettings(@Param('id',new ParseUUIDPipe()) id:string,@Param('stackId',new ParseUUIDPipe()) stackId:string,@Req() req:any,@Body() dto:UpdateStackDto) {
    return {status:'success',data:await this.campaignsService.updateStack(id,stackId,req.user.sub,dto,dto,true)};
  }

  @Post(':id/ad-stacks/live')
  async liveCreateStack(@Param('id',new ParseUUIDPipe()) id:string,@Req() req:any,@Body() dto:CreateStackDto) {
    return {status:'success',data:await this.campaignsService.createStack(id,req.user.sub,dto.name,dto,true)};
  }

  @Delete(':id/ad-stacks/:stackId/live')
  async liveArchiveStack(@Param('id',new ParseUUIDPipe()) id:string,@Param('stackId',new ParseUUIDPipe()) stackId:string,@Req() req:any,@Body() dto:MutationDto) {
    return {status:'success',data:await this.campaignsService.deleteStack(id,stackId,req.user.sub,dto,true)};
  }

  @Post(':id/creatives/submit-addition')
  async liveCreativeAddition(@Param('id',new ParseUUIDPipe()) id:string,@Req() req:any,@Body() dto:AddCreativeDto) {
    return {status:'success',data:await this.campaignsService.addCreative(id,req.user.sub,dto,dto,true)};
  }

  @Put(':id/creatives/:creativeId/submit-replacement')
  async liveCreativeReplacement(@Param('id',new ParseUUIDPipe()) id:string,@Param('creativeId',new ParseUUIDPipe()) creativeId:string,@Req() req:any,@Body() dto:ReplaceCreativeDto) {
    return {status:'success',data:await this.campaignsService.replaceLiveCreative(id,creativeId,req.user.sub,dto)};
  }

  @Patch(':id/creatives/:creativeId/live-content')
  @ApiOperation({ summary: 'Change the wording, button text or sizes of an approved ad without a review' })
  async liveCreativeContent(@Param('id',new ParseUUIDPipe()) id:string,@Param('creativeId',new ParseUUIDPipe()) creativeId:string,@Req() req:any,@Body() dto:LiveCreativeContentDto) {
    return {status:'success',data:await this.campaignsService.updateLiveCreativeContent(id,creativeId,req.user.sub,dto)};
  }

  @Patch(':id/creatives/:creativeId/status')
  async liveCreativeStatus(@Param('id',new ParseUUIDPipe()) id:string,@Param('creativeId',new ParseUUIDPipe()) creativeId:string,@Req() req:any,@Body() dto:LiveCreativeStatusDto) {
    return {status:'success',data:await this.campaignsService.updateLiveCreativeStatus(id,creativeId,req.user.sub,dto)};
  }
  constructor(private readonly campaignsService: CampaignsService) {}

  @Public()
  @Get("catalog")
  @ApiOperation({
    summary: "Browse active campaigns available for promoters to display",
  })
  @ApiQuery({ name: "category", required: false })
  async getCatalog(@Query("category") category?: string) {
    return {
      status: "success",
      data: await this.campaignsService.getPublicCatalog(category),
    };
  }

  @Get("creation-capabilities")
  @ApiOperation({
    summary: "Server-owned creative capabilities for the campaign wizard",
  })
  getCreationCapabilities() {
    return {
      status: "success",
      data: this.campaignsService.creationCapabilities(),
    };
  }

  @Get()
  @ApiOperation({
    summary: "List advertiser campaigns with optional status filter",
  })
  @ApiQuery({ name: "status", required: false })
  async getAdvertiserCampaigns(
    @Req() req: any,
    @Query("status") status?: string,
  ) {
    return {
      status: "success",
      data: await this.campaignsService.getAdvertiserCampaigns(
        req.user.sub,
        status,
      ),
    };
  }

  @Post()
  @ApiOperation({ summary: "Create new ad campaign with its default ad stack" })
  async createCampaign(@Req() req: any, @Body() dto: CreateCampaignDto) {
    const campaign = await this.campaignsService.createCampaign({
      advertiserId: req.user.sub,
      title: dto.title,
      description: dto.description,
      category: dto.category,
      channels: dto.channels,
      budgetUsd: dto.budgetUsd,
      dailyBudgetUsd: dto.dailyBudgetUsd,
      costPerImpressionCents: dto.costPerImpressionCents,
      costPerClickCents: dto.costPerClickCents,
      pricingModel: dto.pricingModel,
      format: dto.format,
      targetCountries: dto.targetCountries,
      targetStates: dto.targetStates,
      targetDevices: dto.targetDevices,
      targetHours: dto.targetHours,
      schedule: dto.schedule,
      requestId: dto.requestId,
      frequencyCapPerDay: dto.frequencyCapPerDay,
      geoMode: dto.geoMode,
      locations: dto.locations,
    });
    return { status: "success", data: campaign };
  }

  @Get("creation-request/:requestId")
  async findCreationRequest(
    @Param("requestId") requestId: string,
    @Req() req: any,
  ) {
    if (!/^[0-9a-f-]{36}$/i.test(requestId))
      throw new (require("@nestjs/common").BadRequestException)(
        "Invalid request ID.",
      );
    return {
      status: "success",
      data: await this.campaignsService.findCreationRequest(
        req.user.sub,
        requestId,
      ),
    };
  }

  @Get('page')
  @ApiQuery({name:'status',required:false})
  @ApiQuery({name:'page',required:false,type:Number})
  @ApiQuery({name:'pageSize',required:false,type:Number})
  @ApiQuery({name:'search',required:false,type:String})
  @ApiQuery({name:'sort',required:false,enum:['newest','oldest','title','title_desc','status','status_desc','budget','budget_desc','spend','spend_desc','creatives','creatives_desc','views','views_desc','clicks','clicks_desc','ctr','ctr_desc']})
  async campaignPage(@Req() req:any,@Query('status') status?:string,@Query('page') page?:string,@Query('pageSize') pageSize?:string,@Query('search') search?:string,@Query('sort') sort?:string) {
    return {status:'success',data:await this.campaignsService.campaignPage(req.user.sub,status??'all',Number(page??1),Number(pageSize??25),search,sort)};
  }

  @Get(':id/mutations/:requestId')
  async mutationResult(@Param('id',new ParseUUIDPipe()) id:string,@Param('requestId',new ParseUUIDPipe()) requestId:string,@Req() req:any) {
    return {status:'success',data:await this.campaignsService.mutationResult(id,req.user.sub,requestId)};
  }
  @Patch(':id')
  async saveCampaign(@Param('id',new ParseUUIDPipe()) id:string,@Req() req:any,@Body() dto:SaveCampaignDto) {
    return {status:'success',data:await this.campaignsService.saveCampaign(id,req.user.sub,dto)};
  }
  @Post(':id/begin-edit')
  async beginEdit(@Param('id',new ParseUUIDPipe()) id:string,@Req() req:any,@Body() dto:BeginEditDto) {
    return {status:'success',data:await this.campaignsService.beginEdit(id,req.user.sub,dto)};
  }
  @Delete(':id/creatives/:creativeId')
  async deleteCreative(@Param('id',new ParseUUIDPipe()) id:string,@Param('creativeId',new ParseUUIDPipe()) creativeId:string,@Req() req:any,@Body() dto:MutationDto) {
    return {status:'success',data:await this.campaignsService.deleteCreative(id,creativeId,req.user.sub,dto)};
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer', 'ads_manager', 'ads_support')
  @Get('admin/list')
  @ApiOperation({ summary: 'List all campaigns for staff inspection with pagination' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  async staffCampaignPage(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('search') search?: string,
  ) {
    return {
      status: 'success',
      data: await this.campaignsService.staffCampaignPage(
        Number(page ?? 1),
        Number(pageSize ?? 25),
        search,
      ),
    };
  }

  @AdsRoles('ads_admin', 'super_admin', 'ads_reviewer', 'ads_manager', 'ads_support')
  @Get('admin/:id/delivery-readiness')
  async staffDeliveryReadiness(@Param('id', new ParseUUIDPipe()) id: string) {
    return { status: 'success', data: await this.campaignsService.getStaffDeliveryReadiness(id) };
  }

  @Get(':id/delivery-readiness')
  async deliveryReadiness(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: any) {
    return { status: 'success', data: await this.campaignsService.getDeliveryReadiness(id, req.user.sub) };
  }

  @Get(":id")
  @ApiOperation({
    summary: "Get campaign details with ordered ad stacks and creatives",
  })
  async getCampaignDetails(@Param("id", new ParseUUIDPipe()) id: string, @Req() req: any) {
    return {
      status: "success",
      data: await this.campaignsService.getCampaignDetails(id, req.user.sub),
    };
  }

  @Post(":id/ad-stacks")
  @ApiOperation({ summary: "Create an additional ad stack" })
  async createStack(
    @Param("id", new ParseUUIDPipe()) campaignId: string,
    @Req() req: any,
    @Body() dto: CreateStackDto,
  ) {
    return {
      status: "success",
      data: await this.campaignsService.createStack(
        campaignId,
        req.user.sub,
        dto.name,
        dto,
      ),
    };
  }

  @Patch(":id/ad-stacks/:stackId")
  @ApiOperation({
    summary: "Rename a stack or update its non-financial overrides",
  })
  async updateStack(
    @Param("id", new ParseUUIDPipe()) campaignId: string,
    @Param("stackId", new ParseUUIDPipe()) stackId: string,
    @Req() req: any,
    @Body() dto: UpdateStackDto,
  ) {
    return {
      status: "success",
      data: await this.campaignsService.updateStack(
        campaignId,
        stackId,
        req.user.sub,
        {
          name: dto.name,
          geoMode: dto.geoMode,
          locations: dto.locations,
          targetDevices: dto.targetDevices,
          targetHours: dto.targetHours,
          schedule: dto.schedule,
        },
        dto,
      ),
    };
  }

  @Delete(":id/ad-stacks/:stackId")
  @ApiOperation({ summary: "Remove an additional ad stack and its draft ads" })
  async deleteStack(
    @Param("id", new ParseUUIDPipe()) campaignId: string,
    @Param("stackId", new ParseUUIDPipe()) stackId: string,
    @Req() req: any,
    @Body() dto: MutationDto,
  ) {
    return {
      status: "success",
      data: await this.campaignsService.deleteStack(
        campaignId,
        stackId,
        req.user.sub,
        dto,
      ),
    };
  }

  @Post(":id/creatives")
  @ApiOperation({ summary: "Add a typed creative to an ad stack" })
  async addCreative(
    @Param("id", new ParseUUIDPipe()) campaignId: string,
    @Req() req: any,
    @Body() dto: AddCreativeDto,
  ) {
    return {
      status: "success",
      data: await this.campaignsService.addCreative(campaignId, req.user.sub, {
        adStackId: dto.adStackId,
        adType: dto.adType,
        headline: dto.headline,
        bodyText: dto.bodyText,
        ctaText: dto.ctaText,
        destinationUrl: dto.destinationUrl,
        imageUrl: dto.imageUrl,
        videoUrl: dto.videoUrl,
        adFormat: dto.adFormat,
        mediaFormat: dto.mediaFormat,
        mediaAssetId: dto.mediaAssetId,
        sizePolicy:dto.sizePolicy,allowedPresetIds:dto.allowedPresetIds,
      }, dto),
    };
  }

  @Put("creatives/:id/replace")
  @ApiOperation({
    summary: "Replace or update a creative and re-submit it for review",
  })
  async replaceCreative(
    @Param("id", new ParseUUIDPipe()) creativeId: string,
    @Req() req: any,
    @Body() dto: ReplaceCreativeDto,
  ) {
    return {
      status: "success",
      data: await this.campaignsService.replaceCreative(
        creativeId,
        req.user.sub,
        dto,
        dto,
      ),
    };
  }

  @Post(":id/submit-review")
  @ApiOperation({
    summary: "Validate stacks and submit the campaign for moderation review",
  })
  async submitForReview(@Param("id", new ParseUUIDPipe()) id: string, @Req() req: any, @Body() dto:MutationDto) {
    return {
      status: "success",
      data: await this.campaignsService.submitForReview(id, req.user.sub, dto),
    };
  }

  @Put(":id/status")
  @ApiOperation({ summary: "Update campaign status" })
  async updateStatus(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body("status")
    status:
      | "active"
      | "paused"
      | "under_review"
      | "draft"
      | "rejected"
      | "suspended"
      | "trash",
  ) {
    return {
      status: "success",
      data: await this.campaignsService.updateStatus(id, req.user.sub, status),
    };
  }
}

documentAdsController(CampaignsController);

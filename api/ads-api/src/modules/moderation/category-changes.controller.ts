import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { documentAdsController } from '../../contracts/ads-contract';
import { MutationDto } from '../campaigns/campaigns.controller';
import { AdsRoles } from '../security/ads-staff-grants';
import { CategoryChangesService } from './category-changes.service';

export class CategoryChangeDto extends MutationDto {
  @IsString() @MinLength(1) @MaxLength(80) category: string;
}
export class CategoryReviewDto extends MutationDto {
  @IsIn(['primary', 'manager']) stage: 'primary' | 'manager';
  @IsIn(['approved', 'rejected']) decision: 'approved' | 'rejected';
  @IsOptional() @IsString() @MaxLength(50) reasonCode?: string;
  @IsOptional() @IsString() @MaxLength(2000) advertiserNote?: string;
}

@ApiTags('Campaigns')
@Controller('campaigns/:id/category-change')
export class CategoryChangesController {
  constructor(private readonly categoryChanges: CategoryChangesService) {}

  @Get()
  @ApiOperation({ summary: 'Get the category request that is waiting or was turned down' })
  async categoryChange(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: any) {
    return { status: 'success', data: await this.categoryChanges.forOwner(id, req.user.sub) };
  }

  @Post()
  @ApiOperation({ summary: 'Ask for a new category. The campaign keeps its current one until staff approve' })
  async requestCategoryChange(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: CategoryChangeDto, @Req() req: any) {
    return { status: 'success', data: await this.categoryChanges.request(id, req.user.sub, dto.category, dto) };
  }

  @Post('withdraw')
  @ApiOperation({ summary: 'Withdraw a waiting category request, or dismiss one that was turned down' })
  async withdrawCategoryChange(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: MutationDto, @Req() req: any) {
    return { status: 'success', data: await this.categoryChanges.withdraw(id, req.user.sub, dto) };
  }
}

@ApiTags('Admin Moderation')
@AdsRoles('ads_admin', 'ads_reviewer', 'ads_manager', 'ads_support', 'super_admin')
@Controller('admin/ads/moderation/category-changes')
export class StaffCategoryChangesController {
  constructor(private readonly categoryChanges: CategoryChangesService) {}

  @Get()
  @ApiOperation({ summary: 'List category requests waiting for a review' })
  async listCategoryChanges() {
    return { status: 'success', data: await this.categoryChanges.queue() };
  }

  @AdsRoles('ads_reviewer', 'ads_manager', 'ads_admin', 'super_admin')
  @Post(':id/review')
  @ApiOperation({ summary: 'Approve or turn down a category request. The second approval changes the category' })
  async reviewCategoryChange(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: CategoryReviewDto, @Req() req: any) {
    return { status: 'success', data: await this.categoryChanges.review(id, req.user.sub, dto) };
  }
}

documentAdsController(CategoryChangesController);
documentAdsController(StaffCategoryChangesController);

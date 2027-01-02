import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsUUID, Matches, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { AdsRoles } from '../security/ads-staff-grants';
import { documentAdsController } from '../../contracts/ads-contract';
import { PoliticalAdsService } from './political-ads.service';

export class PoliticalChangeDto {
  @IsIn(['website', 'slot']) type: 'website' | 'slot';
  @IsUUID() id: string;
  /** `website` makes a slot follow its website again. */
  @IsIn(['on', 'off', 'website']) value: 'on' | 'off' | 'website';
  /** What the person saw before the change. */
  @IsIn(['on', 'off', 'website']) expected: 'on' | 'off' | 'website';
}
export class PoliticalChangesDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PoliticalChangeDto) changes: PoliticalChangeDto[];
}
export class SponsorAnswerDto { @IsBoolean() political: boolean; }
export class PoliticalNoticeDto { @Matches(/^20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/) startsOn: string; }

@ApiTags('Political ads')
@Controller('publisher/political-ads')
export class PoliticalAdsController {
  constructor(private readonly politicalAds: PoliticalAdsService) {}

  @Get()
  @ApiOperation({ summary: 'Read the political ads setting of every website and slot' })
  async politicalOverview(@Req() req: any) { return { status: 'success', data: await this.politicalAds.overview(req.user.sub) }; }

  @Patch()
  @ApiOperation({ summary: 'Turn political ads on or off for websites and slots' })
  async changePolitical(@Req() req: any, @Body() dto: PoliticalChangesDto) { return { status: 'success', data: await this.politicalAds.change(req.user.sub, dto.changes) }; }

  @Patch('sponsor-ads/:id')
  @ApiOperation({ summary: 'Say whether a sponsor ad is political' })
  async answerSponsorAd(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: SponsorAnswerDto) {
    return { status: 'success', data: await this.politicalAds.answerSponsorAd(req.user.sub, id, dto.political) };
  }

  @Get('recent-ads')
  @ApiOperation({ summary: 'List Ad Network ads shown on your websites in the last 7 days' })
  async recentPoliticalAds(@Req() req: any) { return { status: 'success', data: await this.politicalAds.recentAds(req.user.sub) }; }

  @Post('recent-ads/:id/report')
  @ApiOperation({ summary: 'Report a political ad and stop it on your websites' })
  async reportPoliticalAd(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string) { return { status: 'success', data: await this.politicalAds.report(req.user.sub, id) }; }

  @Post('notice/close')
  @ApiOperation({ summary: 'Close the political ads notice' })
  async closePoliticalNotice(@Req() req: any) { return { status: 'success', data: await this.politicalAds.closeNotice(req.user.sub) }; }
}

@ApiTags('Admin political ads')
@AdsRoles('ads_admin', 'super_admin')
@Controller('admin/ads/political-notice')
export class StaffPoliticalNoticeController {
  constructor(private readonly politicalAds: PoliticalAdsService) {}

  @Get()
  @ApiOperation({ summary: 'See how many publishers have been told about political ads' })
  async politicalNoticeStatus() { return { status: 'success', data: await this.politicalAds.noticeStatus() }; }

  @Post()
  @ApiOperation({ summary: 'Tell every publisher with a website about political ads' })
  async sendPoliticalNotice(@Body() dto: PoliticalNoticeDto) { return { status: 'success', data: await this.politicalAds.sendNotice(dto.startsOn) }; }
}

documentAdsController(PoliticalAdsController);
documentAdsController(StaffPoliticalNoticeController);

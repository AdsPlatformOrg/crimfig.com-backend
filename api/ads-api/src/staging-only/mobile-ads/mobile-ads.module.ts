import { Body, CanActivate, Controller, ExecutionContext, Get, Header, HttpCode, Inject, Injectable, Module, NotFoundException, Post, StreamableFile, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';
import { isStagingEnvironment, Public } from '@crimfig/shared';
import { IsInt, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { sql } from 'drizzle-orm';
import { DATABASE_TOKEN } from '../../modules/database/database.module';
import { MobileAdsService, rowsOf } from './mobile-ads.service';
import { TEST_PICTURE } from './test-picture';

const hidden = () => new NotFoundException('Not found');

/**
 * Everything here answers 404 without the staging mark in the database. On staging, only listed testers get in.
 * Apps do not sign in, so for their public addresses the service checks that the app's owner is a listed tester.
 */
@Injectable()
export class MobileAdsGuard implements CanActivate {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const kind = isStagingEnvironment() ? 'staging' : 'local';
    const [schema] = rowsOf(await this.db.execute(sql`SELECT to_regclass('mobile_ads_staging.environment_mark') IS NOT NULL AS present`));
    if (!schema?.present) throw hidden();
    const marks = rowsOf(await this.db.execute(sql`SELECT kind FROM mobile_ads_staging.environment_mark`));
    if (marks.length !== 1 || marks[0].kind !== kind) throw hidden();
    if (this.reflector.get('crimfig_is_public', context.getHandler())) return true;
    const userId = context.switchToHttp().getRequest().user?.sub;
    if (!userId) throw hidden();
    if (kind === 'local') return true;
    const testers = rowsOf(await this.db.execute(sql`SELECT 1 FROM mobile_ads_staging.testers WHERE user_id = ${userId}::uuid`));
    if (!testers.length) throw hidden();
    return true;
  }
}

/** Unknown details are refused, so an app cannot send an advertising ID or location even by mistake. */
export class AdRequestDto {
  @Matches(/^app_[a-z0-9]{16}$/) slotCode: string;
  @IsString() @MaxLength(150) packageName: string;
  @Matches(/^[0-9a-f]{64}$/) signingKeySha256: string;
  @IsUUID() visitId: string;
  @Matches(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/) kitVersion: string;
}
export class TapDto {
  @IsString() @MaxLength(100) token: string;
  @IsUUID() visitId: string;
}
export class ViewDto extends TapDto {
  @IsInt() @Min(0) @Max(3_600_000) visibleMs: number;
  @IsInt() @Min(0) @Max(100) shownPercent: number;
}

@ApiExcludeController()
@Controller('mobile-ads')
@UseGuards(MobileAdsGuard)
export class MobileAdsController {
  constructor(private readonly ads: MobileAdsService) {}

  @Get('status') status() { return { status: 'success', data: { ready: true } }; }

  @Public() @Post('ad') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async ad(@Body() dto: AdRequestDto) { return { status: 'success', data: await this.ads.ad(dto) }; }

  @Public() @Post('view') @HttpCode(200)
  async view(@Body() dto: ViewDto) { return { status: 'success', data: await this.ads.view(dto) }; }

  @Public() @Post('tap') @HttpCode(200)
  async tap(@Body() dto: TapDto) { return { status: 'success', data: await this.ads.tap(dto) }; }

  @Public() @Get('picture')
  picture() { return new StreamableFile(TEST_PICTURE, { type: 'image/png' }); }
}

@Module({ controllers: [MobileAdsController], providers: [MobileAdsGuard, MobileAdsService] })
export class MobileAdsModule {}

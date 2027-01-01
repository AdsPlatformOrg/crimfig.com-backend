import { CanActivate, Controller, ExecutionContext, Get, Inject, Injectable, Module, NotFoundException, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { isStagingEnvironment } from '@crimfig/shared';
import { sql } from 'drizzle-orm';
import { DATABASE_TOKEN } from '../../modules/database/database.module';

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const hidden = () => new NotFoundException('Not found');

/** Everything here answers 404 without the staging mark in the database. On staging, only listed testers get in. */
@Injectable()
export class MobileAdsGuard implements CanActivate {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const kind = isStagingEnvironment() ? 'staging' : 'local';
    const [schema] = rowsOf(await this.db.execute(sql`SELECT to_regclass('mobile_ads_staging.environment_mark') IS NOT NULL AS present`));
    if (!schema?.present) throw hidden();
    const marks = rowsOf(await this.db.execute(sql`SELECT kind FROM mobile_ads_staging.environment_mark`));
    if (marks.length !== 1 || marks[0].kind !== kind) throw hidden();
    const userId = context.switchToHttp().getRequest().user?.sub;
    if (!userId) throw hidden();
    if (kind === 'local') return true;
    const testers = rowsOf(await this.db.execute(sql`SELECT 1 FROM mobile_ads_staging.testers WHERE user_id = ${userId}::uuid`));
    if (!testers.length) throw hidden();
    return true;
  }
}

/** Phase 1: one empty address that proves the lock. */
@ApiExcludeController()
@Controller('mobile-ads')
@UseGuards(MobileAdsGuard)
export class MobileAdsController {
  @Get('status')
  status() {
    return { status: 'success', data: { ready: true } };
  }
}

@Module({ controllers: [MobileAdsController], providers: [MobileAdsGuard] })
export class MobileAdsModule {}

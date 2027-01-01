import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { isStagingEnvironment } from '@crimfig/shared';
import { sql } from 'drizzle-orm';
import { DATABASE_TOKEN } from '../../modules/database/database.module';

export const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** Half the ad for one second, the same rule as website ads. */
export const VIEW_RULE = { visibleMs: 1000, shownPercent: 50 };
/** The same 15 minutes, plus one for slow networks, as website ads. */
const VIEW_MINUTES = 16;
const TAP_TARGET = 'https://crimfig.com';

export interface AdRequest { slotCode: string; packageName: string; signingKeySha256: string; visitId: string; kitVersion: string }
export interface ViewReport { token: string; visitId: string; visibleMs: number; shownPercent: number }
export type NotCounted = 'bad_code' | 'other_visit' | 'not_seen_long_enough' | 'too_late' | 'repeated' | 'not_viewed_yet';
export interface Counted { counted: boolean; reason: NotCounted | null; earnsMoney: false }

const result = (reason: NotCounted | null = null): Counted => ({ counted: reason === null, reason, earnsMoney: false });

/** Test ads for apps. It never touches campaigns, budgets, earnings or Billing (PLAN-0221). */
@Injectable()
export class MobileAdsService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: any) {}

  /** A different prefix is signed in, so website ad codes and app test codes can never stand in for each other. */
  private signature(id: string): string {
    const key = process.env.ADS_IMPRESSION_SIGNING_KEY;
    if (!key || Buffer.byteLength(key) < 32) throw new ServiceUnavailableException('Ad signing is not set up');
    return createHmac('sha256', key).update(`mobile-test:${id}`).digest('base64url');
  }

  private readToken(token: string): string | null {
    const match = /^mtest_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token);
    return match && timingSafeEqual(Buffer.from(match[2]), Buffer.from(this.signature(match[1]))) ? match[1] : null;
  }

  /** The package name and key are only the app's own claim until the Google Play check exists (phase 4). */
  async ad(request: AdRequest) {
    const [slot] = rowsOf(await this.db.execute(sql`
      SELECT s.id, s.paused OR a.paused AS paused,
        a.package_name = ${request.packageName} AND a.signing_key_sha256 = ${request.signingKeySha256} AS matches,
        EXISTS (SELECT 1 FROM mobile_ads_staging.testers t WHERE t.user_id = a.owner_user_id) AS tester
      FROM mobile_ads_staging.slots s JOIN mobile_ads_staging.apps a ON a.id = s.app_id WHERE s.code = ${request.slotCode}`));
    const none = (reason: string) => ({ ad: null, reason });
    if (!slot || (isStagingEnvironment() && !slot.tester)) return none('unknown_slot');
    if (!slot.matches) return none('wrong_app');
    if (slot.paused) return none('paused');
    const id = randomUUID(), token = `mtest_${id}.${this.signature(id)}`;
    await this.db.execute(sql`INSERT INTO mobile_ads_staging.test_ads(id, slot_id, visit_id, kit_version)
      VALUES (${id}, ${slot.id}, ${request.visitId}, ${request.kitVersion})`);
    return { ad: { token, label: 'Test ad', width: 320, height: 50, picture: '/api/v1/mobile-ads/picture',
      description: 'Your ad could be here. A made-up CrimFig ad for testing.', viewRule: VIEW_RULE }, reason: null };
  }

  async view(report: ViewReport): Promise<Counted> {
    const id = this.readToken(report.token);
    if (!id) return result('bad_code');
    const enough = report.visibleMs >= VIEW_RULE.visibleMs && report.shownPercent >= VIEW_RULE.shownPercent;
    // One statement decides and saves, so two reports at the same moment cannot both count.
    const saved = enough ? rowsOf(await this.db.execute(sql`UPDATE mobile_ads_staging.test_ads SET viewed_at = clock_timestamp()
      WHERE id = ${id} AND visit_id = ${report.visitId} AND viewed_at IS NULL
        AND clock_timestamp() BETWEEN served_at + make_interval(secs => ${VIEW_RULE.visibleMs / 1000}) AND served_at + make_interval(mins => ${VIEW_MINUTES})
      RETURNING id`)) : [];
    if (saved.length) return result();
    const [ad] = rowsOf(await this.db.execute(sql`SELECT visit_id, viewed_at,
      clock_timestamp() > served_at + make_interval(mins => ${VIEW_MINUTES}) AS late FROM mobile_ads_staging.test_ads WHERE id = ${id}`));
    if (!ad) return result('bad_code');
    if (ad.visit_id !== report.visitId) return result('other_visit');
    if (ad.viewed_at) return result('repeated');
    return result(ad.late ? 'too_late' : 'not_seen_long_enough');
  }

  /** A genuine ad still opens on a second tap, but only the first one after a counted view counts. */
  async tap(report: { token: string; visitId: string }): Promise<Counted & { open: string | null }> {
    const id = this.readToken(report.token);
    if (!id) return { ...result('bad_code'), open: null };
    const saved = rowsOf(await this.db.execute(sql`UPDATE mobile_ads_staging.test_ads SET tapped_at = clock_timestamp()
      WHERE id = ${id} AND visit_id = ${report.visitId} AND viewed_at IS NOT NULL AND tapped_at IS NULL
        AND clock_timestamp() <= served_at + make_interval(mins => ${VIEW_MINUTES}) RETURNING id`));
    if (saved.length) return { ...result(), open: TAP_TARGET };
    const [ad] = rowsOf(await this.db.execute(sql`SELECT visit_id, viewed_at, tapped_at FROM mobile_ads_staging.test_ads WHERE id = ${id}`));
    if (!ad) return { ...result('bad_code'), open: null };
    if (ad.visit_id !== report.visitId) return { ...result('other_visit'), open: null };
    return { ...result(!ad.viewed_at ? 'not_viewed_yet' : ad.tapped_at ? 'repeated' : 'too_late'), open: TAP_TARGET };
  }
}

import { sql, type SQL } from 'drizzle-orm';
import { BadRequestException } from '@nestjs/common';
import { adsCreatives, adstationDirectCampaigns } from '@crimfig/database/schema';

/** PLAN-0237 Release A. Political ads cannot run anywhere yet: Release B opens them with its own checks. */
export const POLITICAL_NOT_OPEN = 'Political ads are not open yet.';
export type PoliticalLabel = 'political' | 'not_political';

/** A slot's own choice wins. Otherwise it follows its website. */
export function showsPoliticalAds(slot: { politicalAdsEnabled?: boolean | null }, website: { politicalAdsEnabled?: boolean }) {
  return slot.politicalAdsEnabled ?? website.politicalAdsEnabled ?? true;
}

/** Where the choice is off, only ads staff labelled "not political" may show. An ad this publisher reported waits for staff. */
export function networkAdAllowed(showPolitical: boolean, promoterId: string): SQL {
  const label = showPolitical ? sql`${adsCreatives.politicalLabel} IS DISTINCT FROM 'political'` : sql`${adsCreatives.politicalLabel} = 'not_political'`;
  return sql`${label} AND NOT EXISTS (SELECT 1 FROM political_ad_reports report
    WHERE report.creative_id = ${adsCreatives.id} AND report.promoter_id = ${promoterId} AND report.closed_at IS NULL)`;
}

/** The publisher's own answer decides for a sponsor ad on their own site. */
export function sponsorAdAllowed(showPolitical: boolean): SQL {
  return showPolitical ? sql`${adstationDirectCampaigns.politicalAnswer} IS DISTINCT FROM true` : sql`${adstationDirectCampaigns.politicalAnswer} = false`;
}

/** The answer becomes compulsory once publishers have been told, so older open pages keep working until then. */
export async function requirePoliticalAnswer(conn: { execute: (query: SQL) => Promise<any> }, answers: (boolean | null | undefined)[]) {
  if (answers.every(answer => typeof answer === 'boolean')) return;
  const { rows } = await conn.execute(sql`SELECT 1 FROM political_ads_notices LIMIT 1`);
  if (rows.length) throw new BadRequestException('Say whether each ad is political, then try again. If you do not see the question, reload the page.');
}

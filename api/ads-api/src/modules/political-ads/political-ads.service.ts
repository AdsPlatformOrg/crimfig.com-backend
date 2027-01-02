import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adsPromoters, adsPromoterWebsites, adstationDirectCampaigns, adstationSlots, adsCreatives, adsSupplyStateHistory,
  politicalAdReports, politicalAdsNotices, queueSecurityEmail } from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';
import { showsPoliticalAds } from './political-rules';

export type PoliticalChoice = 'on' | 'off' | 'website';
export interface PoliticalChange { type: 'website' | 'slot'; id: string; value: PoliticalChoice; expected: PoliticalChoice }
type Tx = Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0];

const choice = (value: boolean | null): PoliticalChoice => value === null ? 'website' : value ? 'on' : 'off';
/** Full days between the notice and the first day political ads may show. */
const NOTICE_DAYS = 3;

@Injectable()
export class PoliticalAdsService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>) {}

  /** Every website and slot with its own setting, sponsor ads still waiting for an answer, and the notice. */
  async overview(userId: string) {
    const [promoter] = await this.db.select({ id: adsPromoters.id }).from(adsPromoters).where(eq(adsPromoters.userId, userId)).limit(1);
    const [notice] = await this.db.select().from(politicalAdsNotices).where(eq(politicalAdsNotices.userId, userId)).limit(1);
    const view = { startsOn: notice?.startsOn ?? null, open: !!notice && !notice.closedAt };
    if (!promoter) return { websites: [], sponsorAds: [], notice: view };
    const [websites, slots, sponsorAds] = await Promise.all([
      this.db.select({ id: adsPromoterWebsites.id, domain: adsPromoterWebsites.domain, enabled: adsPromoterWebsites.politicalAdsEnabled })
        .from(adsPromoterWebsites).where(eq(adsPromoterWebsites.promoterId, promoter.id)).orderBy(adsPromoterWebsites.domain),
      this.db.select({ id: adstationSlots.id, websiteId: adstationSlots.websiteId, name: adstationSlots.name, politicalAdsEnabled: adstationSlots.politicalAdsEnabled })
        .from(adstationSlots).where(and(eq(adstationSlots.promoterId, promoter.id), isNull(adstationSlots.retiredAt))).orderBy(adstationSlots.name, adstationSlots.id),
      this.db.select({ id: adstationDirectCampaigns.id, websiteId: adstationDirectCampaigns.websiteId, title: adstationDirectCampaigns.campaignTitle, clientName: adstationDirectCampaigns.clientName })
        .from(adstationDirectCampaigns).where(and(eq(adstationDirectCampaigns.promoterId, promoter.id), isNull(adstationDirectCampaigns.politicalAnswer),
          inArray(adstationDirectCampaigns.status, ['active', 'paused']),
          sql`(${adstationDirectCampaigns.endsAt} IS NULL OR ${adstationDirectCampaigns.endsAt} > now())`)).orderBy(adstationDirectCampaigns.createdAt).limit(200),
    ]);
    return {
      websites: websites.map(site => ({ id: site.id, domain: site.domain, value: choice(site.enabled),
        slots: slots.filter(slot => slot.websiteId === site.id).map(slot => ({ id: slot.id, name: slot.name, value: choice(slot.politicalAdsEnabled),
          shows: showsPoliticalAds(slot, { politicalAdsEnabled: site.enabled }) })) })),
      sponsorAds, notice: view,
    };
  }

  /** Saves one switch or many together: all of them, or none. Each change is recorded. */
  async change(userId: string, changes: PoliticalChange[]) {
    if (new Set(changes.map(item => `${item.type}:${item.id}`)).size !== changes.length) throw new BadRequestException('Send each website or slot once.');
    if (changes.some(item => item.type === 'website' && (item.value === 'website' || item.expected === 'website'))) throw new BadRequestException('Choose On or Off for a website.');
    await this.db.transaction(async tx => {
      await this.limits(tx);
      const [promoter] = await tx.select({ id: adsPromoters.id }).from(adsPromoters).where(eq(adsPromoters.userId, userId)).limit(1);
      if (!promoter) throw new NotFoundException('Publisher profile not found');
      for (const type of ['website', 'slot'] as const) {
        const wanted = changes.filter(item => item.type === type);
        if (!wanted.length) continue;
        const table = type === 'website' ? adsPromoterWebsites : adstationSlots;
        const rows: { id: string; now: boolean | null }[] = await tx.select({ id: table.id, now: table.politicalAdsEnabled }).from(table)
          .where(and(inArray(table.id, wanted.map(item => item.id)), eq(table.promoterId, promoter.id))).orderBy(table.id).for('update');
        if (rows.length !== wanted.length) throw new NotFoundException(type === 'website' ? 'Website not found.' : 'Ad slot not found.');
        for (const row of rows) {
          const item = wanted.find(entry => entry.id === row.id)!, now = choice(row.now);
          if (now === item.value) continue;
          if (now !== item.expected) throw new ConflictException('This setting was changed somewhere else. Nothing was saved.');
          const next = item.value === 'website' ? null : item.value === 'on';
          if (type === 'website') await tx.update(adsPromoterWebsites).set({ politicalAdsEnabled: next! }).where(eq(adsPromoterWebsites.id, row.id));
          else await tx.update(adstationSlots).set({ politicalAdsEnabled: next }).where(eq(adstationSlots.id, row.id));
          await tx.insert(adsSupplyStateHistory).values({ entityType: type, entityId: row.id, dimension: 'political_ads', fromState: now, toState: item.value, actorId: userId, actorRole: 'promoter' });
        }
      }
    });
    return this.overview(userId);
  }

  async answerSponsorAd(userId: string, id: string, political: boolean) {
    const [saved] = await this.db.update(adstationDirectCampaigns).set({ politicalAnswer: political, updatedAt: new Date() })
      .where(and(eq(adstationDirectCampaigns.id, id), sql`${adstationDirectCampaigns.promoterId} IN (SELECT id FROM ads_promoters WHERE user_id = ${userId})`))
      .returning({ id: adstationDirectCampaigns.id });
    if (!saved) throw new NotFoundException('Sponsor ad not found.');
    return { id: saved.id, political };
  }

  /** Ad Network ads shown on this publisher's sites in the last 7 days, newest first. */
  async recentAds(userId: string) {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local statement_timeout = '8s'`);
      const { rows } = await tx.execute<Record<string, any>>(sql`WITH shown AS (
          SELECT serve.creative_id, max(serve.served_at) AS last_shown FROM ads_serves serve
          JOIN ads_promoters promoter ON promoter.id = serve.promoter_id AND promoter.user_id = ${userId}
          WHERE serve.creative_id IS NOT NULL AND serve.served_at > now() - interval '7 days' GROUP BY 1)
        SELECT ad.id, ad.headline, ad.image_url, ad.destination_url, shown.last_shown,
          (report.id IS NOT NULL AND report.closed_at IS NULL) AS reported
        FROM shown JOIN ads_creatives ad ON ad.id = shown.creative_id
        LEFT JOIN political_ad_reports report ON report.creative_id = ad.id AND report.promoter_id = (SELECT id FROM ads_promoters WHERE user_id = ${userId} LIMIT 1)
        ORDER BY shown.last_shown DESC LIMIT 50`);
      return rows.map(row => ({ id: row.id as string, headline: (row.headline ?? null) as string | null, imageUrl: (row.image_url ?? null) as string | null,
        destinationUrl: String(row.destination_url ?? ''), lastShownAt: new Date(row.last_shown).toISOString(), reported: row.reported === true }));
    });
  }

  /** The ad stops on this publisher's sites at once and waits for staff. It carries on elsewhere until staff decide. */
  async report(userId: string, creativeId: string) {
    return this.db.transaction(async tx => {
      await this.limits(tx);
      const [promoter] = await tx.select({ id: adsPromoters.id }).from(adsPromoters).where(eq(adsPromoters.userId, userId)).limit(1);
      const { rows } = promoter ? await tx.execute(sql`SELECT 1 FROM ads_serves WHERE creative_id = ${creativeId} AND promoter_id = ${promoter.id} LIMIT 1`) : { rows: [] };
      if (!promoter || !rows.length) throw new NotFoundException('This ad has not shown on your websites.');
      const [ad] = await tx.select({ label: adsCreatives.politicalLabel }).from(adsCreatives).where(eq(adsCreatives.id, creativeId)).for('update').limit(1);
      const [earlier] = await tx.select().from(politicalAdReports).where(and(eq(politicalAdReports.creativeId, creativeId), eq(politicalAdReports.promoterId, promoter.id))).limit(1);
      if (earlier?.closedAt && ad?.label === 'not_political') throw new ConflictException('We checked this ad after your report. It is not political.');
      if (!earlier) await tx.insert(politicalAdReports).values({ creativeId, promoterId: promoter.id });
      else if (earlier.closedAt) await tx.update(politicalAdReports).set({ closedAt: null, createdAt: new Date() }).where(eq(politicalAdReports.id, earlier.id));
      return { id: creativeId, reported: true };
    });
  }

  async closeNotice(userId: string) {
    await this.db.update(politicalAdsNotices).set({ closedAt: new Date() }).where(and(eq(politicalAdsNotices.userId, userId), isNull(politicalAdsNotices.closedAt)));
    return { closed: true };
  }

  /** How many publishers must be told, and how many emails have gone out. */
  async noticeStatus() {
    const { rows: [row] } = await this.db.execute<Record<string, any>>(sql`SELECT
      (SELECT count(*)::int FROM (${this.recipients()}) waiting) AS waiting,
      (SELECT count(*)::int FROM political_ads_notices) AS told,
      (SELECT min(starts_on)::text FROM political_ads_notices) AS starts_on,
      (SELECT count(*)::int FROM security_email_outbox WHERE kind = 'political_ads_notice' AND sent_at IS NOT NULL) AS emails_sent`);
    return { waiting: row.waiting as number, told: row.told as number, emailsSent: row.emails_sent as number, startsOn: (row.starts_on ?? null) as string | null, earliest: earliestStart() };
  }

  /** Emails every publisher with a website who has not been told yet. Publisher Home shows the same notice. Pressing twice never tells anyone twice. */
  async sendNotice(startsOn: string) {
    return this.db.transaction(async tx => {
      await this.limits(tx);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('political-ads-notice', 0))`);
      const [first] = await tx.select({ startsOn: politicalAdsNotices.startsOn }).from(politicalAdsNotices).limit(1);
      if (first && first.startsOn !== startsOn) throw new ConflictException(`Publishers were already told ${first.startsOn}. Use the same date.`);
      if (!first && startsOn < earliestStart()) throw new BadRequestException(`Publishers need ${NOTICE_DAYS} full days. Choose ${earliestStart()} or later.`);
      const { rows } = await tx.execute<{ user_id: string }>(this.recipients());
      for (const { user_id: userId } of rows) {
        await tx.insert(politicalAdsNotices).values({ userId, startsOn });
        await queueSecurityEmail(tx, { key: `political-notice:${userId}`, kind: 'political_ads_notice', userId, detail: { startsOn } });
      }
      return { told: rows.length, startsOn };
    });
  }

  private recipients() {
    return sql`SELECT DISTINCT promoter.user_id FROM ads_promoters promoter
      JOIN ads_promoter_websites website ON website.promoter_id = promoter.id AND website.is_active
      JOIN users person ON person.id = promoter.user_id AND person.status = 'ACTIVE'
      WHERE NOT EXISTS (SELECT 1 FROM political_ads_notices notice WHERE notice.user_id = promoter.user_id)`;
  }

  private async limits(tx: Tx) {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`set local statement_timeout = '8s'`);
  }
}

/** Lagos is one hour ahead of UTC all year. The day of the notice does not count. */
export function earliestStart(now = new Date()) {
  return new Date(now.getTime() + 3600000 + (NOTICE_DAYS + 1) * 86400000).toISOString().slice(0, 10);
}

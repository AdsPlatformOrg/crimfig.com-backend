import { billedClick, observedClickRows } from './observed-clicks';
import { eventCampaignId } from './event-attribution';
import { Injectable, Inject } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import {
  adsInteractions,
  adsPromoterEarnings,
  adsPromoterSettlementItems,
  adsConversions,
  adsPromoterWebsites,
  adsPromoterApps,
  adstationSlots,
  adsPlacements,
  adsServes,
  billingTransactions,
  adsCampaigns,
  adsCreatives,
  adsMetricsHourly,
  adsUserTablePreferences,
} from '@crimfig/database/schema';
import { eq, sql, desc, and, gte, lte } from 'drizzle-orm';

/** Every UTC date the period touches, including a partial first day, so daily rows add up to period totals. */
function utcDays(from: Date, to: Date) {
  const day = 86_400_000, first = Math.floor(from.getTime() / day), last = Math.floor(to.getTime() / day);
  return Array.from({ length: last - first + 1 }, (_, index) => new Date((first + index) * day).toISOString().slice(0, 10));
}

@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  private async advertiserClickCounts(advertiserId: string, from?: Date, to?: Date) {
    const clickRows = observedClickRows({
      campaign: sql`select id from ads_campaigns where advertiser_id = ${advertiserId}`,
      from: from?.toISOString(), to: to?.toISOString(),
    });
    return this.db.execute<{ day: string; source: string; observed: number; billed: number }>(sql`
      select to_char(click.at at time zone 'UTC', 'YYYY-MM-DD') as day, click.source,
        count(*)::int as observed, count(distinct event_id) filter (where ${billedClick})::int as billed
      from (${clickRows}) click group by 1, 2
    `);
  }

  /**
   * Performance and earnings analytics for a promoter.
   * Separates validated paid events (`isValid = true`) from filtered invalid / house / shadow events (`PLAN-0047`).
   */
  async getPromoterAnalytics(promoterId: string) {
    // Validated impressions
    const [impressionsResult] = await this.db
      .select({
        count: sql<number>`count(*) filter (where ${adsInteractions.isValid} = true)`,
        grossCount: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .where(and(eq(adsInteractions.promoterId, promoterId), eq(adsInteractions.type, 'impression')));

    // Validated clicks
    const [clicksResult] = await this.db
      .select({
        count: sql<number>`count(*) filter (where ${adsInteractions.isValid} = true)`,
        grossCount: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .where(and(eq(adsInteractions.promoterId, promoterId), eq(adsInteractions.type, 'click')));

    // Total earnings (house/shadow serves produce zero rows in ads_promoter_earnings)
    const [earningsResult] = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${adsPromoterEarnings.amountUsdCents}), 0)` })
      .from(adsPromoterEarnings)
      .where(eq(adsPromoterEarnings.promoterId, promoterId));

    const totalImpressions = Number(impressionsResult?.count ?? 0);
    const grossImpressions = Number((impressionsResult as any)?.grossCount ?? totalImpressions);
    const totalClicks = Number(clicksResult?.count ?? 0);
    const grossClicks = Number((clicksResult as any)?.grossCount ?? totalClicks);
    const totalEarningsCents = Number(earningsResult?.total || 0);
    const ctr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;

    // Recent activity log
    const recentLogs = await this.db
      .select({
        id: adsInteractions.id,
        type: adsInteractions.type,
        source: adsInteractions.source,
        referrer: adsInteractions.referrer,
        isValid: adsInteractions.isValid,
        assessmentStatus: adsInteractions.assessmentStatus,
        createdAt: adsInteractions.createdAt,
      })
      .from(adsInteractions)
      .where(eq(adsInteractions.promoterId, promoterId))
      .orderBy(desc(adsInteractions.createdAt))
      .limit(20);

    return {
      impressions: totalImpressions,
      grossImpressions,
      clicks: totalClicks,
      grossClicks,
      ctr: parseFloat(ctr.toFixed(2)),
      earningsUsd: totalEarningsCents / 100,
      recentActivity: recentLogs,
    };
  }

  /**
   * Promoter Hub Overview Dashboard Summary (PLAN-0115)
   */
  async getPromoterDashboardSummary(promoterId: string, userId: string, period = '30d') {
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(now.getDate() - days);

    const [impressionsRow] = await this.db
      .select({
        validCount: sql<number>`count(*) filter (where ${adsInteractions.isValid} = true)`,
        grossCount: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .where(
        and(
          eq(adsInteractions.promoterId, promoterId),
          eq(adsInteractions.type, 'impression'),
          gte(adsInteractions.createdAt, startDate),
          lte(adsInteractions.createdAt, now),
        ),
      );

    const [clicksRow] = await this.db
      .select({
        validCount: sql<number>`count(*) filter (where ${adsInteractions.isValid} = true)`,
        grossCount: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .where(
        and(
          eq(adsInteractions.promoterId, promoterId),
          eq(adsInteractions.type, 'click'),
          gte(adsInteractions.createdAt, startDate),
          lte(adsInteractions.createdAt, now),
        ),
      );

    const [acquisitionsRow] = await this.db
      .select({
        count: sql<number>`count(*)`,
      })
      .from(adsConversions)
      .where(
        and(
          eq(adsConversions.attributedPromoterId, promoterId),
          eq(adsConversions.status, 'attributed'),
          gte(adsConversions.occurredAt, startDate),
          lte(adsConversions.occurredAt, now),
        ),
      );

    const [settlementRow] = await this.db
      .select({
        clearedCents: sql<number>`COALESCE(SUM(CASE WHEN ${adsPromoterSettlementItems.clearanceStatus} = 'cleared' THEN ${adsPromoterSettlementItems.earnedUsdCents} ELSE 0 END), 0)`,
        pendingCents: sql<number>`COALESCE(SUM(CASE WHEN ${adsPromoterSettlementItems.clearanceStatus} = 'pending' THEN ${adsPromoterSettlementItems.earnedUsdCents} ELSE 0 END), 0)`,
        reversedCents: sql<number>`COALESCE(SUM(CASE WHEN ${adsPromoterSettlementItems.clearanceStatus} IN ('penalized', 'clawed_back') THEN ${adsPromoterSettlementItems.earnedUsdCents} ELSE 0 END), 0)`,
        rowCount: sql<number>`count(*)`,
      })
      .from(adsPromoterSettlementItems)
      .where(
        and(
          eq(adsPromoterSettlementItems.promoterId, promoterId),
          gte(adsPromoterSettlementItems.createdAt, startDate),
          lte(adsPromoterSettlementItems.createdAt, now),
        ),
      );

    const [legacyEarningsRow] = await this.db
      .select({
        totalCents: sql<number>`COALESCE(SUM(${adsPromoterEarnings.amountUsdCents}), 0)`,
      })
      .from(adsPromoterEarnings)
      .where(
        and(
          eq(adsPromoterEarnings.promoterId, promoterId),
          gte(adsPromoterEarnings.createdAt, startDate),
          lte(adsPromoterEarnings.createdAt, now),
        ),
      );

    const [withdrawalsRow] = await this.db
      .select({
        withdrawnCents: sql<number>`COALESCE(SUM(${billingTransactions.amountUsdCents}), 0)`,
      })
      .from(billingTransactions)
      .where(
        and(
          eq(billingTransactions.userId, userId),
          eq(billingTransactions.type, 'wallet_withdraw'),
          eq(billingTransactions.status, 'completed'),
          gte(billingTransactions.createdAt, startDate),
          lte(billingTransactions.createdAt, now),
        ),
      );

    const clearedCents = Number(settlementRow?.clearedCents ?? 0);
    const pendingCents = Number(settlementRow?.pendingCents ?? 0);
    const reversedCents = Number(settlementRow?.reversedCents ?? 0);
    const hasSettlementItems = Number(settlementRow?.rowCount ?? 0) > 0;
    const legacyCents = Number(legacyEarningsRow?.totalCents ?? 0);
    const netEarnedCents = hasSettlementItems
      ? Math.max(0, clearedCents + pendingCents)
      : Math.max(0, legacyCents);

    const websites = await this.db
      .select({
        id: adsPromoterWebsites.id,
        verificationStatus: adsPromoterWebsites.verificationStatus,
        policyStatus: adsPromoterWebsites.policyStatus,
        isActive: adsPromoterWebsites.isActive,
        isSuspended: adsPromoterWebsites.isSuspended,
      })
      .from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.promoterId, promoterId));

    const apps = await this.db
      .select({ id: adsPromoterApps.id })
      .from(adsPromoterApps)
      .where(eq(adsPromoterApps.promoterId, promoterId));

    const slots = await this.db
      .select({
        id: adstationSlots.id,
        slotType: adstationSlots.slotType,
        lifecycleStatus: adstationSlots.lifecycleStatus,
        isActive: adstationSlots.isActive,
      })
      .from(adstationSlots)
      .where(eq(adstationSlots.promoterId, promoterId));

    const dailyInteractions = await this.db
      .select({
        day: sql<string>`TO_CHAR(${adsInteractions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
        type: adsInteractions.type,
        count: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .where(
        and(
          eq(adsInteractions.promoterId, promoterId),
          eq(adsInteractions.isValid, true),
          gte(adsInteractions.createdAt, startDate),
          lte(adsInteractions.createdAt, now),
        ),
      )
      .groupBy(sql`TO_CHAR(${adsInteractions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`, adsInteractions.type);

    const dailyEarnings = await this.db
      .select({
        day: sql<string>`TO_CHAR(${adsPromoterSettlementItems.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
        cents: sql<number>`COALESCE(SUM(CASE WHEN ${adsPromoterSettlementItems.clearanceStatus} IN ('cleared', 'pending') THEN ${adsPromoterSettlementItems.earnedUsdCents} ELSE 0 END), 0)`,
      })
      .from(adsPromoterSettlementItems)
      .where(
        and(
          eq(adsPromoterSettlementItems.promoterId, promoterId),
          gte(adsPromoterSettlementItems.createdAt, startDate),
          lte(adsPromoterSettlementItems.createdAt, now),
        ),
      )
      .groupBy(sql`TO_CHAR(${adsPromoterSettlementItems.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);

    const dailyMap = new Map<string, { impressions: number; clicks: number; earningsUsd: number }>();
    for (const row of dailyInteractions) {
      const entry = dailyMap.get(row.day) ?? { impressions: 0, clicks: 0, earningsUsd: 0 };
      if (row.type === 'impression') entry.impressions += Number(row.count || 0);
      if (row.type === 'click') entry.clicks += Number(row.count || 0);
      dailyMap.set(row.day, entry);
    }
    for (const row of dailyEarnings) {
      const entry = dailyMap.get(row.day) ?? { impressions: 0, clicks: 0, earningsUsd: 0 };
      entry.earningsUsd += Number(row.cents || 0) / 100;
      dailyMap.set(row.day, entry);
    }

    const timeseries: Array<{ date: string; impressions: number; clicks: number; earningsUsd: number }> = [];
    for (const dateStr of utcDays(startDate, now)) {
      const item = dailyMap.get(dateStr) ?? { impressions: 0, clicks: 0, earningsUsd: 0 };
      timeseries.push({
        date: dateStr,
        impressions: item.impressions,
        clicks: item.clicks,
        earningsUsd: parseFloat(item.earningsUsd.toFixed(2)),
      });
    }

    const validImpressions = Number(impressionsRow?.validCount ?? 0);
    const validClicks = Number(clicksRow?.validCount ?? 0);

    return {
      period,
      startDate: startDate.toISOString(),
      endDate: now.toISOString(),
      earnings: {
        netEarnedUsd: netEarnedCents / 100,
        clearedUsd: (hasSettlementItems ? clearedCents : legacyCents) / 100,
        pendingUsd: pendingCents / 100,
        reversedUsd: reversedCents / 100,
        withdrawnUsd: Number(withdrawalsRow?.withdrawnCents ?? 0) / 100,
      },
      performance: {
        impressions: validImpressions,
        grossImpressions: Number(impressionsRow?.grossCount ?? 0),
        clicks: validClicks,
        grossClicks: Number(clicksRow?.grossCount ?? 0),
        ctr: validImpressions > 0 ? parseFloat(((validClicks / validImpressions) * 100).toFixed(2)) : 0,
        acquisitions: Number(acquisitionsRow?.count ?? 0),
        acquisitionsSupported: true,
      },
      adNetwork: {
        websitesCount: websites.length,
        activeWebsitesCount: websites.filter(
          (w) => w.isActive && !w.isSuspended && w.verificationStatus === 'verified' && w.policyStatus === 'approved',
        ).length,
        appsCount: apps.length,
        slotsCount: slots.filter((s) => s.slotType !== 'direct').length,
        activeSlotsCount: slots.filter(
          (s) => s.slotType !== 'direct' && s.isActive && s.lifecycleStatus === 'active',
        ).length,
        directSlotsCount: slots.filter((s) => s.slotType === 'direct' || s.slotType === 'hybrid').length,
      },
      timeseries,
    };
  }

  /**
   * Analytics and spend tracking for an advertiser
   */
  async getAdvertiserAnalytics(advertiserId: string) {
    const campaigns = await this.db
      .select()
      .from(adsCampaigns)
      .where(eq(adsCampaigns.advertiserId, advertiserId));

    const campaignIds = campaigns.map((c) => c.id);

    let totalImpressions = 0;
    let totalClicks = 0;
    let totalHovers = 0;
    let totalTouches = 0;

    if (campaignIds.length > 0) {
      const counts = await this.db
        .select({
          type: adsInteractions.type,
          count: sql<number>`count(*) filter (where ${adsInteractions.isValid} = true)`,
        })
        .from(adsInteractions)
        .leftJoin(adsPlacements, eq(adsInteractions.placementId, adsPlacements.id))
        .leftJoin(adsServes, eq(adsInteractions.serveId, adsServes.id))
        .where(
          and(
            sql`${eventCampaignId} IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})`,
            eq(adsInteractions.isValid, true),
          ),
        )
        .groupBy(adsInteractions.type);

      for (const row of counts) {
        const c = Number(row.count || 0);
        if (row.type === 'impression') totalImpressions = c;
        else if (row.type === 'click') totalClicks = c;
        else if (row.type === 'hover') totalHovers = c;
        else if (row.type === 'touch') totalTouches = c;
      }
    }

    const validClicks = totalClicks;
    const clickCounts = campaignIds.length ? (await this.advertiserClickCounts(advertiserId)).rows : [];
    totalClicks = clickCounts.reduce((total, row) => total + row.observed, 0);
    const billedClicks = clickCounts.reduce((total, row) => total + row.billed, 0);
    const totalBudgetCents = campaigns.reduce((acc, c) => acc + c.budgetUsdCents, 0);
    const totalRemainingCents = campaigns.reduce((acc, c) => acc + c.remainingBudgetUsdCents, 0);
    const totalSpentCents = totalBudgetCents - totalRemainingCents;
    const ctr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;

    return {
      totalCampaigns: campaigns.length,
      totalBudgetUsd: totalBudgetCents / 100,
      totalSpentUsd: totalSpentCents / 100,
      remainingBudgetUsd: totalRemainingCents / 100,
      impressions: totalImpressions,
      clicks: totalClicks, validClicks, billedClicks,
      hovers: totalHovers,
      touches: totalTouches,
      ctr: parseFloat(ctr.toFixed(2)),
    };
  }

  /**
   * Dashboard Summary Metrics with date range filtering (7d, 30d, 90d, custom)
   */
  async getDashboardSummary(advertiserId: string, period = '30d', startDateStr?: string, endDateStr?: string) {
    const campaigns = await this.db
      .select()
      .from(adsCampaigns)
      .where(eq(adsCampaigns.advertiserId, advertiserId));

    const campaignIds = campaigns.map((c) => c.id);

    const activeCount = campaigns.filter((c) => c.status === 'active').length;
    const pausedCount = campaigns.filter((c) => c.status === 'paused').length;
    const reviewCount = campaigns.filter((c) => c.status === 'under_review').length;
    const draftCount = campaigns.filter((c) => c.status === 'draft').length;

    // Creatives status counts
    let rejectedCreativesCount = 0;
    let pendingCreativesCount = 0;

    if (campaignIds.length > 0) {
      const creatives = await this.db
        .select({
          status: adsCreatives.reviewStatus,
        })
        .from(adsCreatives)
        .where(sql`${adsCreatives.campaignId} IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})`);

      rejectedCreativesCount = creatives.filter((c) => c.status === 'rejected').length;
      pendingCreativesCount = creatives.filter((c) => c.status === 'pending').length;
    }

    // Determine time boundary
    const now = new Date();
    let startDate = new Date();
    if (period === '7d') startDate.setDate(now.getDate() - 7);
    else if (period === '90d') startDate.setDate(now.getDate() - 90);
    else if (period === 'custom' && startDateStr) startDate = new Date(startDateStr);
    else startDate.setDate(now.getDate() - 30); // 30d default

    let totalImpressions = 0;
    let totalClicks = 0;
    let totalHovers = 0;
    let totalTouches = 0;

    if (campaignIds.length > 0) {
      const interactionCounts = await this.db
        .select({
          type: adsInteractions.type,
          count: sql<number>`count(*) filter (where ${adsInteractions.isValid} = true)`,
        })
        .from(adsInteractions)
        .leftJoin(adsPlacements, eq(adsInteractions.placementId, adsPlacements.id))
        .leftJoin(adsServes, eq(adsInteractions.serveId, adsServes.id))
        .where(
          and(
            sql`${eventCampaignId} IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})`,
            eq(adsInteractions.isValid, true),
            gte(adsInteractions.createdAt, startDate),
            lte(adsInteractions.createdAt, now),
          ),
        )
        .groupBy(adsInteractions.type);

      for (const row of interactionCounts) {
        const c = Number(row.count || 0);
        if (row.type === 'impression') totalImpressions = c;
        else if (row.type === 'click') totalClicks = c;
        else if (row.type === 'hover') totalHovers = c;
        else if (row.type === 'touch') totalTouches = c;
      }
    }

    const validClicks = totalClicks;
    const clickCounts = campaignIds.length ? (await this.advertiserClickCounts(advertiserId, startDate, now)).rows : [];
    totalClicks = clickCounts.reduce((total, row) => total + row.observed, 0);
    const billedClicks = clickCounts.reduce((total, row) => total + row.billed, 0);
    const totalBudgetCents = campaigns.reduce((acc, c) => acc + (Number(c.budgetUsdCents) || 0), 0);
    const totalRemainingCents = campaigns.reduce((acc, c) => acc + (Number(c.remainingBudgetUsdCents) || 0), 0);
    let totalSpentCents = 0;
    if (campaignIds.length > 0) {
      const [spendRow] = await this.db
        .select({
          grossSpendCents: sql<number>`COALESCE(SUM(CASE WHEN ${billingTransactions.type} = 'ads_spend' THEN ${billingTransactions.amountUsdCents} ELSE 0 END), 0)`,
          reversalCents: sql<number>`COALESCE(SUM(CASE WHEN ${billingTransactions.type} = 'internal_credit' AND ${billingTransactions.idempotencyKey} LIKE 'ads-rejection:v1:%' THEN ${billingTransactions.amountUsdCents} ELSE 0 END), 0)`,
        })
        .from(billingTransactions)
        .where(
          and(
            eq(billingTransactions.userId, advertiserId),
            eq(billingTransactions.status, 'completed'),
            eq(billingTransactions.provider, 'internal'),
            gte(billingTransactions.createdAt, startDate),
            lte(billingTransactions.createdAt, now),
            sql`(${billingTransactions.metadata}::jsonb)->>'campaignId' IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})`,
          ),
        );
      totalSpentCents = Math.max(
        0,
        Number(spendRow?.grossSpendCents ?? 0) - Number(spendRow?.reversalCents ?? 0),
      );
    }
    const ctr = totalImpressions > 0 ? (billedClicks / totalImpressions) * 100 : 0;
    const avgCpmUsd = totalImpressions > 0 ? ((totalSpentCents / 100) / totalImpressions) * 1000 : 0;
    const avgCpcUsd = billedClicks > 0 ? (totalSpentCents / 100) / billedClicks : 0;

    return {
      period,
      startDate: startDate.toISOString(),
      endDate: now.toISOString(),
      campaignCounts: {
        total: campaigns.length,
        active: activeCount,
        paused: pausedCount,
        underReview: reviewCount,
        draft: draftCount,
      },
      creativeAlertCounts: {
        rejected: rejectedCreativesCount,
        pendingReview: pendingCreativesCount,
      },
      financials: {
        totalBudgetUsd: totalBudgetCents / 100,
        totalSpentUsd: totalSpentCents / 100,
        netSettledSpendUsd: totalSpentCents / 100,
        remainingBudgetUsd: totalRemainingCents / 100,
      },
      performance: {
        impressions: totalImpressions,
        clicks: totalClicks, validClicks, billedClicks,
        hovers: totalHovers,
        touches: totalTouches,
        ctr: Number.isFinite(ctr) ? parseFloat(ctr.toFixed(2)) : 0,
        avgCpmUsd: Number.isFinite(avgCpmUsd) ? parseFloat(avgCpmUsd.toFixed(2)) : 0,
        avgCpcUsd: Number.isFinite(avgCpcUsd) ? parseFloat(avgCpcUsd.toFixed(2)) : 0,
      },
    };
  }

  /**
   * Timeseries Datapoints for Charts (impressions, clicks, hovers, spend)
   */
  async getDashboardTimeseries(advertiserId: string, period = '30d') {
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    const now = new Date();
    const result: Array<{
      date: string;
      impressions: number;
      clicks: number;
      hovers: number;
      touches: number;
      spendUsd: number;
    }> = [];

    const startDate = new Date(now);
    startDate.setDate(now.getDate() - days);
    for (const date of utcDays(startDate, now)) {
      result.push({
        date,
        impressions: 0,
        clicks: 0,
        hovers: 0,
        touches: 0,
        spendUsd: 0,
      });
    }

    const campaigns = await this.db
      .select({ id: adsCampaigns.id })
      .from(adsCampaigns)
      .where(eq(adsCampaigns.advertiserId, advertiserId));

    if (campaigns.length === 0) {
      return result;
    }

    const campaignIds = campaigns.map((c) => c.id);

    // Group interactions by UTC day & type, matching the click counts
    const dailyInteractions = await this.db
      .select({
        day: sql<string>`TO_CHAR(${adsInteractions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
        type: adsInteractions.type,
        count: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .leftJoin(adsPlacements, eq(adsInteractions.placementId, adsPlacements.id))
      .leftJoin(adsServes, eq(adsInteractions.serveId, adsServes.id))
      .where(
        and(
          sql`${eventCampaignId} IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})`,
          eq(adsInteractions.isValid, true),
          gte(adsInteractions.createdAt, startDate),
          lte(adsInteractions.createdAt, now),
        ),
      )
      .groupBy(sql`TO_CHAR(${adsInteractions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`, adsInteractions.type);

    const lookupMap = new Map<string, { impressions: number; clicks: number; hovers: number; touches: number; spend: number }>();
    for (const row of dailyInteractions) {
      if (!lookupMap.has(row.day)) {
        lookupMap.set(row.day, { impressions: 0, clicks: 0, hovers: 0, touches: 0, spend: 0 });
      }
      const item = lookupMap.get(row.day)!;
      const count = Number(row.count || 0);
      if (row.type === 'impression') {
        item.impressions += count;
      } else if (row.type === 'hover') {
        item.hovers += count;
      } else if (row.type === 'touch') {
        item.touches += count;
      }
    }

    const observed = await this.advertiserClickCounts(advertiserId, startDate, now);
    for (const row of observed.rows) {
      const item = lookupMap.get(row.day) ?? { impressions: 0, clicks: 0, hovers: 0, touches: 0, spend: 0 };
      item.clicks += row.observed;
      lookupMap.set(row.day, item);
    }

    const dailySpend = await this.db.select({
      day: sql<string>`TO_CHAR(${billingTransactions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
      cents: sql<number>`COALESCE(SUM(${billingTransactions.amountUsdCents}), 0)`,
    }).from(billingTransactions).where(and(
      eq(billingTransactions.userId, advertiserId), eq(billingTransactions.type, 'ads_spend'),
      eq(billingTransactions.status, 'completed'), eq(billingTransactions.provider, 'internal'),
      gte(billingTransactions.createdAt, startDate), lte(billingTransactions.createdAt, now),
      sql`(${billingTransactions.metadata}::jsonb)->>'campaignId' IN (${sql.join(campaignIds.map(id => sql`${id}`), sql`, `)})`,
    )).groupBy(sql`TO_CHAR(${billingTransactions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);
    for (const row of dailySpend) {
      const item = lookupMap.get(row.day) ?? { impressions: 0, clicks: 0, hovers: 0, touches: 0, spend: 0 };
      item.spend = Number(row.cents) / 100;
      lookupMap.set(row.day, item);
    }

    return result.map((r) => {
      const data = lookupMap.get(r.date);
      if (data) {
        return {
          date: r.date,
          impressions: data.impressions,
          clicks: data.clicks,
          hovers: data.hovers,
          touches: data.touches,
          spendUsd: parseFloat(data.spend.toFixed(2)),
        };
      }
      return r;
    });
  }

  /**
   * Channel Distribution Breakdown (Websites, Mobile Apps, Social Reels)
   * `validClicks` uses the summary's filter, so channels add up to its `validClicks`; `clicks` counts every recorded click.
   */
  async getDashboardChannelBreakdown(advertiserId: string, period = '30d') {
    const campaigns = await this.db
      .select({ id: adsCampaigns.id })
      .from(adsCampaigns)
      .where(eq(adsCampaigns.advertiserId, advertiserId));

    if (campaigns.length === 0) {
      return [
        { channel: 'Websites', impressions: 0, clicks: 0, validClicks: 0, percentage: 0 },
        { channel: 'Mobile Apps', impressions: 0, clicks: 0, validClicks: 0, percentage: 0 },
        { channel: 'Reels & Social Links', impressions: 0, clicks: 0, validClicks: 0, percentage: 0 },
      ];
    }

    const campaignIds = campaigns.map((c) => c.id);

    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(now.getDate() - (period === '7d' ? 7 : period === '90d' ? 90 : 30));
    const channelSource = sql<string>`CASE WHEN ${adsServes.websiteId} IS NOT NULL THEN 'embed' ELSE ${adsInteractions.source} END`;
    const sourceStats = await this.db
      .select({
        source: channelSource,
        type: adsInteractions.type,
        count: sql<number>`count(*)`,
      })
      .from(adsInteractions)
      .leftJoin(adsPlacements, eq(adsInteractions.placementId, adsPlacements.id))
      .leftJoin(adsServes, eq(adsInteractions.serveId, adsServes.id))
      .where(and(sql`${eventCampaignId} IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})`,
        eq(adsInteractions.isValid, true), gte(adsInteractions.createdAt, startDate), lte(adsInteractions.createdAt, now)))
      .groupBy(channelSource, adsInteractions.type);

    let webImp = 0;
    let webClk = 0;
    let appImp = 0;
    let appClk = 0;
    let socialImp = 0;
    let socialClk = 0;
    let webValid = 0;
    let appValid = 0;
    let socialValid = 0;

    for (const row of sourceStats) {
      const c = Number(row.count || 0);
      if (row.source === 'embed_website' || row.source === 'embed') {
        if (row.type === 'impression') webImp += c;
        else if (row.type === 'click') webValid += c;
      } else if (row.source === 'mobile_sdk' || row.source === 'app') {
        if (row.type === 'impression') appImp += c;
        else if (row.type === 'click') appValid += c;
      } else {
        if (row.type === 'impression') socialImp += c;
        else if (row.type === 'click') socialValid += c;
      }
    }

    for (const row of (await this.advertiserClickCounts(advertiserId, startDate, now)).rows) {
      if (row.source === 'embed' || row.source === 'embed_website') webClk += row.observed;
      else if (row.source === 'mobile_sdk' || row.source === 'app') appClk += row.observed;
      else socialClk += row.observed;
    }

    const totalImp = webImp + appImp + socialImp;
    return [
      {
        channel: 'Websites',
        impressions: webImp,
        clicks: webClk,
        validClicks: webValid,
        percentage: totalImp > 0 ? parseFloat(((webImp / totalImp) * 100).toFixed(1)) : 0,
      },
      {
        channel: 'Mobile Apps',
        impressions: appImp,
        clicks: appClk,
        validClicks: appValid,
        percentage: totalImp > 0 ? parseFloat(((appImp / totalImp) * 100).toFixed(1)) : 0,
      },
      {
        channel: 'Reels & Social Links',
        impressions: socialImp,
        clicks: socialClk,
        validClicks: socialValid,
        percentage: totalImp > 0 ? parseFloat(((socialImp / totalImp) * 100).toFixed(1)) : 0,
      },
    ];
  }

  /**
   * Actionable Alerts for Dashboard
   */
  async getDashboardAlerts(advertiserId: string) {
    const alerts: Array<{
      id: string;
      type: 'warning' | 'error' | 'info';
      title: string;
      message: string;
      severity: 'high' | 'medium' | 'low';
      actionLabel?: string;
      actionUrl?: string;
    }> = [];

    const campaigns = await this.db
      .select()
      .from(adsCampaigns)
      .where(eq(adsCampaigns.advertiserId, advertiserId));

    for (const c of campaigns) {
      const budget = Number(c.budgetUsdCents) || 0;
      const remaining = Number(c.remainingBudgetUsdCents) || 0;

      // Low balance alert (< 10% remaining)
      if (c.status === 'active' && budget > 0 && remaining <= budget * 0.1) {
        alerts.push({
          id: `low_balance_${c.id}`,
          type: 'warning',
          title: `Low Campaign Budget: ${c.title}`,
          message: `Only $${(remaining / 100).toFixed(2)} remaining of $${(budget / 100).toFixed(2)} total budget. Consider increasing budget to prevent pause.`,
          severity: 'high',
          actionLabel: 'Manage Budget',
          actionUrl: `/ads/campaigns/${c.id}`,
        });
      }

      // Check rejected creatives for inline replacement
      const rejectedCreatives = await this.db
        .select()
        .from(adsCreatives)
        .where(
          and(
            eq(adsCreatives.campaignId, c.id),
            eq(adsCreatives.reviewStatus, 'rejected'),
          ),
        );

      for (const cr of rejectedCreatives) {
        alerts.push({
          id: `rejected_creative_${cr.id}`,
          type: 'error',
          title: `Creative Asset Rejected: "${cr.headline || 'Untitled Asset'}"`,
          message: cr.rejectionReason || 'Asset flagged by moderation policy. Inline replacement required before ad can run.',
          severity: 'high',
          actionLabel: 'Replace Asset',
          actionUrl: `/ads/campaigns/${c.id}?replaceCreative=${cr.id}`,
        });
      }
    }

    return alerts;
  }

  /**
   * Get user customizable table preferences (columns, ordering, visibility)
   */
  async getUserTablePreferences(userId: string, tableName = 'campaigns_performance') {
    const [existing] = await this.db
      .select()
      .from(adsUserTablePreferences)
      .where(
        and(
          eq(adsUserTablePreferences.userId, userId),
          eq(adsUserTablePreferences.tableName, tableName),
        ),
      )
      .limit(1);

    if (existing) {
      try {
        return JSON.parse(existing.columnsConfig);
      } catch {
        // fallback
      }
    }

    // Default configuration
    return [
      { key: 'campaign', label: 'Campaign Title', visible: true, order: 0 },
      { key: 'status', label: 'Status', visible: true, order: 1 },
      { key: 'budget', label: 'Total Budget', visible: true, order: 2 },
      { key: 'spend', label: 'Spend', visible: true, order: 3 },
      { key: 'views', label: 'Views (Impressions)', visible: true, order: 4 },
      { key: 'clicks', label: 'Clicks', visible: true, order: 5 },
      { key: 'hovers', label: 'Hovers', visible: true, order: 6 },
      { key: 'touches', label: 'Touches', visible: true, order: 7 },
      { key: 'ctr', label: 'CTR (%)', visible: true, order: 8 },
      { key: 'actions', label: 'Actions', visible: true, order: 9 },
    ];
  }

  /**
   * Save user customizable table preferences
   */
  async saveUserTablePreferences(userId: string, tableName = 'campaigns_performance', columnsConfig: any) {
    const [existing] = await this.db
      .select()
      .from(adsUserTablePreferences)
      .where(
        and(
          eq(adsUserTablePreferences.userId, userId),
          eq(adsUserTablePreferences.tableName, tableName),
        ),
      )
      .limit(1);

    const serialized = JSON.stringify(columnsConfig);

    if (existing) {
      const [updated] = await this.db
        .update(adsUserTablePreferences)
        .set({
          columnsConfig: serialized,
          updatedAt: new Date(),
        })
        .where(eq(adsUserTablePreferences.id, existing.id))
        .returning();

      return JSON.parse(updated.columnsConfig);
    }

    const [created] = await this.db
      .insert(adsUserTablePreferences)
      .values({
        userId,
        tableName,
        columnsConfig: serialized,
      })
      .returning();

    return JSON.parse(created.columnsConfig);
  }
}

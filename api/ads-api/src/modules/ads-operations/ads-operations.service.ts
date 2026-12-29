import { readinessReport, websiteReadiness } from '../delivery/readiness-report';
import { paidAdsStatus } from '../delivery/paid-ads-status';
import { OpportunityClient } from '../billing/opportunity-client';
import { Injectable, Inject, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Optional } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adstationSlots, adsPromoterWebsites, adsServes, adsInteractions, adsAuctionDecisions, adsPromoters, adsSupplyStateHistory, queueSecurityEmail } from '@crimfig/database/schema';
import { evaluateDirectSlotReadiness } from '../adstation/adstation-gating';
import { canShowDirectAds } from '../adstation/network-delivery-mode';
import { countDirectRenders, lifecycleAfterInstallationCheck } from '../publisher-inventory/installation-evidence';
import { buildSlotEmbed } from '../publisher-inventory/publisher-slots.service';
import { and, eq, asc, desc, gte, sql, or, ilike, inArray } from 'drizzle-orm';


@Injectable()
export class AdsOperationsService {
  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    @Optional() private readonly billing?: OpportunityClient,
  ) {}

  /** Whether paid ads can run, as checked by Ads and Billing together. */
  paidAdsStatus() {
    return paidAdsStatus(this.db, this.billing);
  }

  /**
   * Super Admin Enforcement: Suspend or Reinstate Website Direct Deals & Policy Status
   */
  async updateWebsiteAdstationStatus(
    websiteId: string,
    isSuspended: boolean,
    reason?: string,
    reviewerId?: string,
  ) {
    const [existing] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.id, websiteId))
      .limit(1);

    if (!existing) {
      throw new NotFoundException('Website not found');
    }

    const nextPolicyStatus = isSuspended
      ? 'suspended'
      : existing.verificationStatus === 'verified'
        ? 'approved'
        : 'unverified';

    const [updated] = await this.db
      .update(adsPromoterWebsites)
      .set({
        isSuspended,
        policyStatus: nextPolicyStatus,
        policyRevision: (existing.policyRevision || 1) + 1,
        suspensionReason: isSuspended
          ? reason || 'Super Admin moderation action'
          : null,
        reviewNote: reason || null,
        reviewedBy: reviewerId || null,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(adsPromoterWebsites.id, websiteId))
      .returning();

    await this.db.insert(adsSupplyStateHistory).values({
      entityType: 'website',
      entityId: websiteId,
      dimension: 'policy_status',
      fromState: existing.policyStatus,
      toState: nextPolicyStatus,
      actorId: reviewerId || null,
      actorRole: 'ads_admin',
      reason: reason || (isSuspended ? 'Suspended website' : 'Reinstated/approved website'),
    });

    return {
      status: isSuspended ? 'suspended' : 'active',
      websiteId: updated.id,
      domain: updated.domain,
      policyStatus: updated.policyStatus,
      isSuspended: updated.isSuspended,
      suspensionReason: updated.suspensionReason,
    };
  }

  /**
   * Admin / Compliance: Review promoter website policy status ('approved' | 'rejected' | 'testing' | 'suspended')
   */
  async reviewWebsitePolicy(
    websiteId: string,
    decision: 'approved' | 'rejected' | 'testing' | 'suspended',
    reason?: string,
    reviewerId?: string,
    expectedRevision?: number,
  ) {
    if (!['approved', 'rejected', 'testing', 'suspended'].includes(decision)) throw new BadRequestException('Unsupported website policy decision.');
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 1000)) throw new BadRequestException('Review reason must be at most 1000 characters.');
    if (decision !== 'approved' && !reason?.trim()) throw new BadRequestException('Give a reason when you take a website off paid ads.');
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);
      // Slots first, then the website: the same order as an installation check, so the two cannot deadlock.
      const slots = decision === 'approved'
        ? await tx.select().from(adstationSlots).where(eq(adstationSlots.websiteId, websiteId)).orderBy(asc(adstationSlots.id)).for('update')
        : [];
      const [existing] = await tx
        .select()
        .from(adsPromoterWebsites)
        .where(eq(adsPromoterWebsites.id, websiteId))
        .for('update')
        .limit(1);

      if (!existing) {
        throw new NotFoundException('Website not found');
      }

      if (expectedRevision !== undefined && expectedRevision !== (existing.policyRevision || 1)) {
        throw new ConflictException('Website policy changed. Reload before saving another decision.');
      }

      if (decision === 'approved' && (existing.verificationStatus !== 'verified' || !existing.verificationExpiresAt)) {
        throw new BadRequestException(
          'Cannot approve a website for paid ads until its ownership is verified.',
        );
      }

      const isSuspended = decision === 'suspended';
      const [updated] = await tx
        .update(adsPromoterWebsites)
        .set({
          policyStatus: decision,
          isSuspended,
          policyRevision: (existing.policyRevision || 1) + 1,
          reviewNote: reason || null,
          suspensionReason: isSuspended ? reason || 'Policy suspension' : null,
          reviewedBy: reviewerId || null,
          reviewedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(adsPromoterWebsites.id, websiteId))
        .returning();

      await tx.insert(adsSupplyStateHistory).values({
        entityType: 'website',
        entityId: websiteId,
        dimension: 'policy_status',
        fromState: existing.policyStatus,
        toState: decision,
        actorId: reviewerId || null,
        actorRole: 'ads_admin',
        reason: reason || `Website policy set to ${decision}`,
      });

      // Saving the same decision again tells the owner nothing new.
      if (decision !== existing.policyStatus && (decision === 'approved' || decision === 'rejected')) {
        const [owner] = await tx.select({ userId: adsPromoters.userId }).from(adsPromoters).where(eq(adsPromoters.id, existing.promoterId)).limit(1);
        if (owner) await queueSecurityEmail(tx, { key: `website-result:${websiteId}:${updated.policyRevision}`, kind: decision === 'approved' ? 'website_approved' : 'website_rejected',
          userId: owner.userId, detail: { websiteId, domain: existing.domain, ...(decision === 'rejected' ? { reason: reason!.trim() } : {}) } });
      }

      // A slot installed before approval waits in testing. Nothing else would turn it on.
      const waiting = slots.filter(slot => slot.lifecycleStatus === 'testing' && slot.isActive && !slot.retiredAt &&
        slot.installationStatus === 'verified' && lifecycleAfterInstallationCheck(slot, decision, true) === 'active');
      if (waiting.length) {
        await tx.update(adstationSlots).set({ lifecycleStatus: 'active', updatedAt: new Date() })
          .where(inArray(adstationSlots.id, waiting.map(slot => slot.id)));
        await tx.insert(adsSupplyStateHistory).values(waiting.map(slot => ({
          entityType: 'slot',
          entityId: slot.id,
          dimension: 'lifecycle_status',
          fromState: 'testing',
          toState: 'active',
          actorId: reviewerId || null,
          actorRole: 'ads_admin',
          reason: 'Website approved and installation already verified',
        })));
      }
      return updated;
    });
  }

  /**
   * Admin / Compliance: Inspect recent auction decisions (`GET /api/v1/adstation/admin/auction-decisions`)
   */
  async listAuctionDecisions(options: {
    limit?: number;
    page?: number;
    pageSize?: number;
    slotTagId?: string;
    requestId?: string;
    search?: string;
    inventoryClass?: string;
  } = {}) {
    const page = Math.max(1, Number(options.page) || 1);
    const pageSize = Math.min(Math.max(1, Number(options.pageSize || options.limit) || 100), 200);
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [];
    if (options.slotTagId) conditions.push(eq(adsAuctionDecisions.slotTagId, options.slotTagId));
    if (options.requestId) conditions.push(eq(adsAuctionDecisions.requestId, options.requestId));
    if (options.inventoryClass && options.inventoryClass !== 'all') {
      conditions.push(eq(adsAuctionDecisions.inventoryClass, options.inventoryClass as any));
    }
    if (options.search && options.search.trim()) {
      const q = `%${options.search.trim()}%`;
      conditions.push(
        or(
          ilike(adsAuctionDecisions.slotTagId, q),
          sql`${adsAuctionDecisions.requestId}::text ILIKE ${q}`,
          ilike(adsAuctionDecisions.inventoryClass, q),
          sql`${adsAuctionDecisions.winnerCampaignId}::text ILIKE ${q}`,
          sql`${adsAuctionDecisions.runnerUpCampaignId}::text ILIKE ${q}`,
        ),
      );
    }

    const whereClause = conditions.length === 1 ? conditions[0] : conditions.length > 1 ? and(...conditions) : undefined;

    const [countResult] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(adsAuctionDecisions)
      .where(whereClause);

    const total = countResult?.count || 0;

    const rows = await this.db
      .select()
      .from(adsAuctionDecisions)
      .where(whereClause)
      .orderBy(desc(adsAuctionDecisions.createdAt), desc(adsAuctionDecisions.id))
      .limit(pageSize)
      .offset(offset);

    // Drizzle schema uses BigInt for billingPriceNanos which crashes JSON.stringify if returned raw
    const items = rows.map((row) => ({
      ...row,
      billingPriceNanos:
        typeof row.billingPriceNanos === 'bigint'
          ? row.billingPriceNanos.toString()
          : row.billingPriceNanos,
    }));

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getAuctionDecision(requestId: string) {
    const [row] = await this.db
      .select()
      .from(adsAuctionDecisions)
      .where(eq(adsAuctionDecisions.requestId, requestId))
      .limit(1);
    if (!row) return null;

    // Fetch correlated site and slot if available
    let website: any = null;
    let slot: any = null;
    if (row.websiteId) {
      const [w] = await this.db
        .select({ id: adsPromoterWebsites.id, domain: adsPromoterWebsites.domain, policyStatus: adsPromoterWebsites.policyStatus, verificationStatus: adsPromoterWebsites.verificationStatus })
        .from(adsPromoterWebsites)
        .where(eq(adsPromoterWebsites.id, row.websiteId))
        .limit(1);
      website = w || null;
    }
    if (row.slotId) {
      const [s] = await this.db
        .select({ id: adstationSlots.id, name: adstationSlots.name, format: adstationSlots.format, lifecycleStatus: adstationSlots.lifecycleStatus, installationStatus: adstationSlots.installationStatus })
        .from(adstationSlots)
        .where(eq(adstationSlots.id, row.slotId))
        .limit(1);
      slot = s || null;
    }

    const paidAds = await this.paidAdsStatus();
    let pricingBreakdown: Record<string, unknown> | null = null;
    if (row.inventoryClass === 'paid' && row.opportunityReservationId && row.serveId) {
      const result = await this.db.execute(sql`
        SELECT r.id AS "reservationId", r.state AS "reservationState",
          r.reserved_nanos::text AS "reservedNanos", r.settled_at AS "reservationSettledAt",
          r.policy_snapshot->'policy'->>'pctrBasisPoints' AS "pctrBasisPoints",
          r.policy_snapshot->'decision'->>'winnerScoreMicros' AS "winnerScoreMicros",
          r.policy_snapshot->'decision'->>'secondPriceMicros' AS "secondPriceMicros",
          c.id AS "claimId", c.price_nanos::text AS "claimPriceNanos", b.status AS "batchStatus",
          CASE WHEN b.status='completed' AND debit.id IS NOT NULL THEN i.billed_usd_cents::text END AS "settledDebitCents",
          CASE WHEN b.status='completed' AND debit.id IS NOT NULL THEN i.earned_usd_cents::text END AS "publisherEarningsCents",
          i.clearance_status AS "publisherClearanceStatus"
        FROM ads_opportunity_reservations r
        LEFT JOIN ads_settlement_claims c ON c.serve_id=r.serve_id AND c.escrow_id=r.escrow_id
        LEFT JOIN ads_settlement_batches b ON b.id=c.batch_id
        LEFT JOIN ads_promoter_settlement_items i ON i.batch_id=b.id AND i.idempotency_key='ads-item:v3:'||c.interaction_id::text
        LEFT JOIN billing_transactions debit ON debit.reference='ads-spend-v3-'||b.id::text AND debit.type='ads_spend' AND debit.status='completed'
        WHERE r.id=${row.opportunityReservationId} AND r.opportunity_id=${row.requestId}
          AND r.serve_id=${row.serveId} AND r.campaign_id=${row.winnerCampaignId} AND NOT r.is_simulated
        LIMIT 1`);
      const [billing] = result.rows;
      if (billing) {
        const winner = Array.isArray(row.evaluatedCandidates) ? row.evaluatedCandidates.find((candidate: any) =>
          candidate.campaignId === row.winnerCampaignId && candidate.creativeId === row.winnerCreativeId) : undefined;
        pricingBreakdown = {
          ...billing,
          bidUsdCents: typeof winner?.bidUsdCents === 'number' && Number.isSafeInteger(winner.bidUsdCents) ? winner.bidUsdCents : null,
          billingUnit: row.pricingModel === 'cpc' ? 'eligible click' : row.pricingModel === 'cpm' ? 'eligible viewable impression' : null,
          clearingBasis: row.eligibleGroupCount === 1 ? 'single_group_reserve' : row.runnerUpCampaignId ? 'runner_up_with_floor' : null,
        };
      }
    }

    return {
      ...row,
      website,
      slot,
      paidAds,
      pricingBreakdown,
      billingPriceNanos:
        typeof row.billingPriceNanos === 'bigint'
          ? row.billingPriceNanos.toString()
          : row.billingPriceNanos,
    };
  }

  /**
   * Admin / Compliance: List promoter websites with search, status filters, and pagination
   */
  async adminListWebsites(
    page = 1,
    pageSize = 25,
    search?: string,
    policyStatus?: string,
    verificationStatus?: string,
    sortBy = 'createdAt',
    sortDirection = 'desc',
  ) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new BadRequestException('Invalid pagination parameters.');
    }
    const eligibility = sql<string>`case
      when ${adsPromoterWebsites.isSuspended} or not ${adsPromoterWebsites.isActive} then 'blocked'
      when ${adsPromoterWebsites.verificationStatus} <> 'verified'
        or ${adsPromoterWebsites.verificationExpiresAt} is null then 'unverified'
      when ${adsPromoterWebsites.policyStatus} in ('pending_approval', 'testing') then 'pending_approval'
      when ${adsPromoterWebsites.policyStatus} <> 'approved' then 'blocked'
      else 'eligible'
    end`;
    const columns = {
      createdAt: adsPromoterWebsites.createdAt,
      domain: sql`lower(${adsPromoterWebsites.domain})`,
      promoter: sql`lower(nullif(${schema.users.email}, ''))`,
      verificationStatus: adsPromoterWebsites.verificationStatus,
      policyStatus: sql`${adsPromoterWebsites.policyStatus}::text`,
      paidEligibility: eligibility,
      slots: sql`(select count(*) from ${adstationSlots} where ${adstationSlots.websiteId} = ${adsPromoterWebsites.id})`,
    };
    if (!Object.hasOwn(columns, sortBy) || (sortDirection !== 'asc' && sortDirection !== 'desc')) {
      throw new BadRequestException('Invalid website sort parameters.');
    }
    const column = columns[sortBy as keyof typeof columns];
    const sortOrder = sortDirection === 'asc' ? asc(column) : desc(column);
    const cleanSearch = search?.trim();
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`SET LOCAL statement_timeout='8s'`);

      const conditions: any[] = [];
      if (cleanSearch) {
        conditions.push(
          sql`(${adsPromoterWebsites.domain} ILIKE ${'%' + cleanSearch + '%'} OR ${adsPromoterWebsites.url} ILIKE ${'%' + cleanSearch + '%'} OR ${schema.users.email} ILIKE ${'%' + cleanSearch + '%'} OR ${adsPromoterWebsites.id}::text ILIKE ${'%' + cleanSearch + '%'})`
        );
      }
      if (policyStatus && policyStatus !== 'all') {
        conditions.push(eq(adsPromoterWebsites.policyStatus, policyStatus as any));
      }
      if (verificationStatus && verificationStatus !== 'all') {
        conditions.push(eq(adsPromoterWebsites.verificationStatus, verificationStatus as any));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const rows = await tx
        .select({
          id: adsPromoterWebsites.id,
          domain: adsPromoterWebsites.domain,
          url: adsPromoterWebsites.url,
          promoterId: adsPromoterWebsites.promoterId,
          promoterEmail: schema.users.email,
          verificationStatus: adsPromoterWebsites.verificationStatus,
          verificationMethod: adsPromoterWebsites.verificationMethod,
          verifiedAt: adsPromoterWebsites.verifiedAt,
          verificationExpiresAt: adsPromoterWebsites.verificationExpiresAt,
          policyStatus: adsPromoterWebsites.policyStatus,
          policyRevision: adsPromoterWebsites.policyRevision,
          reviewNote: adsPromoterWebsites.reviewNote,
          reviewedAt: adsPromoterWebsites.reviewedAt,
          isActive: adsPromoterWebsites.isActive,
          isSuspended: adsPromoterWebsites.isSuspended,
          createdAt: adsPromoterWebsites.createdAt,
          updatedAt: adsPromoterWebsites.updatedAt,
          paidEligibility: eligibility,
        })
        .from(adsPromoterWebsites)
        .leftJoin(schema.adsPromoters, eq(adsPromoterWebsites.promoterId, schema.adsPromoters.id))
        .leftJoin(schema.users, eq(schema.adsPromoters.userId, schema.users.id))
        .where(whereClause)
        .orderBy(sql`${sortOrder} nulls last`, desc(adsPromoterWebsites.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);

      const [totalRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(adsPromoterWebsites)
        .leftJoin(schema.adsPromoters, eq(adsPromoterWebsites.promoterId, schema.adsPromoters.id))
        .leftJoin(schema.users, eq(schema.adsPromoters.userId, schema.users.id))
        .where(whereClause);

      // Get slot counts for returned websites
      const siteIds = rows.map((r: any) => r.id);
      const slotCounts = siteIds.length > 0
        ? await tx
            .select({
              websiteId: adstationSlots.websiteId,
              totalSlots: sql<number>`count(*)::int`,
              activeSlots: sql<number>`count(*) filter (where ${adstationSlots.isActive} = true)::int`,
            })
            .from(adstationSlots)
            .where(inArray(adstationSlots.websiteId, siteIds))
            .groupBy(adstationSlots.websiteId)
        : [];

      const slotMap = new Map<string, { total: number; active: number }>();
      for (const sc of slotCounts) {
        slotMap.set(sc.websiteId, { total: sc.totalSlots || 0, active: sc.activeSlots || 0 });
      }

      const items = rows.map((site: any) => {
        const counts = slotMap.get(site.id);
        return { ...site, slotCount: counts?.total ?? 0, activeSlotCount: counts?.active ?? 0 };
      });

      return {
        items,
        page,
        pageSize,
        total: totalRow?.count ?? 0,
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  /**
   * Admin / Compliance: Get full inspection details for a single promoter website
   */
  async adminGetWebsite(websiteId: string) {
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`SET LOCAL statement_timeout='8s'`);

      const [site] = await tx
        .select({
          id: adsPromoterWebsites.id,
          domain: adsPromoterWebsites.domain,
          url: adsPromoterWebsites.url,
          promoterId: adsPromoterWebsites.promoterId,
          promoterEmail: schema.users.email,
          verificationToken: adsPromoterWebsites.verificationToken,
          verificationStatus: adsPromoterWebsites.verificationStatus,
          verificationMethod: adsPromoterWebsites.verificationMethod,
          verifiedAt: adsPromoterWebsites.verifiedAt,
          verificationExpiresAt: adsPromoterWebsites.verificationExpiresAt,
          lastVerificationAttemptAt: adsPromoterWebsites.lastVerificationAttemptAt,
          verificationErrorMessage: adsPromoterWebsites.verificationErrorMessage,
          deliveryPreference: adsPromoterWebsites.deliveryPreference,
          considerationSlotActive: adsPromoterWebsites.considerationSlotActive,
          considerationSlotVerifiedAt: adsPromoterWebsites.considerationSlotVerifiedAt,
          policyStatus: adsPromoterWebsites.policyStatus,
          policyRevision: adsPromoterWebsites.policyRevision,
          reviewNote: adsPromoterWebsites.reviewNote,
          reviewedBy: adsPromoterWebsites.reviewedBy,
          reviewedAt: adsPromoterWebsites.reviewedAt,
          trustScore: adsPromoterWebsites.trustScore,
          isActive: adsPromoterWebsites.isActive,
          isSuspended: adsPromoterWebsites.isSuspended,
          suspensionReason: adsPromoterWebsites.suspensionReason,
          createdAt: adsPromoterWebsites.createdAt,
          updatedAt: adsPromoterWebsites.updatedAt,
        })
        .from(adsPromoterWebsites)
        .leftJoin(schema.adsPromoters, eq(adsPromoterWebsites.promoterId, schema.adsPromoters.id))
        .leftJoin(schema.users, eq(schema.adsPromoters.userId, schema.users.id))
        .where(eq(adsPromoterWebsites.id, websiteId))
        .limit(1);

      if (!site) throw new NotFoundException('Website not found.');

      // Fetch associated slots
      const slots = await tx
        .select()
        .from(adstationSlots)
        .where(eq(adstationSlots.websiteId, websiteId))
        .orderBy(desc(adstationSlots.createdAt));

      // Fetch audit history
      const history = await tx
        .select()
        .from(adsSupplyStateHistory)
        .where(and(eq(adsSupplyStateHistory.entityType, 'website'), eq(adsSupplyStateHistory.entityId, websiteId)))
        .orderBy(desc(adsSupplyStateHistory.createdAt))
        .limit(50);

      // Evaluate delivery readiness report
      const now = new Date();
      const report = readinessReport('website', websiteId, now);
      websiteReadiness(report, site, now, true);

      return {
        website: site,
        slots,
        history,
        readiness: report.result(),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  /** Staff: read the code of any slot, to send to the person who runs the website. Changes nothing. */
  async adminGetSlotEmbed(slotId: string) {
    const [row] = await this.db
      .select({ slot: adstationSlots, website: adsPromoterWebsites })
      .from(adstationSlots)
      .innerJoin(adsPromoterWebsites, eq(adsPromoterWebsites.id, adstationSlots.websiteId))
      .where(eq(adstationSlots.id, slotId))
      .limit(1);
    if (!row) throw new NotFoundException('Ad slot not found');
    const { slot, website } = row;
    return {
      slotId: slot.id,
      slotTagId: slot.slotTagId,
      domain: website.domain,
      ownershipVerified: website.verificationStatus === 'verified' && !!website.verificationExpiresAt && website.promoterId === slot.promoterId,
      retired: !!slot.retiredAt,
      ...buildSlotEmbed(slot, website),
    };
  }

  /**
   * Staff: look for ad views in the last 24 hours and mark the slot as installed when there are some.
   * No views can mean a quiet website, so without them this changes nothing: one click must not stop a paying slot.
   */
  async adminCheckSlotInstallation(slotId: string) {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);

      const [slot] = await tx
        .select()
        .from(adstationSlots)
        .where(eq(adstationSlots.id, slotId))
        .for('update')
        .limit(1);

      if (!slot) {
        throw new NotFoundException('AdStation slot not found');
      }
      if (slot.retiredAt) throw new BadRequestException('Retired slots cannot be checked.');

      const [website] = await tx
        .select()
        .from(adsPromoterWebsites)
        .where(eq(adsPromoterWebsites.id, slot.websiteId))
        .for('share')
        .limit(1);

      if (!website) {
        throw new NotFoundException('Parent website not found');
      }

      if (website.verificationStatus !== 'verified' || !website.verificationExpiresAt) {
        throw new BadRequestException('Parent website domain ownership is not verified or has expired.');
      }
      if (website.isSuspended || website.policyStatus === 'suspended') {
        throw new ForbiddenException('Parent website is suspended');
      }

      const [serveStats] = await tx
        .select({
          serveCount: sql<number>`count(*)::int`,
          lastServedAt: sql<Date | null>`max(${adsServes.servedAt})`,
        })
        .from(adsServes)
        .where(
          and(
            eq(adsServes.slotHandle, slot.slotTagId),
            gte(adsServes.servedAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
          ),
        );

      const [interactionStats] = await tx
        .select({
          renderCount: sql<number>`count(*) filter (where ${adsInteractions.type} = 'render')::int`,
          impressionCount: sql<number>`count(*) filter (where ${adsInteractions.type} in ('impression', 'viewable_impression'))::int`,
        })
        .from(adsInteractions)
        .where(
          and(
            eq(adsInteractions.slotId, slot.id),
            gte(adsInteractions.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
          ),
        );

      const totalServes = serveStats?.serveCount || 0;
      const totalRenders =
        (interactionStats?.renderCount || 0) +
        (interactionStats?.impressionCount || 0);
      const directRenders = canShowDirectAds(slot.slotType)
        ? await countDirectRenders(tx, slot.id, new Date(Date.now() - 24 * 60 * 60 * 1000)) : 0;
      const isInstalled = (totalServes > 0 && totalRenders > 0) || directRenders > 0;
      const nextLifecycleStatus = lifecycleAfterInstallationCheck(slot, website.policyStatus, isInstalled);

      const diagnostic = isInstalled
        ? `Verified embed activity on ${website.domain}: ${totalServes + directRenders} ad serve(s), ${totalRenders + directRenders} render/impression beacon(s).`
        : totalServes > 0
          ? `Ad requests detected on ${website.domain}, but no render receipt has been received. Check delivery errors and load the publisher page again.`
          : `No ad requests received yet for slot tag "${slot.slotTagId}" on https://${website.domain}. Ensure the slot snippet is embedded and traffic is loading the page.`;

      if (!isInstalled) {
        return {
          isInstalled,
          changed: false,
          installationStatus: slot.installationStatus,
          lifecycleStatus: slot.lifecycleStatus,
          serveCount: totalServes,
          renderBeaconCount: totalRenders,
          lastServedAt: serveStats?.lastServedAt || null,
          diagnostic,
          slot,
        };
      }

      const [updatedSlot] = await tx
        .update(adstationSlots)
        .set({
          installationStatus: 'verified',
          installationCheckedAt: new Date(),
          installationDiagnostic: diagnostic,
          lifecycleStatus: nextLifecycleStatus,
          isConsiderationVerified: slot.isConsiderationSlot || slot.isConsiderationVerified,
          considerationLastCheckedAt: slot.isConsiderationSlot
            ? new Date()
            : slot.considerationLastCheckedAt,
          updatedAt: new Date(),
        })
        .where(eq(adstationSlots.id, slot.id))
        .returning();

      if (slot.isConsiderationSlot) {
        await tx
          .update(adsPromoterWebsites)
          .set({
            considerationSlotActive: true,
            considerationSlotVerifiedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(adsPromoterWebsites.id, website.id));
      }

      return {
        isInstalled,
        changed: true,
        installationStatus: updatedSlot.installationStatus,
        lifecycleStatus: updatedSlot.lifecycleStatus,
        serveCount: totalServes,
        renderBeaconCount: totalRenders,
        lastServedAt: serveStats?.lastServedAt || null,
        diagnostic,
        slot: updatedSlot,
      };
    });
  }


  /**
   * Admin: Transition slot lifecycle (e.g. testing -> active) with prerequisite validation and audit trail.
   */
  async adminUpdateSlotLifecycle(
    slotId: string,
    targetLifecycle: 'active' | 'testing' | 'paused' | 'suspended',
    reason: string | undefined,
    reviewerId?: string,
  ) {
    if (!['active', 'testing', 'paused', 'suspended'].includes(targetLifecycle)) {
      throw new BadRequestException('Invalid target lifecycle status');
    }
    if (reason !== undefined && typeof reason !== 'string') throw new BadRequestException('Invalid reason.');
    const note = reason?.trim();
    if (!note && targetLifecycle !== 'active') {
      throw new BadRequestException('Give a reason when you take an ad slot out of delivery.');
    }

    return this.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);

      const [slot] = await tx
        .select()
        .from(adstationSlots)
        .where(eq(adstationSlots.id, slotId))
        .for('update')
        .limit(1);

      if (!slot) {
        throw new NotFoundException('AdStation slot not found');
      }

      if (slot.lifecycleStatus === targetLifecycle) {
        return { message: `Slot is already in ${targetLifecycle} lifecycle`, slot };
      }

      if(slot.retiredAt)throw new BadRequestException('Retired slots cannot be resumed.');

      const [website] = await tx
        .select()
        .from(adsPromoterWebsites)
        .where(eq(adsPromoterWebsites.id, slot.websiteId))
        .for('share')
        .limit(1);

      if (!website) {
        throw new NotFoundException('Parent website not found');
      }

      // If activating, validate all supply prerequisites
      if (targetLifecycle === 'active') {
        if (website.verificationStatus !== 'verified' || !website.verificationExpiresAt) {
          throw new BadRequestException('Cannot activate slot: Parent website domain ownership verification is absent or expired.');
        }
        if (website.policyStatus !== 'approved') {
          throw new BadRequestException(`Cannot activate slot: Parent website suitability policy is "${website.policyStatus}". Must be "approved".`);
        }
        if (website.isSuspended) {
          throw new ForbiddenException('Cannot activate slot: Parent website is suspended.');
        }
        if (slot.slotType === 'direct') {
          const readiness = evaluateDirectSlotReadiness(slot, website);
          if (!readiness.liveEligible) {
            throw new BadRequestException(
              `Cannot activate direct ad slot: ${readiness.blockerReasons.join(' ')}`,
            );
          }
        } else if (slot.installationStatus !== 'verified') {
          throw new BadRequestException(`Cannot activate slot: Slot installation status is "${slot.installationStatus}". Verified embed telemetry is required.`);
        }
      }

      const previousLifecycle = slot.lifecycleStatus;
      const [updatedSlot] = await tx
        .update(adstationSlots)
        .set({
          lifecycleStatus: targetLifecycle,
          isActive: targetLifecycle === 'active' || targetLifecycle === 'testing',
          updatedAt: new Date(),
        })
        .where(eq(adstationSlots.id, slotId))
        .returning();

      // Record immutable audit history
      await tx.insert(adsSupplyStateHistory).values({
        entityType: 'slot',
        entityId: slotId,
        dimension: 'lifecycle_status',
        fromState: previousLifecycle,
        toState: targetLifecycle,
        actorId: reviewerId || null,
        actorRole: 'ads_admin',
        reason: note || `Slot set to ${targetLifecycle}`,
      });

      return {
        message: `Slot lifecycle transitioned from ${previousLifecycle} to ${targetLifecycle}.`,
        previousLifecycle,
        currentLifecycle: targetLifecycle,
        slot: updatedSlot,
      };
    });
  }

  /**
   * Admin: Manual review approval/rejection for an AdStation Direct Ad Slot on its current material revision.
   */
  async adminReviewDirectSlot(
    slotId: string,
    decision: 'approved' | 'rejected',
    reason: string | undefined,
    reviewerId?: string,
  ) {
    if (!['approved', 'rejected'].includes(decision)) throw new BadRequestException('Invalid review decision.');
    if (reason !== undefined && typeof reason !== 'string') throw new BadRequestException('Invalid reason.');
    const note = reason?.trim();
    if (!note && decision === 'rejected') throw new BadRequestException('Give a reason when you reject an ad slot.');

    return this.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);

      const [slot] = await tx
        .select()
        .from(adstationSlots)
        .where(eq(adstationSlots.id, slotId))
        .for('update')
        .limit(1);

      if (!slot) {
        throw new NotFoundException('AdStation slot not found');
      }

      if (!canShowDirectAds(slot.slotType)) {
        throw new BadRequestException('This decision applies only to slots that can show sponsor ads.');
      }
      if(slot.retiredAt)throw new BadRequestException('Retired slots cannot be reviewed or resumed.');

      const [website] = await tx
        .select()
        .from(adsPromoterWebsites)
        .where(eq(adsPromoterWebsites.id, slot.websiteId))
        .for('share')
        .limit(1);

      const nextLifecycle =
        // A shared slot keeps showing Network ads when its sponsor ads are blocked.
        decision === 'rejected' && slot.slotType === 'direct' && slot.lifecycleStatus === 'active'
          ? 'testing'
          : slot.lifecycleStatus;

      const [updatedSlot] = await tx
        .update(adstationSlots)
        .set({
          manualReviewStatus: decision,
          approvedRevision: decision === 'approved' ? slot.policyRevision : null,
          reviewedAt: new Date(),
          reviewedBy: reviewerId || null,
          reviewReason: note || null,
          lifecycleStatus: nextLifecycle,
          updatedAt: new Date(),
        })
        .where(eq(adstationSlots.id, slotId))
        .returning();

      await tx.insert(adsSupplyStateHistory).values({
        entityType: 'slot',
        entityId: slotId,
        dimension: 'manual_review_status',
        fromState: slot.manualReviewStatus,
        toState: decision,
        actorId: reviewerId || null,
        actorRole: 'ads_admin',
        reason: `Revision ${slot.policyRevision} ${decision}${note ? `: ${note}` : ''}`,
      });

      return {
        message: `Direct ad slot revision ${slot.policyRevision} marked as ${decision}.`,
        slot: updatedSlot,
        adstationReadiness: evaluateDirectSlotReadiness(updatedSlot, website),
      };
    });
  }
}

import { Injectable, Inject, NotFoundException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adstationSlots, adstationDirectCampaigns, adstationDirectCampaignSlots, adstationTermsAcceptances, adsMediaAssets, adsPromoters, adsPromoterWebsites } from '@crimfig/database/schema';
import { and, eq, desc, inArray, or, sql } from 'drizzle-orm';

import { PublisherSlotsService } from '../publisher-inventory/publisher-slots.service';
import { chosenSlotIds } from './deal-slots';
import { evaluateDirectSlotReadiness } from './adstation-gating';
import { canShowDirectAds, hasNetworkSupply, isNetworkDeliveryMode, type NetworkDeliveryMode } from './network-delivery-mode';
import { eligibleImageSizes, type selectGeneralSlotImage } from '../uploads/image-ad-presets';
export type { CreateAdstationSlotDto, UpdateAdstationSlotDto } from '../publisher-inventory/publisher-slots.service';

export interface CreateDirectCampaignDto {
  websiteId: string;
  slotId?: string;
  /** Takes precedence over slotId. Neither means every AdStation slot. */
  slotIds?: string[];
  clientName: string;
  campaignTitle: string;
  destinationUrl: string;
  headline?: string;
  imageUrl?: string;
  mediaAssetId?: string;
  videoUrl?: string;
  targetImpressions?: number;
  startsAt?: Date;
  endsAt?: Date;
}

export const ADSTATION_TERMS_VERSION = '1.0.0';

@Injectable()
export class AdstationService extends PublisherSlotsService {
  constructor(
    @Inject(DATABASE_TOKEN)
    db: NodePgDatabase<typeof schema>,
  ) { super(db); }

  /**
   * Verify Consideration Slot (PLAN-0018 Section 2.1)
   */
  async verifyConsiderationSlot(
    promoterId: string,
    websiteId: string,
    slotId: string,
  ) {
    const [slot] = await this.db
      .select()
      .from(adstationSlots)
      .where(
        and(
          eq(adstationSlots.id, slotId),
          eq(adstationSlots.websiteId, websiteId),
          eq(adstationSlots.promoterId, promoterId),
        ),
      )
      .limit(1);

    if (!slot) {
      throw new NotFoundException('AdStation slot not found');
    }

    if (!slot.isConsiderationSlot && slot.slotType !== 'consideration') {
      throw new BadRequestException(
        'Slot is not designated as a consideration slot',
      );
    }

    const result = await this.checkSlotInstallation(promoterId, slotId);
    if (!result.isInstalled) throw new BadRequestException('A recent real render receipt is required before verifying this placement.');

    return {
      status: 'verified',
      slot: result.slot,
    };
  }

  /**
   * Update Account Delivery Preference (PLAN-0018 Section 2.2)
   */
  async updateDeliveryPreference(
    promoterId: string,
    websiteId: string,
    preference: NetworkDeliveryMode,
  ) {
    if (!isNetworkDeliveryMode(preference)) {
      throw new BadRequestException('Choose Off, Low, Medium, High, or Full.');
    }
    if (preference === 'off') {
      const slots = await this.db.select().from(adstationSlots)
        .where(and(eq(adstationSlots.websiteId, websiteId), eq(adstationSlots.promoterId, promoterId)));
      if (!hasNetworkSupply({ id: websiteId, deliveryPreference: 'off' }, slots)) {
        throw new ConflictException('Network ads can be turned off only when another active slot on this website shows them. Choose Low instead.');
      }
    }
    const [updated] = await this.db
      .update(adsPromoterWebsites)
      .set({
        deliveryPreference: preference,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(adsPromoterWebsites.id, websiteId),
          eq(adsPromoterWebsites.promoterId, promoterId),
        ),
      )
      .returning();

    if (!updated) {
      throw new NotFoundException('Website not found');
    }

    return {
      status: 'success',
      deliveryPreference: updated.deliveryPreference,
    };
  }

  /**
   * List Direct Campaigns (100% revenue to site owner; 0% CF commission)
   */
  async getDirectCampaigns(promoterId: string, websiteId?: string) {
    const rows = await this.db
      .select({ deal: adstationDirectCampaigns, asset: adsMediaAssets,
        extraSlots: sql<string[]>`ARRAY(SELECT ${adstationDirectCampaignSlots.slotId} FROM ${adstationDirectCampaignSlots}
          WHERE ${adstationDirectCampaignSlots.directCampaignId} = ${adstationDirectCampaigns.id})` })
      .from(adstationDirectCampaigns)
      .leftJoin(adsMediaAssets, eq(adsMediaAssets.id, adstationDirectCampaigns.mediaAssetId))
      .where(and(eq(adstationDirectCampaigns.promoterId, promoterId),
        websiteId ? eq(adstationDirectCampaigns.websiteId, websiteId) : undefined))
      .orderBy(desc(adstationDirectCampaigns.createdAt));
    return rows.map(({ deal: row, asset, extraSlots }) => {
      const deal = { ...row, slotIds: chosenSlotIds(row.slotId, extraSlots) };
      if (!asset || asset.status !== 'ready') return { ...deal, eligibleSizes: [] };
      const images = (asset.preparation as { renditions?: Parameters<typeof selectGeneralSlotImage>[0] } | null)?.renditions ??
        [{ url: asset.cdnUrl, width: asset.width ?? 0, height: asset.height ?? 0, bytes: asset.bytes }];
      return { ...deal, eligibleSizes: eligibleImageSizes(images) };
    });
  }

  /**
   * Create Direct Campaign
   * Enforces: CANNOT bind direct campaign to a Consideration Slot! (PLAN-0018 Section 2.1)
   */
  async createDirectCampaign(promoterId: string, dto: CreateDirectCampaignDto) {
    return this.saveDirectCampaign(promoterId, dto);
  }

  async updateDirectCampaign(promoterId: string, id: string, dto: CreateDirectCampaignDto & { status?: 'active' | 'paused' | 'archived' }) {
    return this.saveDirectCampaign(promoterId, dto, id);
  }

  private async saveDirectCampaign(promoterId: string, dto: CreateDirectCampaignDto & { status?: 'active' | 'paused' | 'archived' }, id?: string) {
    return this.db.transaction(async tx=>{
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);

    const [website] = await tx
      .select()
      .from(adsPromoterWebsites)
      .where(
        and(
          eq(adsPromoterWebsites.id, dto.websiteId),
          eq(adsPromoterWebsites.promoterId, promoterId),
        ),
      )
      .for('share').limit(1);

    if (!website) {
      throw new NotFoundException('Promoter website not found or unauthorized');
    }
    const [previous] = id ? await tx.select().from(adstationDirectCampaigns)
      .where(and(eq(adstationDirectCampaigns.id, id), eq(adstationDirectCampaigns.promoterId, promoterId),
        eq(adstationDirectCampaigns.websiteId, website.id))).for('update').limit(1) : [];
    if (id && !previous) throw new NotFoundException('Direct deal not found');
    if (previous?.status === 'archived') throw new ConflictException('Archived Direct deals cannot be changed.');
    if (previous && (dto.status === 'archived' || (dto.status === 'paused' && !dto.mediaAssetId))) {
      const [changed] = await tx.update(adstationDirectCampaigns)
        .set({ status: dto.status, updatedAt: new Date() }).where(eq(adstationDirectCampaigns.id, previous.id)).returning();
      return changed;
    }
    const startsAt = dto.startsAt ?? previous?.startsAt ?? new Date();
    if (dto.endsAt && dto.endsAt <= startsAt) throw new BadRequestException('End date must be after the start date.');

    const slotIds = dto.slotIds ? [...new Set(dto.slotIds)] : dto.slotId ? [dto.slotId] : null;
    if (slotIds) {
      if (!slotIds.length) throw new BadRequestException('Choose at least one slot, or all AdStation slots.');
      const slots = await tx
        .select()
        .from(adstationSlots)
        .where(
          and(
            inArray(adstationSlots.id, slotIds),
            eq(adstationSlots.promoterId, promoterId),
            eq(adstationSlots.websiteId, dto.websiteId),
          ),
        )
        .orderBy(adstationSlots.id).for('share');

      if (slots.length !== slotIds.length) {
        throw new NotFoundException('AdStation slot not found or unauthorized');
      }

      if (slots.some(slot => slot.retiredAt)) throw new ForbiddenException('Retired slots cannot accept direct deals.');

      if (slots.some(slot => slot.isConsiderationSlot || slot.slotType === 'consideration')) {
        throw new BadRequestException(
          'Direct deals cannot be assigned to a Consideration Slot. Consideration slots serve exclusively CrimFig network ads.',
        );
      }
    }

    let asset: typeof adsMediaAssets.$inferSelect | undefined;
    if (dto.mediaAssetId || dto.imageUrl) {
      await this.requireDirectTerms(promoterId, tx);
      const websiteSlots = await tx.select().from(adstationSlots)
        .where(and(eq(adstationSlots.websiteId, website.id), eq(adstationSlots.promoterId, promoterId)))
        .for('share');
      const liveDirectSlot = websiteSlots.some(slot => (!slotIds || slotIds.includes(slot.id)) &&
        canShowDirectAds(slot.slotType) && slot.isActive && !slot.retiredAt &&
        evaluateDirectSlotReadiness(slot, website).displayStatus === 'Live');
      if (!liveDirectSlot) throw new ForbiddenException('Turn on AdStation for a live slot to publish this ad.');
      try {
        const destination = new URL(dto.destinationUrl);
        if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password) {
          throw new Error('Invalid destination');
        }
      } catch {
        throw new BadRequestException('Enter a valid HTTP or HTTPS destination.');
      }
      const [row] = await tx.select({ asset: adsMediaAssets }).from(adsMediaAssets)
        .innerJoin(adsPromoters, eq(adsPromoters.userId, adsMediaAssets.ownerId))
        .where(and(
          eq(adsPromoters.id, promoterId),
          eq(adsMediaAssets.status, 'ready'),
          dto.mediaAssetId ? eq(adsMediaAssets.id, dto.mediaAssetId) : eq(adsMediaAssets.cdnUrl, dto.imageUrl!),
        )).limit(1);
      asset = row?.asset;
      if (!asset || !['image/jpeg', 'image/png', 'image/webp'].includes(asset.mimeType) ||
          !asset.width || asset.width < 1 || !asset.height || asset.height < 1) {
        throw new BadRequestException('Select a ready Direct ad image owned by your account.');
      }
    }

    const values = {
        promoterId,
        websiteId: dto.websiteId,
        slotId: slotIds?.[0] ?? null,
        clientName: dto.clientName,
        campaignTitle: dto.campaignTitle,
        destinationUrl: dto.destinationUrl,
        headline: dto.headline || null,
        imageUrl: asset?.cdnUrl ?? null,
        mediaAssetId: asset?.id ?? null,
        width: asset?.width ?? null,
        height: asset?.height ?? null,
        videoUrl: dto.videoUrl || null,
        targetImpressions: dto.targetImpressions || 0,
        status: dto.status ?? 'active' as const,
        startsAt,
        endsAt: dto.endsAt || null,
    };
    if (previous && !asset) throw new BadRequestException('Select a prepared Direct ad image.');
    const [campaign] = previous
      ? await tx.update(adstationDirectCampaigns).set({ ...values, updatedAt: new Date() })
        .where(eq(adstationDirectCampaigns.id, previous.id)).returning()
      : await tx.insert(adstationDirectCampaigns).values(values).returning();
    if (previous) {
      await tx.delete(adstationDirectCampaignSlots).where(eq(adstationDirectCampaignSlots.directCampaignId, previous.id));
    }
    if (slotIds && slotIds.length > 1) {
      await tx.insert(adstationDirectCampaignSlots).values(slotIds.map(slotId => ({ directCampaignId: campaign.id, slotId })));
    }

    return { ...campaign, slotIds };
    });
  }

  async websiteAnalytics(promoterId: string, websiteId: string, from: Date, to: Date) {
    const [site] = await this.db.select({ id: adsPromoterWebsites.id }).from(adsPromoterWebsites)
      .where(and(eq(adsPromoterWebsites.id, websiteId), eq(adsPromoterWebsites.promoterId, promoterId))).limit(1);
    if (!site) throw new NotFoundException('Promoter website not found');
    const result = await this.db.execute(sql`
      SELECT 'direct' AS source, slot_id AS "slotId", direct_campaign_id AS "dealId",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
        count(*) FILTER (WHERE event_type = 'viewable_impression')::float8 AS "views",
        count(*) FILTER (WHERE event_type = 'click')::float8 AS clicks
      FROM adstation_ad_events
      WHERE website_id = ${websiteId} AND idempotency_key LIKE 'direct:%'
        AND created_at >= ${from.toISOString()} AND created_at < ${to.toISOString()}
        AND (event_type = 'click' OR (event_type = 'viewable_impression' AND is_viewable AND view_duration_ms >= 1000))
      GROUP BY 2, 3, 4
      UNION ALL
      SELECT 'network', s.slot_id, NULL::uuid, to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
        count(DISTINCT s.id) FILTER (WHERE i.type = 'viewable_impression')::float8,
        count(DISTINCT s.id) FILTER (WHERE i.type = 'click')::float8
      FROM ads_interactions i JOIN ads_serves s ON s.id = i.serve_id
      WHERE s.website_id = ${websiteId} AND s.promoter_id = ${promoterId} AND s.inventory_class IN ('paid', 'bonus_promo')
        AND i.created_at >= ${from.toISOString()} AND i.created_at < ${to.toISOString()}
        AND i.is_valid AND i.assessment_status = 'validated' AND i.type IN ('click', 'viewable_impression')
      GROUP BY 2, 4
      ORDER BY 4, 2, 3`);
    const earnings = await this.db.execute(sql`
      SELECT s.slot_id AS "slotId",
        coalesce(sum(p.earned_usd_cents) FILTER (WHERE p.clearance_status = 'pending' AND b.status = 'pending'), 0)::float8 AS "pendingCents",
        coalesce(sum(p.earned_usd_cents) FILTER (WHERE p.clearance_status = 'cleared' AND b.status = 'completed'), 0)::float8 AS "clearedCents"
      FROM ads_promoter_settlement_items p
      JOIN billing_transactions b ON b.id = p.billing_transaction_id
      JOIN ads_settlement_claims c ON c.batch_id = p.batch_id AND c.promoter_id = p.promoter_id
        AND p.idempotency_key = 'ads-item:v3:' || c.interaction_id::text
      JOIN ads_interactions i ON i.id = c.interaction_id
      JOIN ads_serves s ON s.id = c.serve_id AND s.id = i.serve_id AND s.promoter_id = c.promoter_id
      WHERE p.promoter_id = ${promoterId} AND s.website_id = ${websiteId} AND s.inventory_class = 'paid'
        AND i.created_at >= ${from.toISOString()} AND i.created_at < ${to.toISOString()}
      GROUP BY s.slot_id`);
    return { rows: result.rows, earnings: earnings.rows };
  }

  async adminDirectCampaigns(websiteId?: string, status?: typeof adstationDirectCampaigns.$inferSelect['status'], search?: string) {
    return this.db.select({ deal: adstationDirectCampaigns, domain: adsPromoterWebsites.domain })
      .from(adstationDirectCampaigns).innerJoin(adsPromoterWebsites, eq(adstationDirectCampaigns.websiteId, adsPromoterWebsites.id))
      .where(and(
        websiteId ? eq(adstationDirectCampaigns.websiteId, websiteId) : undefined,
        status ? eq(adstationDirectCampaigns.status, status) : undefined,
        search ? sql`strpos(lower(${adstationDirectCampaigns.campaignTitle}), lower(${search})) > 0` : undefined,
      )).orderBy(desc(adstationDirectCampaigns.createdAt), adstationDirectCampaigns.id).limit(100);
  }

  async removeDirectCampaign(id: string, actorId: string, reason: string) {
    if (typeof reason !== 'string' || reason.trim().length < 8 || reason.trim().length > 500) {
      throw new BadRequestException('Enter a moderation reason between 8 and 500 characters.');
    }
    return this.db.transaction(async tx => {
      const [deal] = await tx.select().from(adstationDirectCampaigns)
        .where(eq(adstationDirectCampaigns.id, id)).for('update').limit(1);
      if (!deal) throw new NotFoundException('Direct deal not found');
      if (deal.status === 'archived') return deal;
      const [archived] = await tx.update(adstationDirectCampaigns).set({ status: 'archived', updatedAt: new Date() })
        .where(eq(adstationDirectCampaigns.id, id)).returning();
      await tx.insert(schema.adsSupplyStateHistory).values({
        entityType: 'direct_campaign', entityId: id, dimension: 'campaign_status',
        fromState: deal.status, toState: 'archived', actorId, actorRole: 'admin', reason: reason.trim(),
      });
      return archived;
    });
  }

  async directTerms(promoterId: string, db: Pick<NodePgDatabase<typeof schema>, 'select'> = this.db) {
    const [receipt] = await db.select({ acceptedAt: adstationTermsAcceptances.acceptedAt })
      .from(adstationTermsAcceptances)
      .where(and(
        eq(adstationTermsAcceptances.promoterId, promoterId),
        eq(adstationTermsAcceptances.termsVersion, ADSTATION_TERMS_VERSION),
      )).limit(1);
    return { version: ADSTATION_TERMS_VERSION, acceptedAt: receipt?.acceptedAt ?? null };
  }

  async requireDirectTerms(promoterId: string, db?: Pick<NodePgDatabase<typeof schema>, 'select'>) {
    if (!(await this.directTerms(promoterId, db)).acceptedAt) {
      throw new ForbiddenException('Accept the current AdStation Terms of Use first.');
    }
  }

  async acceptDirectTerms(promoterId: string, version: string) {
    if (version !== ADSTATION_TERMS_VERSION) {
      throw new ConflictException('AdStation terms have changed. Review the current version.');
    }
    await this.db.insert(adstationTermsAcceptances).values({ promoterId, termsVersion: version })
      .onConflictDoNothing();
    return this.directTerms(promoterId);
  }

  async submitDirectSlotForReview(promoterId: string, slotId: string) {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);

      const [slot] = await tx
        .select()
        .from(adstationSlots)
        .where(
          and(
            eq(adstationSlots.id, slotId),
            eq(adstationSlots.promoterId, promoterId),
          ),
        )
        .for('update')
        .limit(1);

      if (!slot) {
        throw new NotFoundException('AdStation slot not found or unauthorized');
      }

      if (slot.slotType !== 'direct') {
        throw new BadRequestException('Only Direct Ad Slots use AdStation direct review submission.');
      }

      if(slot.retiredAt)throw new ForbiddenException('Retired slots cannot be submitted for review.');

      if (slot.lifecycleStatus === 'suspended') {
        throw new ForbiddenException('Suspended slots cannot be submitted for review.');
      }

      const [website] = await tx
        .select()
        .from(adsPromoterWebsites)
        .where(eq(adsPromoterWebsites.id, slot.websiteId))
        .for('share')
        .limit(1);
      if (slot.manualReviewStatus === 'rejected') {
        throw new ForbiddenException('Crimfig staff blocked sponsor ads in this slot. Contact support to request a review.');
      }

      const nextLifecycle = slot.lifecycleStatus === 'draft' ? 'testing' : slot.lifecycleStatus;
      const [updated] = await tx
        .update(adstationSlots)
        .set({
          lifecycleStatus: nextLifecycle,
          isActive: nextLifecycle !== 'paused' && nextLifecycle !== 'disabled',
          updatedAt: new Date(),
        })
        .where(eq(adstationSlots.id, slotId))
        .returning();

      return {
        ...updated,
        adstationReadiness: evaluateDirectSlotReadiness(updated, website),
      };
    });
  }

  /**
   * Record Direct Deal Ad Event with Idempotency Deduplication (PLAN-0018 Phase 3)
   */
  async recordDirectEvent(dto: {
    promoterId?: string;
    directCampaignId: string;
    websiteId: string;
    slotId?: string;
    eventType: 'impression' | 'viewable_impression' | 'click' | 'hover';
    idempotencyKey: string;
    isViewable?: boolean;
    viewDurationMs?: number;
    ipHash?: string;
    userAgent?: string;
  }) {
    if (dto.promoterId) {
      const [campaign] = await this.db
        .select()
        .from(adstationDirectCampaigns)
        .where(
          and(
            eq(adstationDirectCampaigns.id, dto.directCampaignId),
            eq(adstationDirectCampaigns.promoterId, dto.promoterId),
            eq(adstationDirectCampaigns.websiteId, dto.websiteId),
          ),
        )
        .limit(1);

      if (!campaign) {
        throw new NotFoundException('Direct campaign not found or unauthorized');
      }
    }

    if (dto.slotId) {
      const [slot] = await this.db
        .select()
        .from(adstationSlots)
        .where(
          and(
            eq(adstationSlots.id, dto.slotId),
            eq(adstationSlots.websiteId, dto.websiteId),
          ),
        )
        .limit(1);
      if (!slot) {
        throw new NotFoundException('AdStation slot not found for website');
      }
      if (canShowDirectAds(slot.slotType)) {
        const [website] = await this.db
          .select()
          .from(adsPromoterWebsites)
          .where(eq(adsPromoterWebsites.id, dto.websiteId))
          .limit(1);
        const readiness = evaluateDirectSlotReadiness(slot, website);
        if (slot.lifecycleStatus !== 'active' || !readiness.liveEligible) {
          throw new ForbiddenException(
            `Direct Ad Slot is not eligible for live delivery: ${readiness.blockerReasons.join(' ')}`,
          );
        }
      }
    }

    const input = {
      directCampaignId: dto.directCampaignId,
      websiteId: dto.websiteId,
      slotId: dto.slotId || null,
      eventType: dto.eventType,
      idempotencyKey: dto.idempotencyKey,
      isViewable: dto.isViewable ?? false,
      viewDurationMs: dto.viewDurationMs ?? 0,
      ipHash: dto.ipHash || null,
      userAgent: dto.userAgent || null,
    };

    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      const [event] = await tx.insert(schema.adstationAdEvents).values(input)
        .onConflictDoNothing({ target: schema.adstationAdEvents.idempotencyKey })
        .returning();

      if (!event) {
        const [prior] = await tx.select().from(schema.adstationAdEvents)
          .where(eq(schema.adstationAdEvents.idempotencyKey, input.idempotencyKey));
        if (!prior || prior.directCampaignId !== input.directCampaignId.toLowerCase() ||
            prior.websiteId !== input.websiteId.toLowerCase() || prior.slotId !== (input.slotId?.toLowerCase() ?? null) ||
            prior.eventType !== input.eventType || prior.isViewable !== input.isViewable ||
            prior.viewDurationMs !== input.viewDurationMs) {
          throw new ConflictException('Direct event identity changed');
        }
        return { status: 'duplicate_ignored', eventId: prior.id };
      }

      const impression = event.eventType === 'impression' ||
        (event.eventType === 'viewable_impression' && !input.idempotencyKey.startsWith('direct:'));
      if (impression || event.eventType === 'click') {
        await tx.update(adstationDirectCampaigns).set({
          ...(impression
            ? { deliveredImpressions: sql`${adstationDirectCampaigns.deliveredImpressions} + 1` }
            : { deliveredClicks: sql`${adstationDirectCampaigns.deliveredClicks} + 1` }),
          updatedAt: new Date(),
        }).where(eq(adstationDirectCampaigns.id, event.directCampaignId));
      }

      return { status: 'recorded', eventId: event.id };
    }, { isolationLevel: 'read committed' });
  }

  /**
   * Consideration Slot 48-Hour Grace State Machine (PLAN-0018 Phase 6)
   */
  async checkConsiderationSlotHealth(websiteId: string, promoterId?: string) {
    const [website] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(
        promoterId
          ? and(
              eq(adsPromoterWebsites.id, websiteId),
              eq(adsPromoterWebsites.promoterId, promoterId),
            )
          : eq(adsPromoterWebsites.id, websiteId),
      )
      .limit(1);

    if (!website) {
      throw new NotFoundException('Website not found');
    }

    const considerationSlots = await this.db
      .select()
      .from(adstationSlots)
      .where(
        and(
          eq(adstationSlots.websiteId, websiteId),
          eq(adstationSlots.isConsiderationSlot, true),
          eq(adstationSlots.isActive, true),
        ),
      );

    const hasHealthyConsideration = considerationSlots.some(
      (s) => s.isConsiderationVerified,
    );

    if (hasHealthyConsideration) {
      if (website.considerationSlotActive === false) {
        await this.db
          .update(adsPromoterWebsites)
          .set({
            considerationSlotActive: true,
            suspensionReason: null,
            updatedAt: new Date(),
          })
          .where(eq(adsPromoterWebsites.id, websiteId));
      }
      return {
        status: 'healthy',
        considerationVerified: true,
        graceActive: false,
      };
    }

    const referenceTime =
      website.considerationSlotVerifiedAt ||
      website.lastVerificationAttemptAt ||
      website.createdAt;
    const gracePeriodMs = 48 * 60 * 60 * 1000;
    const elapsedMs = Date.now() - new Date(referenceTime).getTime();
    const graceRemainingHours = Math.max(
      0,
      Math.round((gracePeriodMs - elapsedMs) / (60 * 60 * 1000)),
    );

    if (elapsedMs > gracePeriodMs) {
      await this.db
        .update(adsPromoterWebsites)
        .set({
          considerationSlotActive: false,
          isSuspended: true,
          policyStatus: 'suspended',
          suspensionReason:
            'Consideration slot requirement unfulfilled past 48-hour grace window.',
          updatedAt: new Date(),
        })
        .where(eq(adsPromoterWebsites.id, websiteId));

      return {
        status: 'suspended',
        considerationVerified: false,
        graceActive: false,
        graceRemainingHours: 0,
        reason:
          'Consideration slot requirement unfulfilled past 48-hour grace window.',
      };
    }

    return {
      status: 'pending_review_grace',
      considerationVerified: false,
      graceActive: true,
      graceRemainingHours,
      reason: `Consideration slot unverified. Please configure tag within ${graceRemainingHours} hours to avoid suspension.`,
    };
  }

}

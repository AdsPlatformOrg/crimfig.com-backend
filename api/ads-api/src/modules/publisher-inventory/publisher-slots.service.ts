import { readinessReport, websiteReadiness, installationReadiness } from '../delivery/readiness-report';
import { openAdTypes, paidAdsSwitchedOn } from '@crimfig/shared';
import { paidDeliveryReadiness, slotDeliveryDiagnostics } from '../delivery/paid-delivery-policy';
import { Injectable, Inject, NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adstationSlots, adsPromoterWebsites, adsServes, adsInteractions, adsSupplyStateHistory } from '@crimfig/database/schema';
import { and, eq, desc, gte, sql, or } from 'drizzle-orm';
import * as crypto from 'crypto';
import { normalizeSlotPresetPolicy, CURRENT_IMAGE_PRESETS_POLICY_VERSION } from '../uploads/image-ad-presets';
import { evaluateDirectSlotReadiness } from '../adstation/adstation-gating';
import { dealRunsInSlot, dealUnfinished } from '../adstation/deal-slots';
import { countDirectRenders, lifecycleAfterInstallationCheck } from './installation-evidence';
import { canShowDirectAds, effectiveNetworkDeliveryMode, hasNetworkSupply, isNetworkDeliveryMode, resolveNetworkDeliveryMode } from '../adstation/network-delivery-mode';

export interface CreateAdstationSlotDto {
  websiteId: string;
  name: string;
  slotType: 'consideration' | 'direct' | 'network' | 'hybrid';
  format?: string;
  slotDeliveryPreference?: string | null;
  politicalAdsEnabled?: boolean;
  lifecycleStatus?: 'draft' | 'testing';
  width?: number;
  height?: number;
  responsive?: boolean;
  allowedAdTypes?: string[];
  allowedPresetIds?: string[];
}

export interface UpdateAdstationSlotDto {
  name?: string;
  format?: string;
  slotDeliveryPreference?: string | null;
  /** Turns the owner's sponsor ads on or off for a Network slot. */
  adstationEnabled?: boolean;
  lifecycleStatus?: 'draft' | 'testing' | 'active' | 'paused' | 'disabled';
  width?: number|null;
  height?: number|null;
  responsive?: boolean;
  allowedAdTypes?: string[];
  allowedPresetIds?: string[];
}

function validateDirectDeliveryMode(mode: unknown) {
  if (mode != null && !isNetworkDeliveryMode(mode)) {
    throw new BadRequestException('Choose Inherit, Off, Low, Medium, High, or Full.');
  }
}

/** Website-wide deals run in every AdStation slot, so the last such slot cannot be removed under them. */
async function assertNoDirectCommitments(tx: any, slot: typeof adstationSlots.$inferSelect) {
  const deals: { slotId: string | null }[] = await tx.select({ slotId: schema.adstationDirectCampaigns.slotId }).from(schema.adstationDirectCampaigns)
    .where(and(eq(schema.adstationDirectCampaigns.websiteId, slot.websiteId), eq(schema.adstationDirectCampaigns.status, 'active'), dealUnfinished(), dealRunsInSlot(slot.id)));
  if (deals.some(deal => deal.slotId !== null)) {
    throw new ConflictException('Pause or move the active sponsor deals in this slot first.');
  }
  if (!canShowDirectAds(slot.slotType) || !deals.length) return;
  const siblings: (typeof adstationSlots.$inferSelect)[] = await tx.select().from(adstationSlots).where(eq(adstationSlots.websiteId, slot.websiteId));
  if (!siblings.some(item => item.id !== slot.id && !item.retiredAt && item.isActive && item.lifecycleStatus === 'active' && canShowDirectAds(item.slotType))) {
    throw new ConflictException('Pause the sponsor deals that run in all slots first. This is the last AdStation slot on the website.');
  }
}

function slotTypesForWrite(types: string[] | undefined): string {
  const available = openAdTypes();
  if (types !== undefined && (!Array.isArray(types) || types.some(type =>
    !available.some(item => item === type)
  ))) throw new BadRequestException('Select only currently available ad types.');
  return JSON.stringify([...new Set(['image', ...(types ?? [])])]);
}

function slotPresetPolicy(ids?: string[]) {
  try {
    return normalizeSlotPresetPolicy(ids);
  } catch {
    throw new BadRequestException('Choose approved image sizes for this slot.');
  }
}

/** The code for one slot. The owner's page and the admin page must hand out the same code. */
export function buildSlotEmbed(slot: typeof adstationSlots.$inferSelect, website: typeof adsPromoterWebsites.$inferSelect) {
  const adsPublicUrl = (
    process.env.ADS_PUBLIC_URL ||
    process.env.NEXT_PUBLIC_ADS_API_URL ||
    'https://api.ads.crimfig.com'
  ).replace(/\/$/, '');

  const slotSnippet = [
    `<!-- CRIMFIG Ad Slot: ${slot.slotTagId} -->`,
    `<!-- If you have a visitor consent choice, supply it before loading the SDK. The default is unknown. -->`,
    `<ins class="crimfig-pub-slot"`,
    `     style="display:block;min-height:0;"`,
    `     data-cf-height="${slot.height ?? (slot.format === 'general' ? 0 : 90)}"`,
    `     data-cf-consent="unknown"`,
    `     data-cf-api-base="${adsPublicUrl}"`,
    `     data-ad-slot="${slot.slotTagId}"`,
    `     data-ad-format="${slot.format || 'banner'}"`,
    `     data-full-width-responsive="${slot.responsive ? 'true' : 'false'}"></ins>`,
  ].join('\n');
  const sdkSnippet = `<script async crossorigin="anonymous" src="${adsPublicUrl}/api/v1/delivery/embed.js"></script>`;
  const htmlSnippet = [slotSnippet, "<!-- Load this SDK only once per page, not once per slot. -->", sdkSnippet].join("\n");
  const consentInstructions = "If your site collects a measurement consent choice, pass it before the SDK requests an ad. Only after genuine visitor consent, set data-cf-consent to granted on each slot; unknown or denied does not disqualify paid delivery. Load one SDK for all slots. Changing consent after initialization does not retry that slot: save the decision and reload, or defer SDK initialization until consent is resolved. Consent does not replace website approval or guarantee paid fill.";

  const nextJsSnippet = [
    `// Next.js / React Component Usage (${website?.domain || 'your-domain.com'})`,
    `// measurementConsent must come from your visitor consent manager before mounting.`,
    `<CrimFigAdSlot`,
    `  slotTagId="${slot.slotTagId}"`,
    `  publisherKey="${website?.id || slot.websiteId}"`,
    `  apiBaseUrl="${adsPublicUrl}"`,
    `  measurementConsent="unknown"`,
    ...(slot.format === 'general' ? ['  responsiveSizing'] : []),
    `/>`,
  ].join('\n');

  return { adsPublicUrl, htmlSnippet, sdkSnippet, slotSnippet, consentInstructions, nextJsSnippet };
}

@Injectable()
export class PublisherSlotsService {
  constructor(@Inject(DATABASE_TOKEN) protected readonly db: NodePgDatabase<typeof schema>) {}

  /** Managed pages use immutable audit receipts for retry-safe, owner-bound mutations. */
  async managedMutation(promoterId:string,operation:'create'|'update'|'retire',slotId:string|undefined,input:any) {
    const {requestId,expectedUpdatedAt,...payload}=input;
    if(typeof requestId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))throw new BadRequestException('A valid request ID is required.');
    if(payload.name!==undefined&&(typeof payload.name!=='string'||!payload.name.trim()||payload.name.trim().length>150))throw new BadRequestException('Enter a slot name of 1 to 150 characters.');
    const canonical=(value:any):any=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
    const fingerprint=crypto.createHash('sha256').update(JSON.stringify(canonical({promoterId,operation,slotId:slotId??null,payload,expectedUpdatedAt:expectedUpdatedAt??null}))).digest('hex');
    return this.db.transaction(async tx=>{
      await tx.execute(sql`set local lock_timeout='5s'`);await tx.execute(sql`set local statement_timeout='8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`slot-request:${requestId}`},0))`);
      const [receipt]=await tx.select().from(adsSupplyStateHistory).where(and(eq(adsSupplyStateHistory.requestId,requestId),eq(adsSupplyStateHistory.dimension,'slot_mutation'))).limit(1);
      if(receipt){let saved:any;try{saved=JSON.parse(receipt.reason??'');}catch{throw new ConflictException('Mutation receipt is unavailable.');}
        if(saved.promoterId!==promoterId||saved.fingerprint!==fingerprint)throw new ConflictException('Request ID was already used for different changes.');
        return saved.result;
      }
      const service=new PublisherSlotsService(tx as any);let result:any;
      if(operation==='create')result=await service.createSlot(promoterId,payload);
      else{
        const [scope]=await tx.select({websiteId:adstationSlots.websiteId}).from(adstationSlots).where(and(eq(adstationSlots.id,slotId!),eq(adstationSlots.promoterId,promoterId))).limit(1);
        if(!scope)throw new NotFoundException('Ad slot not found or unauthorized');
        if(operation==='retire')await tx.select({id:adsPromoterWebsites.id}).from(adsPromoterWebsites).where(eq(adsPromoterWebsites.id,scope.websiteId)).for('update').limit(1);
        const [slot]=await tx.select().from(adstationSlots).where(and(eq(adstationSlots.id,slotId!),eq(adstationSlots.promoterId,promoterId))).for('update').limit(1);
        if(!slot)throw new NotFoundException('Ad slot not found or unauthorized');
        if(slot.retiredAt)throw new ConflictException('Retired slots cannot be changed or resumed.');
        if(!expectedUpdatedAt||!Number.isFinite(Date.parse(expectedUpdatedAt))||new Date(slot.updatedAt).getTime()!==Date.parse(expectedUpdatedAt))throw new ConflictException('This slot changed. Reload before saving.');
        if(operation==='retire'){
          await assertNoDirectCommitments(tx,slot);
          result=await service.updateSlot(promoterId,slot.id,{lifecycleStatus:'disabled'});
          const [retired]=await tx.update(adstationSlots).set({retiredAt:new Date()}).where(eq(adstationSlots.id,slot.id)).returning();result=retired;
        }else result=await service.updateSlot(promoterId,slot.id,payload);
      }
      const [owner]=await tx.select({userId:schema.adsPromoters.userId}).from(schema.adsPromoters).where(eq(schema.adsPromoters.id,promoterId)).limit(1);
      await tx.insert(adsSupplyStateHistory).values({entityType:'slot',entityId:result.id,dimension:'slot_mutation',toState:'applied',actorId:owner?.userId,actorRole:'promoter',requestId,
        reason:JSON.stringify({version:1,promoterId,operation,fingerprint,result})});
      return result;
    });
  }

  /**
   * List slots for a promoter website
   */
  async getSlots(promoterId: string, websiteId: string) {
    const [website] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(
        and(
          eq(adsPromoterWebsites.id, websiteId),
          eq(adsPromoterWebsites.promoterId, promoterId),
        ),
      )
      .limit(1);

    if(!website)throw new NotFoundException('Publisher website not found or unauthorized');
    const slots = await this.db
      .select()
      .from(adstationSlots)
      .where(
        and(
          eq(adstationSlots.promoterId, promoterId),
          eq(adstationSlots.websiteId, websiteId),
        ),
      )
      .orderBy(desc(adstationSlots.createdAt));

    return {
      slots: slots.map((slot) =>
        canShowDirectAds(slot.slotType)
          ? { ...slot, adstationReadiness: { ...evaluateDirectSlotReadiness(slot, website), networkMode: resolveNetworkDeliveryMode(slot, website, slots) } }
          : slot,
      ),
      websiteStatus: {
        policyStatus: website.policyStatus,
        verificationStatus: website.verificationStatus,
        verificationExpiresAt: website.verificationExpiresAt,
        isSuspended: website.isSuspended,
        politicalAdsEnabled: website.politicalAdsEnabled,
      },
    };
  }

  /**
   * Create a canonical ad slot in AdStation.
   * Requires a verified promoter website owned by this promoter.
   */
  async createSlot(promoterId: string, dto: CreateAdstationSlotDto) {
    if (canShowDirectAds(dto.slotType)) validateDirectDeliveryMode(dto.slotDeliveryPreference);
    const [website] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(
        and(
          eq(adsPromoterWebsites.id, dto.websiteId),
          eq(adsPromoterWebsites.promoterId, promoterId),
        ),
      )
      .limit(1);

    if (!website) {
      throw new NotFoundException('Publisher website not found or unauthorized');
    }

    if (website.verificationStatus !== 'verified') {
      throw new BadRequestException(
        'Verify domain ownership first before creating ad slots for this website.',
      );
    }

    if (website.isSuspended || website.policyStatus === 'suspended') {
      throw new ForbiddenException(
        'Cannot create ad slots on a suspended website.',
      );
    }

    const isConsideration = dto.slotType === 'consideration';
    const isDirect = dto.slotType === 'direct';
    const tagSuffix = crypto.randomBytes(8).toString('hex');
    const slotTagId = `cf-slot-${dto.slotType}-${tagSuffix}`;
    const initialLifecycle =
      isDirect && dto.lifecycleStatus === 'draft'
        ? 'draft'
        : website.policyStatus === 'approved'
          ? 'testing'
          : 'testing';

    const normalizedPolicy = slotPresetPolicy(dto.allowedPresetIds);

    const [slot] = await this.db
      .insert(adstationSlots)
      .values({
        promoterId,
        websiteId: dto.websiteId,
        name: dto.name.trim(),
        slotType: dto.slotType,
        format: dto.format || (dto.slotType === 'network' ? 'general' : 'banner'),
        isConsiderationSlot: isConsideration,
        isConsiderationVerified: false,
        slotDeliveryPreference: dto.slotDeliveryPreference,
        politicalAdsEnabled: dto.politicalAdsEnabled ?? null,
        slotTagId,
        lifecycleStatus: initialLifecycle,
        width: dto.width ?? null,
        height: dto.height ?? null,
        responsive: dto.responsive ?? true,
        allowedAdTypes: slotTypesForWrite(dto.allowedAdTypes),
        presetPolicy: normalizedPolicy.policy,
        allowedPresetIds:
          dto.allowedPresetIds && dto.allowedPresetIds.length > 0
            ? JSON.stringify(normalizedPolicy.allowedPresetIds)
            : null,
        presetPolicyVersion: CURRENT_IMAGE_PRESETS_POLICY_VERSION,
        installationStatus: 'unchecked',
        policyRevision: 1,
        manualReviewStatus: 'not_submitted',
        approvedRevision: null,
        isActive: true,
      })
      .returning();

    if (isConsideration) {
      await this.db
        .update(adsPromoterWebsites)
        .set({
          considerationSlotActive: true,
          updatedAt: new Date(),
        })
        .where(eq(adsPromoterWebsites.id, dto.websiteId));
    }

    await this.db.insert(adsSupplyStateHistory).values({
      entityType: 'slot',
      entityId: slot.id,
      dimension: 'lifecycle_status',
      fromState: 'draft',
      toState: slot.lifecycleStatus,
      actorRole: 'promoter',
      reason: `Created ${dto.slotType} slot ${slot.slotTagId}`,
    });

    return slot;
  }

  /**
   * Update an existing canonical AdStation slot (pause/resume/configure).
   * Enforces that owners cannot clear an admin-imposed 'suspended' state.
   */
  async updateSlot(
    promoterId: string,
    slotId: string,
    dto: UpdateAdstationSlotDto,
  ) {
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

      if (slot.retiredAt) throw new ConflictException('Retired slots cannot be changed or resumed.');
      if (slot.lifecycleStatus === 'suspended') {
        throw new ForbiddenException(
          'This ad slot is suspended by compliance moderation and cannot be modified or resumed without admin reinstatement.',
        );
      }

      const deliveryModeChanged = dto.slotDeliveryPreference !== undefined &&
        dto.slotDeliveryPreference !== slot.slotDeliveryPreference;
      if (dto.adstationEnabled !== undefined && typeof dto.adstationEnabled !== 'boolean') {
        throw new BadRequestException('Choose whether AdStation is on or off for this slot.');
      }
      let nextSlotType = slot.slotType;
      let nextDeliveryPreference = dto.slotDeliveryPreference === undefined ? slot.slotDeliveryPreference : dto.slotDeliveryPreference;
      if (dto.adstationEnabled === true && !canShowDirectAds(slot.slotType)) {
        if (slot.slotType !== 'network') throw new BadRequestException('This slot is reserved for CRIMFIG Network ads.');
        nextSlotType = 'hybrid';
      } else if (dto.adstationEnabled === false && canShowDirectAds(slot.slotType)) {
        if (slot.slotType === 'direct') throw new BadRequestException('This slot was created for sponsor ads only. Choose Full to show only Network ads.');
        await assertNoDirectCommitments(tx, slot);
        nextSlotType = 'network';
      }
      if (canShowDirectAds(nextSlotType)) validateDirectDeliveryMode(dto.slotDeliveryPreference);
      if (canShowDirectAds(nextSlotType) && (dto.slotDeliveryPreference !== undefined || nextSlotType !== slot.slotType)) {
        const [website] = await tx.select().from(adsPromoterWebsites).where(eq(adsPromoterWebsites.id, slot.websiteId)).for('share').limit(1);
        if (effectiveNetworkDeliveryMode(nextDeliveryPreference, website?.deliveryPreference) === 'off') {
          if (dto.slotDeliveryPreference === undefined) nextDeliveryPreference = 'low'; // Switching AdStation on never stops Network ads.
          else {
            const siblings = await tx.select().from(adstationSlots).where(eq(adstationSlots.websiteId, slot.websiteId));
            if (!website || !hasNetworkSupply(website, siblings, slot.id)) {
              throw new ConflictException('Network ads can be turned off only when another active slot on this website shows them. Choose Low instead.');
            }
          }
        }
      }

      const hasMaterialEdit =
        (dto.name !== undefined && dto.name.trim() !== slot.name) ||
        (dto.format !== undefined && dto.format !== slot.format) ||
        (!canShowDirectAds(nextSlotType) && deliveryModeChanged) ||
        (dto.width !== undefined && dto.width !== slot.width) ||
        (dto.height !== undefined && dto.height !== slot.height) ||
        (dto.responsive !== undefined && dto.responsive !== slot.responsive) ||
        dto.allowedAdTypes !== undefined ||
        dto.allowedPresetIds !== undefined;

      let nextLifecycle = slot.lifecycleStatus;
      let nextIsActive = slot.isActive;

      if (dto.lifecycleStatus) {
        if (
          !['draft', 'testing', 'active', 'paused', 'disabled'].includes(
            dto.lifecycleStatus,
          )
        ) {
          throw new BadRequestException('Invalid slot lifecycle status');
        }

        if(dto.lifecycleStatus==='active'&&slot.slotType!=='direct'){
          const [website]=await tx.select().from(adsPromoterWebsites).where(eq(adsPromoterWebsites.id,slot.websiteId)).for('share').limit(1);
          if(!website||!website.isActive||website.isSuspended||website.verificationStatus!=='verified'||!website.verificationExpiresAt||website.policyStatus!=='approved')throw new ForbiddenException('Reverify and obtain website policy approval before resuming this slot.');
        }
        if (slot.slotType === 'direct') {
          if (dto.lifecycleStatus === 'active') {
            const [website] = await tx
              .select()
              .from(adsPromoterWebsites)
              .where(eq(adsPromoterWebsites.id, slot.websiteId))
              .for('share')
              .limit(1);
            const evaluation = evaluateDirectSlotReadiness(slot, website);
            if (!evaluation.liveEligible) {
              throw new ForbiddenException(
                `Direct Ad Slot cannot go live: ${evaluation.blockerReasons.join(' ')}`,
              );
            }
            nextLifecycle = 'active';
          } else {
            nextLifecycle = dto.lifecycleStatus;
          }
        } else if (
          dto.lifecycleStatus === 'active' &&
          slot.installationStatus !== 'verified' &&
          !slot.isConsiderationVerified
        ) {
          // Keep in testing until installation check passes
          nextLifecycle = 'testing';
        } else {
          nextLifecycle = dto.lifecycleStatus;
        }
        nextIsActive =
          nextLifecycle !== 'paused' && nextLifecycle !== 'disabled';
      }

      let presetUpdates = {};
      if (dto.allowedPresetIds !== undefined) {
        const normalized = slotPresetPolicy(dto.allowedPresetIds);
        presetUpdates = {
          presetPolicy: normalized.policy,
          allowedPresetIds:
            dto.allowedPresetIds && dto.allowedPresetIds.length > 0
              ? JSON.stringify(normalized.allowedPresetIds)
              : null,
          presetPolicyVersion: CURRENT_IMAGE_PRESETS_POLICY_VERSION,
        };
      }

      const [updated] = await tx
        .update(adstationSlots)
        .set({
          ...(dto.name ? { name: dto.name.trim() } : {}),
          ...(dto.format ? { format: dto.format } : {}),
          slotType: nextSlotType,
          slotDeliveryPreference: nextDeliveryPreference,
          ...(dto.width !== undefined ? { width: dto.width } : {}),
          ...(dto.height !== undefined ? { height: dto.height } : {}),
          ...(dto.responsive !== undefined ? { responsive: dto.responsive } : {}),
          ...(dto.allowedAdTypes !== undefined
            ? { allowedAdTypes: slotTypesForWrite(dto.allowedAdTypes) }
            : {}),
          ...presetUpdates,
          lifecycleStatus: nextLifecycle,
          isActive: nextIsActive,
          policyRevision: (slot.policyRevision || 1) + (hasMaterialEdit ? 1 : 0),
          updatedAt: new Date(Math.max(Date.now(),new Date(slot.updatedAt).getTime()+1)),
        })
        .where(eq(adstationSlots.id, slotId))
        .returning();

      if (nextSlotType !== slot.slotType) {
        await tx.insert(adsSupplyStateHistory).values({
          entityType: 'slot', entityId: slot.id, dimension: 'slot_type', fromState: slot.slotType, toState: nextSlotType,
          actorRole: 'promoter', reason: `Publisher turned AdStation ${nextSlotType === 'hybrid' ? 'on' : 'off'}`,
        });
      }
      if (nextLifecycle !== slot.lifecycleStatus) {
        await tx.insert(adsSupplyStateHistory).values({
          entityType: 'slot',
          entityId: slot.id,
          dimension: 'lifecycle_status',
          fromState: slot.lifecycleStatus,
          toState: nextLifecycle,
          actorRole: 'promoter',
          reason: `Publisher updated slot lifecycle to ${nextLifecycle}`,
        });
      }

      return updated;
    });
  }

  /**
   * Generate environment-safe HTML & Next.js/React embed snippet for a persisted slot.
   */
  async getSlotEmbedInstructions(promoterId: string, slotId: string) {
    const [slot] = await this.db
      .select()
      .from(adstationSlots)
      .where(
        and(
          eq(adstationSlots.id, slotId),
          eq(adstationSlots.promoterId, promoterId),
        ),
      )
      .limit(1);

    if (!slot) {
      throw new NotFoundException('AdStation slot not found or unauthorized');
    }

    const [website] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.id, slot.websiteId))
      .limit(1);

    if(!website)throw new NotFoundException('Website not found');
    if(website.promoterId!==promoterId)throw new ForbiddenException('Website ownership changed');

    const evaluatedAt = new Date();
    const readiness = readinessReport('slot', slot.id, evaluatedAt);
    websiteReadiness(readiness, website, evaluatedAt, false);
    installationReadiness(readiness, slot, evaluatedAt);
    return {
      slotId: slot.id,
      slotTagId: slot.slotTagId,
      websiteId: slot.websiteId,
      domain: website?.domain || null,
      lifecycleStatus: slot.lifecycleStatus,
      installationStatus: slot.installationStatus,
      deliveryReadiness:slotDeliveryDiagnostics(slot, website, paidDeliveryReadiness(await paidAdsSwitchedOn(this.db)).ready),
      readiness: readiness.result(),
      ...buildSlotEmbed(slot, website),
    };
  }

  /**
   * Evidence-driven installation check for a canonical slot (`POST /api/v1/adstation/slots/:id/check-installation`).
   * Inspects recent serves and render/impression receipts from the registered website domain.
   * No views can mean a quiet website, so a slot already seen working is left exactly as it was.
   * A slot whose code was never seen is still marked as missing.
   */
  async checkSlotInstallation(promoterId: string, slotId: string) {
    return this.db.transaction(async tx => {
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
      .for('update').limit(1);

    if (!slot) {
      throw new NotFoundException('AdStation slot not found or unauthorized');
    }

    if(slot.retiredAt)throw new ConflictException('Retired slots cannot be installation-certified.');
    const [website] = await tx
      .select()
      .from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.id, slot.websiteId))
      .for('share').limit(1);

    if (!website) {
      throw new NotFoundException('Website not found');
    }

    if (website.promoterId !== promoterId) throw new ForbiddenException('Website ownership changed');
    if (website.verificationStatus !== 'verified' || !website.verificationExpiresAt) {
      throw new BadRequestException('Reverify domain ownership before certifying installation.');
    }
    if (website.isSuspended || website.policyStatus === 'suspended') throw new ForbiddenException('Website is suspended');

    const [serveStats] = await tx
      .select({
        serveCount: sql<number>`count(*)::int`,
        lastServedAt: sql<Date | null>`max(${adsServes.servedAt})`,
      })
      .from(adsServes)
      .where(and(eq(adsServes.slotHandle, slot.slotTagId), gte(adsServes.servedAt, new Date(Date.now() - 24 * 60 * 60 * 1000))));

    const [interactionStats] = await tx
      .select({
        renderCount: sql<number>`count(*) filter (where ${adsInteractions.type} = 'render')::int`,
        impressionCount: sql<number>`count(*) filter (where ${adsInteractions.type} in ('impression', 'viewable_impression'))::int`,
      })
      .from(adsInteractions)
      .where(and(eq(adsInteractions.slotId, slot.id), gte(adsInteractions.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000))));

    const totalServes = serveStats?.serveCount || 0;
    const totalRenders =
      (interactionStats?.renderCount || 0) +
      (interactionStats?.impressionCount || 0);
    const directRenders = canShowDirectAds(slot.slotType)
      ? await countDirectRenders(tx, slot.id, new Date(Date.now() - 24 * 60 * 60 * 1000)) : 0;
    const isInstalled = (totalServes > 0 && totalRenders > 0) || directRenders > 0;

    const nextInstallationStatus = isInstalled ? 'verified' : 'missing';
    const nextLifecycleStatus = lifecycleAfterInstallationCheck(slot, website.policyStatus, isInstalled);

    const diagnostic = isInstalled
      ? `Verified embed activity on ${website.domain}: ${totalServes + directRenders} ad serve(s), ${totalRenders + directRenders} render/impression beacon(s).`
      : totalServes > 0
        ? `Ad requests detected on ${website.domain}, but no render receipt has been received. Check delivery errors and load the publisher page again.`
        : `No ad requests received yet for slot tag "${slot.slotTagId}" on https://${website.domain}. Install the snippet and load the page once, then re-run this check.`;

    if (!isInstalled && slot.installationStatus === 'verified') {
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
        installationStatus: nextInstallationStatus,
        installationCheckedAt: new Date(),
        installationDiagnostic: diagnostic,
        lifecycleStatus: nextLifecycleStatus,
        isConsiderationVerified: slot.isConsiderationSlot ? isInstalled : slot.isConsiderationVerified,
        considerationLastCheckedAt: slot.isConsiderationSlot
          ? new Date()
          : slot.considerationLastCheckedAt,
        updatedAt: new Date(),
      })
      .where(eq(adstationSlots.id, slot.id))
      .returning();

    if (slot.isConsiderationSlot && isInstalled) {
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
   * Slot diagnostics summary (`GET /api/v1/adstation/slots/:id/diagnostics`).
   * Surfaces safe promoter-facing telemetry without exposing private fraud rules or thresholds.
   */
  async getSlotDiagnostics(promoterId: string, slotId: string) {
    const [slot] = await this.db
      .select()
      .from(adstationSlots)
      .where(
        and(
          eq(adstationSlots.id, slotId),
          eq(adstationSlots.promoterId, promoterId),
        ),
      )
      .limit(1);

    if (!slot) {
      throw new NotFoundException('AdStation slot not found or unauthorized');
    }

    const [website] = await this.db
      .select()
      .from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.id, slot.websiteId))
      .limit(1);

    const [serveMetrics] = await this.db
      .select({
        totalServes: sql<number>`count(*)::int`,
        houseServes: sql<number>`count(*) filter (where ${adsServes.inventoryClass} in ('house', 'shadow'))::int`,
        paidServes: sql<number>`count(*) filter (where ${adsServes.inventoryClass} in ('paid', 'simulated_paid'))::int`,
        lastServedAt: sql<Date | null>`max(${adsServes.servedAt})`,
      })
      .from(adsServes)
      .where(eq(adsServes.slotHandle, slot.slotTagId));

    const [eventMetrics] = await this.db
      .select({
        renders: sql<number>`count(*) filter (where ${adsInteractions.type} = 'render')::int`,
        impressions: sql<number>`count(*) filter (where ${adsInteractions.type} = 'impression')::int`,
        viewableImpressions: sql<number>`count(distinct coalesce(${adsInteractions.serveId}, ${adsInteractions.id}))
          filter (where ${adsInteractions.type} = 'viewable_impression' and ${adsInteractions.isValid} = true)::int`,
        clicks: sql<number>`count(*) filter (where ${adsInteractions.type} = 'click' and ${adsInteractions.isValid} = true)::int`,
      })
      .from(adsInteractions)
      .where(and(eq(adsInteractions.slotId, slot.id), eq(adsInteractions.promoterId, promoterId)));

    return {
      slotId: slot.id,
      slotTagId: slot.slotTagId,
      name: slot.name,
      slotType: slot.slotType,
      format: slot.format,
      lifecycleStatus: slot.lifecycleStatus,
      installationStatus: slot.installationStatus,
      installationCheckedAt: slot.installationCheckedAt,
      installationDiagnostic: slot.installationDiagnostic,
      website: website
        ? {
            id: website.id,
            domain: website.domain,
            verificationStatus: website.verificationStatus,
            policyStatus: website.policyStatus,
            isSuspended: website.isSuspended,
          }
        : null,
      telemetry: {
        totalServes: serveMetrics?.totalServes || 0,
        houseOrDefaultServes: serveMetrics?.houseServes || 0,
        paidServes: serveMetrics?.paidServes || 0,
        lastServedAt: serveMetrics?.lastServedAt || null,
        renders: eventMetrics?.renders || 0,
        impressions: eventMetrics?.impressions || 0,
        viewableImpressions: eventMetrics?.viewableImpressions || 0,
        clicks: eventMetrics?.clicks || 0,
      },
    };
  }

}

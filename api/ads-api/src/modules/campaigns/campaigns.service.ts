import { requirePoliticalAnswer } from '../political-ads/political-rules';
import { adTypeOpen, cleanAdText, TEXT_AD_RULES } from "@crimfig/shared";
import { billedClick, observedClickRows } from '../analytics/observed-clicks';
import { eventCampaignId } from '../analytics/event-attribution';
import { readinessReport } from '../delivery/readiness-report';
import { campaignListOrder } from './campaign-list-sort';
import { paidAdsStatus } from '../delivery/paid-ads-status';
import { OpportunityClient } from '../billing/opportunity-client';
import { CampaignWorkflow, campaignCapabilities, assertEditableCampaign, currentApproval, controlRequired, fingerprint, type MutationControl } from './campaign-workflow';
import { withdrawCategoryChange } from './category-change';
import { imageSpecsView } from "../uploads/prepared-image";
import {validateCreativeSizePolicy,type CreativeSizePolicy} from '../uploads/creative-size-policy';
import {isApprovedImagePreset} from '../uploads/image-ad-presets';
import { createHash } from "crypto";
import {
  allDay,
  inherited,
  legacySchedule,
  resolvedSchedule,
  validateSchedule,
} from "./daily-schedule";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@crimfig/database/schema";
import {
  adsCampaigns,
  adsCampaignSubmissions,
  adsCampaignEscrows,
  adsCreatives,
  adsCreativeStacks,
  adsMediaAssets,
  adsModerationDecisions,
  crimfigGeoTargets,
  adsInteractions,
  adsPlacements,
  queueReviewRequest,
} from "@crimfig/database/schema";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql, or } from "drizzle-orm";
import { DATABASE_TOKEN } from "../database/database.module";
import { AdsEscrowService } from "../billing/ads-escrow.service";
import { AdvertiserMilestonesService } from "../advertiser-milestones/advertiser-milestones.service";
import {
  LocationsService,
  ResolvedTarget,
} from "../locations/locations.service";
import { geoTargetingEnabled, locationTargetingUnavailable } from "../locations/geo-targeting";
import { LocationScope } from "../locations/location.types";

const AD_TYPES = ["text", "image", "video"] as const;
const AD_FORMATS = ["banner", "card", "video", "interstitial"] as const;
const DEVICE_CATEGORIES = [
  "desktop",
  "mobile",
  "android",
  "ios",
  "tablet",
] as const;
const ALLOWED_VIDEO_PLACEMENTS = [
  "in_content_mid",
  "in_content_end",
  "listing_interstitial",
];

type AdType = (typeof AD_TYPES)[number];
type AdFormat = (typeof AD_FORMATS)[number];

export interface GeoSelectionInput {
  geoMode?: "global" | "targeted";
  locations?: string[];
}

export interface StackSettingsInput {
  name?: string;
  geoMode?: "inherit" | "global" | "targeted";
  locations?: string[];
  targetDevices?: string[] | null;
  targetHours?: number[] | null;
  schedule?: unknown;
}

export interface CreativeInput {
  sizePolicy?:CreativeSizePolicy;
  allowedPresetIds?:string[];
  adStackId?: string;
  adType?: AdType;
  headline?: string | null;
  bodyText?: string | null;
  ctaText?: string | null;
  destinationUrl: string;
  imageUrl?: string;
  videoUrl?: string;
  adFormat?: AdFormat;
  mediaFormat?: "image" | "gif" | "video";
  mediaAssetId?: string;
  /** Is this ad political? */
  politicalAnswer?: boolean | null;
}

function advertiserCanAuthorType(type: AdType): boolean {
  return type === "image" || (type === "text" && adTypeOpen("text"));
}

function parseJsonArray<T>(
  value: string | null | undefined,
  fallback: T[],
): T[] {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

function cleanString(
  value: string | undefined,
  field: string,
  max: number,
  required = false,
): string {
  const text = (value || "").trim();
  if (required && !text) throw new BadRequestException(`${field} is required.`);
  if (text.length > max)
    throw new BadRequestException(
      `${field} must be ${max} characters or fewer.`,
    );
  return text;
}

function textAdWords(value: string | null | undefined, field: string, max: number): string | null {
  const result = cleanAdText(value, field, max);
  if ("error" in result) throw new BadRequestException(result.error);
  return result.text || null;
}

function assertHttpUrl(value: string): string {
  const text = cleanString(value, "Destination URL", 2048, true);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new BadRequestException(
      "Enter a valid destination URL including https://.",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new BadRequestException(
      "Destination URL must be an http(s) address without embedded credentials.",
    );
  }
  return url.toString();
}

function cleanDevices(value: string[] | null | undefined): string[] | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  if (!Array.isArray(value))
    throw new BadRequestException("Choose at least one device category.");
  const unique = [...new Set(value)];
  if (unique.some((device) => !DEVICE_CATEGORIES.includes(device as any))) {
    throw new BadRequestException("Unsupported device category.");
  }
  return unique;
}

function cleanHours(value: number[] | null | undefined): number[] | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  if (!Array.isArray(value))
    throw new BadRequestException("Choose at least one daypart hour.");
  const unique = [...new Set(value)];
  if (unique.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 23)) {
    throw new BadRequestException(
      "Daypart hours must be integers from 0 to 23.",
    );
  }
  return unique.sort((a, b) => a - b);
}

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
    private readonly escrowService: AdsEscrowService,
    private readonly locations: LocationsService,
    @Optional() private readonly milestones?: AdvertiserMilestonesService,
    @Optional() private readonly billing?: OpportunityClient,
  ) {}

  creationCapabilities() {
    return {
      geoTargetingEnabled: geoTargetingEnabled(),
      videoAuthoringEnabled: false,
      allowedVideoPlacements: [],
      scheduleVersion: 1,
      imagePreparationEnabled: true,
      supportedAdTypes: advertiserCanAuthorType("text") ? ["image", "text"] : ["image"],
      textAds: advertiserCanAuthorType("text") ? TEXT_AD_RULES : null,
    };
  }

  // ── Ownership and editability ───────────────────────────────────────────────

  private async campaignForUpdate(
    tx: any,
    campaignId: string,
    advertiserId: string,
  ) {
    const [campaign] = await tx
      .select()
      .from(adsCampaigns)
      .where(
        and(
          eq(adsCampaigns.id, campaignId),
          eq(adsCampaigns.advertiserId, advertiserId),
        ),
      )
      .for("update")
      .limit(1);
    if (!campaign)
      throw new NotFoundException("Campaign not found or unauthorized.");
    return campaign;
  }

  private get workflow() { return new CampaignWorkflow(this.db); }
  private assertEditable(campaign: typeof adsCampaigns.$inferSelect) { assertEditableCampaign(campaign); }

  private async resolveGeo(
    geoMode: "global" | "targeted" | "inherit",
    locations: string[] | undefined,
    fallbackMode: "global" | "targeted" = "global",
  ): Promise<{
    mode: "global" | "targeted" | "inherit";
    targets: ResolvedTarget[];
  }> {
    if (geoMode === "inherit") {
      if (locations && locations.length > 0)
        throw new BadRequestException(
          "Inherited targeting cannot carry its own locations.",
        );
      return { mode: "inherit", targets: [] };
    }
    const mode = geoMode || fallbackMode;
    if (mode === "global") {
      if (locations && locations.length > 0)
        throw new BadRequestException(
          "Global targeting cannot include locations.",
        );
      return { mode: "global", targets: [] };
    }
    if (!geoTargetingEnabled())
      throw locationTargetingUnavailable(
        "Location targeting is not available yet. Select Global targeting.",
      );
    if (!locations || locations.length === 0)
      throw new BadRequestException(
        "Choose at least one location, or select Global.",
      );
    return {
      mode: "targeted",
      targets: await this.locations.resolveTargetsByIds(locations),
    };
  }

  // ── Campaign creation ───────────────────────────────────────────────────────

  async createCampaign(params: {
    advertiserId: string;
    title: string;
    description?: string;
    category?: string;
    channels?: string[];
    budgetUsd: number;
    dailyBudgetUsd?: number;
    costPerImpressionCents?: number;
    costPerClickCents?: number;
    pricingModel?: "cpm" | "cpc";
    format?: AdFormat;
    targetCountries?: string[];
    targetStates?: string[];
    targetDevices?: string[];
    targetHours?: number[];
    schedule?: unknown;
    requestId?: string;
    frequencyCapPerDay?: number;
    geoMode?: "global" | "targeted";
    locations?: string[];
    startsAt?: Date;
    endsAt?: Date;
    useBonusCredit?: boolean;
  }) {
    const title = cleanString(params.title, "Campaign title", 255, true);
    if (params.budgetUsd < 5)
      throw new BadRequestException("Minimum campaign budget is $5.00 USD.");
    if (!Number.isFinite(params.budgetUsd) || params.budgetUsd > 100_000_000) {
      throw new BadRequestException("Campaign budget is out of range.");
    }
    const isBonusDelivery = params.useBonusCredit === true;
    const cpmBid = isBonusDelivery ? 50 : (params.costPerImpressionCents ?? 50);
    const cpcBid = params.costPerClickCents ?? 10;
    if (!Number.isSafeInteger(cpmBid) || cpmBid < 50 || cpmBid > 2147483647) {
      throw new BadRequestException(
        "Minimum CPM bid is 50 integer USD cents ($0.50 per 1,000 viewable impressions).",
      );
    }
    if (!Number.isSafeInteger(cpcBid) || cpcBid < 10 || cpcBid > 2147483647) {
      throw new BadRequestException(
        "Minimum CPC bid is 10 integer USD cents ($0.10 per click).",
      );
    }
    const budgetCents = Math.round(params.budgetUsd * 100);
    const dailyBudgetCents = params.dailyBudgetUsd
      ? Math.round(params.dailyBudgetUsd * 100)
      : null;
    if (
      dailyBudgetCents !== null &&
      (dailyBudgetCents < 100 || dailyBudgetCents > budgetCents)
    ) {
      throw new BadRequestException(
        "Daily budget cannot exceed the total budget and must be at least $1.00.",
      );
    }
    const hourlyPacingCents = dailyBudgetCents
      ? Math.ceil(dailyBudgetCents / 24)
      : null;
    const devices = cleanDevices(params.targetDevices);
    if (params.schedule !== undefined && params.targetHours !== undefined)
      throw new BadRequestException("Send schedule or targetHours, not both.");
    const hours = cleanHours(params.targetHours);
    let schedule;
    try {
      schedule =
        params.schedule === undefined
          ? legacySchedule(hours)
          : validateSchedule(params.schedule);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ ...params, requestId: undefined, schedule }))
      .digest("hex");
    if (params.requestId) {
      const existing = await this.findCreationRequest(
        params.advertiserId,
        params.requestId,
      );
      if (existing) {
        if (existing.creationFingerprint !== fingerprint)
          throw new ConflictException(
            "This request ID belongs to different campaign details.",
          );
        return existing;
      }
    }

    const legacyCountryLocations = (params.targetCountries || [])
      .filter((code) => /^[A-Za-z]{2}$/.test(code))
      .map((code) => `country:${code.toUpperCase()}`);
    const geoLocations = params.locations?.length
      ? params.locations
      : legacyCountryLocations;
    const geo = await this.resolveGeo(
      params.geoMode || (geoLocations.length ? "targeted" : "global"),
      geoLocations,
    );

    const created = await this.db.transaction(async (tx) => {
      if (params.requestId) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${params.advertiserId + params.requestId}))`,
        );
        const [existing] = await tx
          .select()
          .from(adsCampaigns)
          .where(
            and(
              eq(adsCampaigns.advertiserId, params.advertiserId),
              eq(adsCampaigns.creationRequestId, params.requestId),
            ),
          )
          .limit(1);
        if (existing) {
          if (existing.creationFingerprint !== fingerprint)
            throw new ConflictException("Request details changed.");
          const [stack] = await tx
            .select()
            .from(adsCreativeStacks)
            .where(eq(adsCreativeStacks.campaignId, existing.id))
            .orderBy(asc(adsCreativeStacks.position))
            .limit(1);
          return { campaign: existing, stack, reused: true };
        }
      }
      const [campaign] = await tx
        .insert(adsCampaigns)
        .values({
          advertiserId: params.advertiserId,
          creationRequestId: params.requestId,
          creationFingerprint: fingerprint,
          schedule,
          title,
          description: params.description?.trim() || null,
          category: params.category?.trim() || null,
          channels: params.channels
            ? JSON.stringify([...new Set(params.channels)])
            : null,
          budgetUsdCents: budgetCents,
          dailyBudgetUsdCents: dailyBudgetCents,
          hourlyPacingUsdCents: hourlyPacingCents,
          remainingBudgetUsdCents: budgetCents,
          pricingVersion: 2,
          pricingModel: isBonusDelivery ? "cpm" : (params.pricingModel || "cpm"),
          isBonusDelivery,
          costPerImpressionUsdCents: cpmBid,
          costPerClickUsdCents: cpcBid,
          format: params.format || "card",
          status: "draft",
          moderationStatus: "draft",
          targetCountries:
            geo.mode === "targeted"
              ? JSON.stringify([
                  ...new Set(geo.targets.flatMap((t) => t.resolvedCountries)),
                ])
              : null,
          targetStates:
            geo.mode === "targeted"
              ? JSON.stringify([
                  ...new Set(
                    geo.targets.flatMap((t) => t.resolvedSubdivisions),
                  ),
                ])
              : null,
          targetDevices: devices ? JSON.stringify(devices) : null,
          targetHours: hours ? JSON.stringify(hours) : null,
          frequencyCapPerDay: params.frequencyCapPerDay ?? 5,
          geoMode: geo.mode === "targeted" ? "targeted" : "global",
          startsAt: params.startsAt || new Date(),
          endsAt: params.endsAt,
        })
        .returning();

      const [stack] = await tx
        .insert(adsCreativeStacks)
        .values({
          campaignId: campaign.id,
          name: "Ad group #1",
          position: 1,
          schedule: inherited(),
        })
        .returning();

      if (geo.mode === "targeted") {
        await this.locations.replaceTargets(
          tx,
          "campaign",
          campaign.id,
          geo.targets,
        );
      }
      return { campaign, stack };
    });

    if ((created as any).reused) return { ...created.campaign, defaultStackId: created.stack?.id };
    // A server draft never reserves money. Funding starts only after complete submission validation.
    return { ...created.campaign, defaultStackId: created.stack.id };
  }

  // ── Stacks ──────────────────────────────────────────────────────────────────

  async findCreationRequest(advertiserId: string, requestId: string) {
    const [campaign] = await this.db
      .select()
      .from(adsCampaigns)
      .where(
        and(
          eq(adsCampaigns.advertiserId, advertiserId),
          eq(adsCampaigns.creationRequestId, requestId),
        ),
      )
      .limit(1);
    if (!campaign) return null;
    const [stack] = await this.db
      .select()
      .from(adsCreativeStacks)
      .where(eq(adsCreativeStacks.campaignId, campaign.id))
      .orderBy(asc(adsCreativeStacks.position))
      .limit(1);
    return { ...campaign, defaultStackId: stack?.id };
  }

  async createStack(campaignId: string, advertiserId: string, name?: string, control?: MutationControl, live = false) {
    return this.workflow.mutate(campaignId, advertiserId, "create_stack", control, { name }, async (tx) => {
      const campaign = await this.campaignForUpdate(
        tx,
        campaignId,
        advertiserId,
      );
      if (!live) this.assertEditable(campaign);
      const [row] = await tx
        .select({
          max: sql<number>`coalesce(max(${adsCreativeStacks.position}), 0)`,
        })
        .from(adsCreativeStacks)
        .where(eq(adsCreativeStacks.campaignId, campaignId));
      const position = Number(row?.max || 0) + 1;
      const [stack] = await tx
        .insert(adsCreativeStacks)
        .values({
          campaignId,
          schedule: inherited(),
          name: cleanString(
            name || `Ad group #${position}`,
            "Ad group name",
            100,
            true,
          ),
          position,
          // Stacks only group ads. In an approved campaign each ad is reviewed, not its stack.
          ...(live ? { reviewStatus: 'approved' } : {}),
        })
        .returning();
      return stack;
    }, live ? 'live' : false);
  }

  async updateStack(
    campaignId: string,
    stackId: string,
    advertiserId: string,
    input: StackSettingsInput,
    control?: MutationControl,
    live = false,
  ) {
    return this.workflow.mutate(campaignId, advertiserId, "update_stack", control, { stackId, ...input }, async (tx) => {
      const campaign = await this.campaignForUpdate(
        tx,
        campaignId,
        advertiserId,
      );
      if (!live) this.assertEditable(campaign);
      const [stack] = await tx
        .select()
        .from(adsCreativeStacks)
        .where(
          and(
            eq(adsCreativeStacks.id, stackId),
            eq(adsCreativeStacks.archived, false),
            eq(adsCreativeStacks.campaignId, campaignId),
          ),
        )
        .limit(1);
      if (!stack) throw new NotFoundException("Ad group not found.");

      const update: Partial<typeof adsCreativeStacks.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (input.name !== undefined)
        update.name = cleanString(input.name, "Ad group name", 100, true);
      if (input.targetDevices !== undefined) {
        const devices = cleanDevices(input.targetDevices);
        update.targetDevices = devices ? JSON.stringify(devices) : null;
      }
      if (input.schedule !== undefined && input.targetHours !== undefined)
        throw new BadRequestException(
          "Send schedule or targetHours, not both.",
        );
      if (input.schedule !== undefined) {
        try {
          update.schedule = validateSchedule(input.schedule, true);
          update.targetHours = null;
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
      }
      if (input.targetHours !== undefined) {
        if (stack.schedule !== null && stack.schedule !== undefined)
          throw new ConflictException(
            "Use schedule to edit a minute schedule; legacy hours cannot erase it.",
          );
        const hours = cleanHours(input.targetHours);
        update.targetHours = hours ? JSON.stringify(hours) : null;
      }
      if (input.geoMode !== undefined) {
        const geo = await this.resolveGeo(
          input.geoMode,
          input.locations,
          "global",
        );
        update.geoMode = geo.mode;
        await this.locations.replaceTargets(tx, "stack", stack.id, geo.targets);
      } else if (input.locations !== undefined) {
        throw new BadRequestException(
          "Choose inherit, global, or targeted before changing ad group locations.",
        );
      }
      const [updated] = await tx
        .update(adsCreativeStacks)
        .set(update)
        .where(eq(adsCreativeStacks.id, stack.id))
        .returning();
      return updated;
    }, live ? 'live' : false);
  }

  async deleteStack(campaignId: string, stackId: string, advertiserId: string, control?: MutationControl, live = false) {
    return this.workflow.mutate(campaignId, advertiserId, "delete_stack", control, { stackId }, async (tx) => {
      const campaign = await this.campaignForUpdate(
        tx,
        campaignId,
        advertiserId,
      );
      if (!live) this.assertEditable(campaign);
      const stacks = await tx
        .select()
        .from(adsCreativeStacks)
        .where(and(eq(adsCreativeStacks.campaignId, campaignId), eq(adsCreativeStacks.archived, false)))
        .orderBy(asc(adsCreativeStacks.position));
      if (stacks.length <= 1)
        throw new BadRequestException("The last ad group cannot be removed.");
      const stack = stacks.find((s: typeof adsCreativeStacks.$inferSelect) => s.id === stackId);
      if (!stack) throw new NotFoundException("Ad group not found.");
      if (stack.position === 1)
        throw new BadRequestException(
          "The first ad group cannot be removed.",
        );
      if (live && campaign.status === 'active') {
        const [other] = await tx.select({id:adsCreatives.id}).from(adsCreatives)
          .innerJoin(adsCreativeStacks,eq(adsCreativeStacks.id,adsCreatives.adStackId))
          .where(and(eq(adsCreatives.campaignId,campaignId),eq(adsCreatives.status,'active'),eq(adsCreatives.reviewStatus,'approved'),
            eq(adsCreativeStacks.archived,false),eq(adsCreativeStacks.reviewStatus,'approved'),sql`${adsCreativeStacks.id} <> ${stackId}`)).limit(1);
        if (!other) throw new ConflictException('Pause the campaign before archiving its last delivering ad group.');
      }
      await tx.update(adsCreatives).set({ status: 'archived' }).where(eq(adsCreatives.adStackId, stack.id));
      await tx
        .delete(crimfigGeoTargets)
        .where(
          and(
            eq(crimfigGeoTargets.ownerType, "stack"),
            eq(crimfigGeoTargets.ownerId, stack.id),
          ),
        );
      await tx
        .update(adsCreativeStacks).set({ archived: true })
        .where(eq(adsCreativeStacks.id, stack.id));
      return { deleted: true };
    }, live ? 'live' : false);
  }

  // ── Creatives ───────────────────────────────────────────────────────────────

  private async validateCreative(
    tx: any,
    advertiserId: string,
    input: CreativeInput,
    partial = false,
  ): Promise<{
    adType: AdType;
    headline: string | null;
    bodyText: string | null;
    ctaText: string | null;
    destinationUrl: string;
    adFormat: AdFormat;
    imageUrl: string | null;
    videoUrl: string | null;
    posterUrl: string | null;
    mediaAssetId: string | null;
    mediaFormat: "image" | "gif" | "video";
    width?: number | null;
    height?: number | null;
    sizePolicy?:CreativeSizePolicy;
    allowedPresetIds?:string|null;
  }> {
    const destinationUrl = partial && !input.destinationUrl?.trim() ? "" : assertHttpUrl(input.destinationUrl);
    const adFormat = (input.adFormat || "card") as AdFormat;
    if (!AD_FORMATS.includes(adFormat))
      throw new BadRequestException("Unsupported display format.");

    let adType = input.adType;
    if (!adType) {
      adType = input.videoUrl ? "video" : input.imageUrl ? "image" : "text";
    }
    if (!advertiserCanAuthorType(adType)) throw new BadRequestException("This ad type is not available. Use an image ad.");
    if (!AD_TYPES.includes(adType))
      throw new BadRequestException("Unsupported ad type.");
    if (adType === "video" && !adTypeOpen("video")) {
      throw new BadRequestException("Video authoring is not available yet.");
    }

    if (adType === "text") {
      const headline = textAdWords(input.headline, "Headline", TEXT_AD_RULES.headlineMax);
      if (!partial && !headline) throw new BadRequestException("A headline is required for text ads.");
      if (destinationUrl && !destinationUrl.startsWith("https:"))
        throw new BadRequestException("The website link of a text ad must start with https://.");
      const ctaText = input.ctaText?.trim() || TEXT_AD_RULES.buttons[0];
      if (!TEXT_AD_RULES.buttons.some(button => button === ctaText))
        throw new BadRequestException("Choose a button from the list.");
      return {
        adType,
        headline,
        bodyText: textAdWords(input.bodyText, "Text", TEXT_AD_RULES.bodyMax),
        ctaText,
        destinationUrl,
        adFormat,
        imageUrl: null,
        videoUrl: null,
        posterUrl: null,
        mediaAssetId: null,
        mediaFormat: "image",
        width: null,
        height: null,
      };
    }

    // Image/video artwork may contain the entire advertising message.
    const headline = input.headline?.trim()
      ? cleanString(input.headline, "Headline", 100)
      : null;
    const bodyText = input.bodyText?.trim()
      ? cleanString(input.bodyText, "Body text", 2000)
      : null;
    const ctaText = input.ctaText?.trim()
      ? cleanString(input.ctaText, "Call to action", 50)
      : null;

    let asset: typeof adsMediaAssets.$inferSelect | undefined;
    if (input.mediaAssetId) {
      [asset] = await tx
        .select()
        .from(adsMediaAssets)
        .where(
          and(
            eq(adsMediaAssets.id, input.mediaAssetId),
            eq(adsMediaAssets.ownerId, advertiserId),
            eq(adsMediaAssets.status, "ready"),
          ),
        )
        .limit(1);
      if (!asset)
        throw new BadRequestException(
          "The selected media asset is not owned by this advertiser or is not ready.",
        );
    } else {
      const candidate =
        adType === "video"
          ? input.videoUrl
          : adType === "image"
            ? input.imageUrl
            : undefined;
      if (candidate) {
        [asset] = await tx
          .select()
          .from(adsMediaAssets)
          .where(
            and(
              eq(adsMediaAssets.cdnUrl, candidate),
              eq(adsMediaAssets.ownerId, advertiserId),
              eq(adsMediaAssets.status, "ready"),
            ),
          )
          .limit(1);
      }
    }

    if (!asset && partial && !input.mediaAssetId && !input.imageUrl && !input.videoUrl) {
      const sizePolicy=input.sizePolicy??'dynamic';
      if(!['legacy','dynamic','single','selected'].includes(sizePolicy)||input.allowedPresetIds!==undefined&&(!Array.isArray(input.allowedPresetIds)||input.allowedPresetIds.length>9||input.allowedPresetIds.some(id=>!isApprovedImagePreset(id))))throw new BadRequestException('Choose a supported image size policy.');
      return {adType,headline,bodyText,ctaText,destinationUrl,adFormat,imageUrl:null,videoUrl:null,posterUrl:null,mediaAssetId:null,mediaFormat:'image',sizePolicy,allowedPresetIds:sizePolicy==='legacy'||sizePolicy==='dynamic'?null:JSON.stringify(input.allowedPresetIds??[])};
    }
    if (!asset) throw new BadRequestException(`A validated ${adType} asset is required.`);
    if (adType === "image" && asset.bytes > 300000)
      throw new BadRequestException(
        "Prepare this image to a delivered size of at most 300 KB.",
      );
    if (
      adType === "image" &&
      asset.preparation &&
      (asset.preparation as any).layout !== adFormat
    )
      throw new BadRequestException(
        "Prepared image layout does not match this creative.",
      );
    if (adType === "image" && !asset.mimeType.startsWith("image/")) {
      throw new BadRequestException("The selected asset is not an image.");
    }
    if (adType === "video" && !asset.mimeType.startsWith("video/")) {
      throw new BadRequestException(
        "The selected asset is not a supported video.",
      );
    }
    return {
      adType,
      headline,
      bodyText,
      ctaText,
      destinationUrl,
      adFormat,
      imageUrl: adType === "image" ? asset.cdnUrl : null,
      videoUrl: adType === "video" ? asset.cdnUrl : null,
      posterUrl: asset.thumbnailUrl || null,
      mediaAssetId: asset.id,
      ...(adType==='image'?validateCreativeSizePolicy(input.sizePolicy,input.allowedPresetIds,asset):{}),
      width: asset.width,
      height: asset.height,
      mediaFormat:
        asset.mimeType === "image/gif"
          ? "gif"
          : adType === "video"
            ? "video"
            : "image",
    };
  }

  async addCreative(
    campaignId: string,
    advertiserId: string,
    input: CreativeInput,
    control?: MutationControl,
    live = false,
  ) {
    return this.workflow.mutate(campaignId, advertiserId, "add_creative", control, input, async (tx) => {
      const campaign = await this.campaignForUpdate(
        tx,
        campaignId,
        advertiserId,
      );
      if (!live) this.assertEditable(campaign);
      const [stack] = input.adStackId
        ? await tx
            .select()
            .from(adsCreativeStacks)
            .where(
              and(
                eq(adsCreativeStacks.id, input.adStackId),
                eq(adsCreativeStacks.archived, false),
                eq(adsCreativeStacks.campaignId, campaignId),
              ),
            )
            .limit(1)
        : await tx
            .select()
            .from(adsCreativeStacks)
            .where(and(eq(adsCreativeStacks.campaignId, campaignId), eq(adsCreativeStacks.archived, false)))
            .orderBy(asc(adsCreativeStacks.position))
            .limit(1);
      if (!stack)
        throw new BadRequestException(
          "Choose a valid ad group for this campaign.",
        );
      const validated = await this.validateCreative(tx, advertiserId, input);
      if(input.sizePolicy==='legacy')throw new BadRequestException('New ads use Dynamic Ad or an explicit approved-size restriction.');
      if (live) await requirePoliticalAnswer(tx, [input.politicalAnswer]);
      const [creative] = await tx
        .insert(adsCreatives)
        .values({
          campaignId,
          adStackId: stack.id,
          adType: validated.adType,
          headline: validated.headline,
          bodyText: validated.bodyText,
          ctaText: validated.ctaText,
          destinationUrl: validated.destinationUrl,
          imageUrl: validated.imageUrl,
          videoUrl: validated.videoUrl,
          posterUrl: validated.posterUrl,
          mediaAssetId: validated.mediaAssetId,
          sizePolicy:validated.sizePolicy,allowedPresetIds:validated.allowedPresetIds,width:validated.width,height:validated.height,
          adFormat: validated.adFormat,
          mediaFormat: validated.mediaFormat,
          politicalAnswer: input.politicalAnswer ?? null,
          reviewStatus: "pending",
          status: "active",
        })
        .returning();
      return creative;
    }, live ? 'live' : false);
  }

  async replaceCreative(
    creativeId: string,
    advertiserId: string,
    input: Partial<CreativeInput>,
    control?: MutationControl,
    live = false,
  ) {
    const [parent] = await this.db.select({ campaignId: adsCreatives.campaignId }).from(adsCreatives)
      .innerJoin(adsCampaigns, eq(adsCreatives.campaignId, adsCampaigns.id))
      .where(and(eq(adsCreatives.id, creativeId), eq(adsCampaigns.advertiserId, advertiserId))).limit(1);
    if (!parent) throw new NotFoundException('Creative not found.');
    return this.workflow.mutate(parent.campaignId, advertiserId, "replace_creative", control, { creativeId, ...input }, async (tx) => {
      const [existing] = await tx
        .select({ creative: adsCreatives, campaign: adsCampaigns })
        .from(adsCreatives)
        .innerJoin(adsCampaigns, eq(adsCreatives.campaignId, adsCampaigns.id))
        .where(
          and(
            eq(adsCreatives.id, creativeId),
            eq(adsCampaigns.advertiserId, advertiserId),
          ),
        )
        .limit(1);
      if (!existing)
        throw new NotFoundException(
          "Creative asset not found or unauthorized.",
        );
      const campaign = await this.campaignForUpdate(
        tx,
        existing.campaign.id,
        advertiserId,
      );
      if (!live) this.assertEditable(campaign);

      const merged: CreativeInput = {
        sizePolicy:input.sizePolicy??existing.creative.sizePolicy as CreativeSizePolicy,
        allowedPresetIds:input.allowedPresetIds??parseJsonArray(existing.creative.allowedPresetIds,[]),
        adStackId: input.adStackId || existing.creative.adStackId,
        adType: (input.adType || existing.creative.adType) as AdType,
        headline: input.headline ?? existing.creative.headline,
        bodyText: input.bodyText ?? existing.creative.bodyText ?? undefined,
        ctaText: input.ctaText ?? existing.creative.ctaText,
        destinationUrl:
          input.destinationUrl ?? existing.creative.destinationUrl,
        imageUrl:
          input.imageUrl !== undefined
            ? input.imageUrl
            : (existing.creative.imageUrl ?? undefined),
        videoUrl:
          input.videoUrl !== undefined
            ? input.videoUrl
            : (existing.creative.videoUrl ?? undefined),
        adFormat: (input.adFormat || existing.creative.adFormat) as AdFormat,
        mediaAssetId: input.mediaAssetId,
      };
      if (
        merged.adType === "text" &&
        !input.mediaAssetId &&
        input.imageUrl === undefined &&
        input.videoUrl === undefined
      ) {
        merged.imageUrl = undefined;
        merged.videoUrl = undefined;
      }
      const [targetStack] = await tx.select().from(adsCreativeStacks).where(and(eq(adsCreativeStacks.id, merged.adStackId!), eq(adsCreativeStacks.campaignId, campaign.id), eq(adsCreativeStacks.archived, false))).limit(1);
      if (!targetStack || existing.creative.status === 'archived') throw new BadRequestException('Choose a current ad group in this campaign.');
      merged.mediaAssetId = input.mediaAssetId === undefined ? existing.creative.mediaAssetId : input.mediaAssetId;
      const validated = await this.validateCreative(tx, advertiserId, merged);
      if (live) await requirePoliticalAnswer(tx, [input.politicalAnswer]);
      const values = {
          // A changed ad needs a new answer and a new check.
          politicalAnswer: input.politicalAnswer ?? null,
          politicalLabel: null,
          adStackId: merged.adStackId,
          adType: validated.adType,
          headline: validated.headline,
          bodyText: validated.bodyText,
          ctaText: validated.ctaText,
          destinationUrl: validated.destinationUrl,
          imageUrl: validated.imageUrl,
          videoUrl: validated.videoUrl,
          posterUrl: validated.posterUrl,
          mediaAssetId: validated.mediaAssetId,
          sizePolicy:validated.sizePolicy,allowedPresetIds:validated.allowedPresetIds,width:validated.width,height:validated.height,
          adFormat: validated.adFormat,
          mediaFormat: validated.mediaFormat,
          reviewStatus: "pending" as const,
          rejectionReason: null,
          reviewedAt: null,
          updatedAt: new Date(),
        };
      if (live) {
        const current = existing.creative;
        if (merged.adStackId !== current.adStackId) throw new BadRequestException('A replacement stays in the same ad group as the current ad.');
        // An approved ad keeps running until its replacement is approved. An ad that never ran is simply swapped.
        const runningId = current.reviewStatus === 'approved' ? current.id : current.replacesCreativeId;
        const dropped = [
          ...(current.reviewStatus === 'approved' ? [] : [eq(adsCreatives.id, current.id), eq(adsCreatives.replacesCreativeId, current.id)]),
          ...(runningId ? [eq(adsCreatives.replacesCreativeId, runningId)] : []),
        ];
        await tx.update(adsCreatives).set({status:'archived',updatedAt:new Date()}).where(and(eq(adsCreatives.campaignId,campaign.id),or(...dropped)));
        const [replacement] = await tx.insert(adsCreatives).values({
          ...values, campaignId: campaign.id, status: 'active', replacesCreativeId: runningId,
          primaryReviewerId: null, primaryReviewedAt: null, managerReviewerId: null, managerReviewedAt: null,
        }).returning();
        return replacement;
      }
      const [updated] = await tx.update(adsCreatives).set(values).where(eq(adsCreatives.id,creativeId)).returning();
      return updated;
    }, live ? 'live' : false);
  }

  // ── Review submission ───────────────────────────────────────────────────────

  async replaceLiveCreative(id: string, creativeId: string, owner: string, input: any) {
    const [creative] = await this.db.select({id:adsCreatives.id}).from(adsCreatives)
      .innerJoin(adsCampaigns,eq(adsCampaigns.id,adsCreatives.campaignId))
      .where(and(eq(adsCreatives.id,creativeId),eq(adsCreatives.campaignId,id),eq(adsCampaigns.advertiserId,owner))).limit(1);
    if (!creative) throw new NotFoundException('Creative not found in this campaign.');
    return this.replaceCreative(creativeId,owner,input,input,true);
  }

  /** Wording and sizes go live at once. Images, links and the words of a text ad go through a reviewed replacement instead. */
  async updateLiveCreativeContent(id: string, creativeId: string, owner: string, input: any) {
    return this.workflow.mutate(id,owner,'live_creative_content',input,{creativeId,...input},async tx => {
      const fields = ['headline','bodyText','ctaText','sizePolicy','allowedPresetIds'];
      const sent = Object.keys(input).filter(key => input[key] !== undefined && !['expectedRevision','expectedUpdatedAt','requestId'].includes(key));
      if (!sent.length || sent.some(key => !fields.includes(key))) throw new BadRequestException('Only wording, button text and sizes can change without a review.');
      const [creative] = await tx.select().from(adsCreatives).where(and(eq(adsCreatives.id,creativeId),eq(adsCreatives.campaignId,id))).limit(1);
      if (!creative || creative.status === 'archived') throw new NotFoundException('Current creative not found.');
      if (creative.reviewStatus !== 'approved') throw new ConflictException('Only an approved ad can change without a review.');
      if (creative.adType === 'text') throw new BadRequestException('The words are the whole ad here, so a change needs a review. Use Replace creative.');
      const update: Partial<typeof adsCreatives.$inferInsert> = { updatedAt: new Date() };
      const text = (value: string, label: string, max: number) => value.trim() ? cleanString(value, label, max) : null;
      if (input.headline !== undefined) update.headline = text(input.headline, 'Headline', 100);
      if (input.bodyText !== undefined) update.bodyText = text(input.bodyText, 'Body text', 2000);
      if (input.ctaText !== undefined) update.ctaText = text(input.ctaText, 'Call to action', 50);
      // New words could make the ad political, so staff label it again.
      if ((['headline','bodyText','ctaText'] as const).some(key => update[key] !== undefined && update[key] !== creative[key])) update.politicalLabel = null;
      if (input.sizePolicy !== undefined || input.allowedPresetIds !== undefined) {
        const policy = input.sizePolicy ?? creative.sizePolicy;
        if (creative.adType !== 'image') throw new BadRequestException('Sizes can be chosen only for image ads.');
        if (policy === 'legacy' && creative.sizePolicy !== 'legacy') throw new BadRequestException('Choose Dynamic Ad or approved sizes.');
        const [asset] = creative.mediaAssetId ? await tx.select().from(adsMediaAssets).where(and(eq(adsMediaAssets.id,creative.mediaAssetId),eq(adsMediaAssets.ownerId,owner))).limit(1) : [];
        if (!asset) throw new BadRequestException('Replace the image before choosing its sizes.');
        Object.assign(update, validateCreativeSizePolicy(policy,input.allowedPresetIds ?? (policy === creative.sizePolicy ? parseJsonArray(creative.allowedPresetIds,[]) : []),asset));
      }
      const [updated] = await tx.update(adsCreatives).set(update).where(eq(adsCreatives.id,creativeId)).returning();
      return updated;
    },'live');
  }

  async updateLiveCreativeStatus(id: string, creativeId: string, owner: string, input: any) {
    return this.workflow.mutate(id,owner,'live_creative_status',input,{creativeId,...input},async tx => {
      if (Object.keys(input).some(key => !['status','adStackId','expectedRevision','expectedUpdatedAt','requestId'].includes(key)) ||
          !['active','paused','archived'].includes(input.status)) throw new BadRequestException('Invalid creative state change.');
      const [creative] = await tx.select().from(adsCreatives).where(and(eq(adsCreatives.id,creativeId),eq(adsCreatives.campaignId,id))).limit(1);
      if (!creative || creative.status === 'archived') throw new NotFoundException('Current creative not found.');
      if (creative.replacesCreativeId && creative.reviewStatus !== 'approved' && input.status === 'archived') {
        const [withdrawn] = await tx.update(adsCreatives).set({status:'archived',updatedAt:new Date()}).where(eq(adsCreatives.id,creativeId)).returning();
        return withdrawn;
      }
      if (creative.reviewStatus !== 'approved') throw new ConflictException('Only an approved creative can use live controls.');
      const target = input.adStackId ?? creative.adStackId;
      const [stack] = await tx.select().from(adsCreativeStacks).where(and(eq(adsCreativeStacks.id,target),eq(adsCreativeStacks.campaignId,id),eq(adsCreativeStacks.archived,false))).limit(1);
      if (!stack || (target !== creative.adStackId && stack.reviewStatus !== 'approved')) throw new ConflictException('Choose an approved active ad group.');
      const [updated] = await tx.update(adsCreatives).set({status:input.status,adStackId:target,updatedAt:new Date()}).where(eq(adsCreatives.id,creativeId)).returning();
      // A waiting replacement moves with its ad, and has nothing to replace once that ad is archived.
      await tx.update(adsCreatives).set({adStackId:target,...(input.status==='archived'?{status:'archived' as const}:{}),updatedAt:new Date()})
        .where(and(eq(adsCreatives.replacesCreativeId,creativeId),ne(adsCreatives.status,'archived')));
      return updated;
    },'live');
  }

  async beginEdit(id: string, owner: string, control: MutationControl & { submissionId?: string }) {
    return this.workflow.mutate(id, owner, 'begin_edit', control, { submissionId: control.submissionId }, async (tx,c) => {
      if (['suspended','trash','cancelled','completed'].includes(c.status) || c.submissionIntentId) throw new ConflictException('This campaign cannot begin editing now.');
      if (c.currentSubmissionId && c.currentSubmissionId !== control.submissionId) throw new ConflictException('The submission changed. Reload before editing.');
      if (c.currentSubmissionId) await tx.update(adsCampaignSubmissions).set({ state:'superseded', updatedAt:new Date() }).where(eq(adsCampaignSubmissions.id,c.currentSubmissionId));
      const [updated] = await tx.update(adsCampaigns).set({ status:'draft', moderationStatus:'draft', currentSubmissionId:null,
        approvedSubmissionId:null, approvedRevision:null, primaryReviewerId:null, managerReviewerId:null, primaryReviewedAt:null, managerReviewedAt:null, updatedAt:new Date() }).where(eq(adsCampaigns.id,id)).returning();
      await tx.update(adsCreatives).set({ reviewStatus:'pending', rejectionReason:null, reviewedAt:null, primaryReviewerId:null, managerReviewerId:null, primaryReviewedAt:null, managerReviewedAt:null }).where(eq(adsCreatives.campaignId,id));
      await withdrawCategoryChange(tx, id);
      // Drop waiting replacements, so a full review cannot approve both versions of one ad.
      await tx.update(adsCreatives).set({ status:'archived', updatedAt:new Date() }).where(and(eq(adsCreatives.campaignId,id),isNotNull(adsCreatives.replacesCreativeId)));
      await tx.update(adsCreativeStacks).set({reviewStatus:'pending',rejectionReason:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null,updatedAt:new Date()}).where(eq(adsCreativeStacks.campaignId,id));
      return updated;
    }, true);
  }

  async deleteCreative(id: string, creativeId: string, owner: string, control: MutationControl) {
    return this.workflow.mutate(id,owner,'delete_creative',control,{creativeId},async(tx) => {
      const [creative] = await tx.update(adsCreatives).set({ status:'archived',updatedAt:new Date() })
        .where(and(eq(adsCreatives.id,creativeId),eq(adsCreatives.campaignId,id))).returning();
      if (!creative) throw new NotFoundException('Creative not found.');
      return { deleted:true, creativeId };
    });
  }

  /** Atomic full editor save. IDs supplied by clients are references, never ownership claims. */
  async saveCampaign(id: string, owner: string, input: any, live = false) {
    return this.workflow.mutate(id,owner,'save_campaign',input,input,async(tx,c) => {
      const patch: any = {};
      if (live) {
        const allowedLive = ['expectedRevision','expectedUpdatedAt','requestId','title','description','channels','dailyBudgetUsd','costPerImpressionCents','costPerClickCents','targetDevices','schedule','frequencyCapPerDay','geoMode','locations','endsAt'];
        if (Object.keys(input).some(key => input[key] !== undefined && !allowedLive.includes(key))) throw new BadRequestException('This field requires the campaign review or escrow workflow.');
        if (input.endsAt !== undefined) {
          const date = new Date(input.endsAt);
          if (!Number.isFinite(date.getTime()) || date <= new Date() || (c.startsAt && date <= c.startsAt)) throw new BadRequestException('Choose a future end date after the start date.');
          patch.endsAt = date;
        }
      }
      const allowed = ['expectedRevision','expectedUpdatedAt','endsAt','requestId','title','description','category','channels','budgetUsd','dailyBudgetUsd','costPerImpressionCents','costPerClickCents','pricingModel','format','targetDevices','schedule','frequencyCapPerDay','geoMode','locations','stacks','useBonusCredit'];
      if (Object.keys(input).some(k => !allowed.includes(k))) throw new BadRequestException('Unsupported campaign field.');
      if (input.useBonusCredit !== undefined && typeof input.useBonusCredit === 'boolean') {
        patch.isBonusDelivery = input.useBonusCredit;
        if (input.useBonusCredit) {
          patch.pricingModel = 'cpm';
          patch.costPerImpressionUsdCents = 50;
        }
      }
      for (const [field,max] of [['title',255],['description',5000],['category',80]] as const) if (input[field] !== undefined) patch[field] = cleanString(input[field],field,max,field==='title') || null;
      if (input.channels !== undefined) {
        if (!Array.isArray(input.channels) || input.channels.length>3 || input.channels.some((v: any)=>!['websites','individuals','mobile_apps'].includes(v))) throw new BadRequestException('Unsupported channel.');
        patch.channels=JSON.stringify([...new Set(input.channels)]);
      }
      if (input.budgetUsd !== undefined) {
        if (!Number.isFinite(input.budgetUsd) || input.budgetUsd<5 || input.budgetUsd>21474836.47) throw new BadRequestException('Invalid campaign budget.');
        const cents=Math.round(input.budgetUsd*100);
        if (cents!==c.budgetUsdCents) {
          const [escrow]=await tx.select().from(adsCampaignEscrows).where(eq(adsCampaignEscrows.campaignId,id)).limit(1);
          if (escrow || c.budgetUsdCents!==c.remainingBudgetUsdCents) throw new ConflictException('A funded budget cannot be resized here. Keep the current budget or create another campaign.');
          patch.budgetUsdCents=cents; patch.remainingBudgetUsdCents=cents;
        }
      }
      const budget=patch.budgetUsdCents??c.budgetUsdCents;
      if (input.dailyBudgetUsd !== undefined) {
        if (input.dailyBudgetUsd===null) { patch.dailyBudgetUsdCents=null; patch.hourlyPacingUsdCents=null; }
        else {
          const cents=Math.round(input.dailyBudgetUsd*100);
          if (!Number.isFinite(input.dailyBudgetUsd) || cents<100 || cents>budget) throw new BadRequestException('Daily budget must be between $1 and the total budget.');
          patch.dailyBudgetUsdCents=cents;patch.hourlyPacingUsdCents=Math.ceil(cents/24);
        }
      } else if (c.dailyBudgetUsdCents>budget) throw new BadRequestException('Daily budget exceeds the new total.');
      for(const [field,column,min] of [['costPerImpressionCents','costPerImpressionUsdCents',50],['costPerClickCents','costPerClickUsdCents',10]] as const) if(input[field]!==undefined) {
        if(!Number.isSafeInteger(input[field]) || input[field]<min || input[field]>2147483647) throw new BadRequestException('The bid is below its floor or out of range.');
        patch[column]=input[field];patch.pricingVersion=2;
      }
      if(input.pricingModel!==undefined) {
        if(!['cpm','cpc'].includes(input.pricingModel)) throw new BadRequestException('Unsupported pricing model.');
        if(input.pricingModel!==c.pricingModel) {
          const [escrow]=await tx.select().from(adsCampaignEscrows).where(eq(adsCampaignEscrows.campaignId,id)).limit(1);
          if(escrow || c.remainingBudgetUsdCents!==c.budgetUsdCents) throw new ConflictException('A funded campaign cannot change pricing model.');
        }
        patch.pricingModel=input.pricingModel;
      }
      if(input.format!==undefined) { if(!AD_FORMATS.includes(input.format)) throw new BadRequestException('Unsupported format.');patch.format=input.format; }
      if(input.targetDevices!==undefined) { const devices=cleanDevices(input.targetDevices);patch.targetDevices=devices?JSON.stringify(devices):null; }
      if(input.schedule!==undefined) { try { patch.schedule=validateSchedule(input.schedule); patch.targetHours=null; } catch(e) { throw new BadRequestException((e as Error).message); } }
      if(input.frequencyCapPerDay!==undefined) { if(!Number.isInteger(input.frequencyCapPerDay)||input.frequencyCapPerDay<1||input.frequencyCapPerDay>100) throw new BadRequestException('Invalid daily frequency cap.');patch.frequencyCapPerDay=input.frequencyCapPerDay; }
      if(input.geoMode!==undefined) {
        const geo=await this.resolveGeo(input.geoMode,input.locations);patch.geoMode=geo.mode;
        await this.locations.replaceTargets(tx,'campaign',id,geo.targets);
      } else if(input.locations!==undefined) throw new BadRequestException('Choose a geographic mode.');
      if(Object.keys(patch).length) await tx.update(adsCampaigns).set({...patch,updatedAt:new Date()}).where(eq(adsCampaigns.id,id));
      if(input.stacks!==undefined) {
        if(!Array.isArray(input.stacks)||input.stacks.length<1||input.stacks.length>30) throw new BadRequestException('Save between one and 30 ad groups.');
        const oldStacks=await tx.select().from(adsCreativeStacks).where(eq(adsCreativeStacks.campaignId,id)).orderBy(asc(adsCreativeStacks.position));
        const oldAds=await tx.select().from(adsCreatives).where(eq(adsCreatives.campaignId,id));
        const keptStacks=new Set<string>(),keptAds=new Set<string>();let nextPosition=Math.max(0,...oldStacks.map((s:any)=>s.position))+1;
        for(const stack of input.stacks) {
          if(!stack || typeof stack!=='object' || Object.keys(stack).some(k=>!['id','name','geoMode','locations','targetDevices','schedule','ads'].includes(k))) throw new BadRequestException('Invalid ad group fields.');
          if(stack.id && (!oldStacks.some((s:any)=>s.id===stack.id&&!s.archived)||keptStacks.has(stack.id))) throw new BadRequestException('Choose a current ad group in this campaign.');
          const geo=await this.resolveGeo(stack.geoMode||'inherit',stack.locations);
          const values={name:cleanString(stack.name,'Ad group name',100,true),geoMode:geo.mode,targetDevices:cleanDevices(stack.targetDevices)?JSON.stringify(cleanDevices(stack.targetDevices)):null,schedule:validateSchedule(stack.schedule??inherited(),true),targetHours:null};
          const [row]=stack.id ? await tx.update(adsCreativeStacks).set({...values,updatedAt:new Date()}).where(eq(adsCreativeStacks.id,stack.id)).returning():await tx.insert(adsCreativeStacks).values({...values,campaignId:id,position:nextPosition++}).returning();
          keptStacks.add(row.id);await this.locations.replaceTargets(tx,'stack',row.id,geo.targets);
          if(!Array.isArray(stack.ads)||stack.ads.length>100) throw new BadRequestException('Invalid ads.');
          for(const ad of stack.ads) {
            if(!ad||typeof ad!=='object'||Object.keys(ad).some(k=>!['id','adType','headline','bodyText','ctaText','destinationUrl','adFormat','mediaAssetId','sizePolicy','allowedPresetIds','politicalAnswer'].includes(k))) throw new BadRequestException('Invalid ad fields.');
            if(ad.politicalAnswer!==undefined&&ad.politicalAnswer!==null&&typeof ad.politicalAnswer!=='boolean') throw new BadRequestException('Answer Yes or No for a political ad.');
            if(ad.id&&(!oldAds.some((a:any)=>a.id===ad.id&&a.status!=='archived')||keptAds.has(ad.id))) throw new BadRequestException('Choose a current creative in this campaign.');
            const previous=oldAds.find((item:any)=>item.id===ad.id);
            if(!previous&&ad.sizePolicy==='legacy')throw new BadRequestException('New ads cannot use a legacy size policy.');
            const valid=await this.validateCreative(tx,owner,{...ad,sizePolicy:ad.sizePolicy??previous?.sizePolicy??'dynamic',allowedPresetIds:ad.allowedPresetIds??parseJsonArray(previous?.allowedPresetIds,[])},true);
            const values={...valid,campaignId:id,adStackId:row.id,status:'active' as const,politicalAnswer:ad.politicalAnswer??null,politicalLabel:null};
            const [saved]=ad.id?await tx.update(adsCreatives).set({...values,updatedAt:new Date()}).where(eq(adsCreatives.id,ad.id)).returning():await tx.insert(adsCreatives).values(values).returning();keptAds.add(saved.id);
          }
        }
        const originalDefault=oldStacks.find((s:any)=>s.position===1&&!s.archived);
        if(originalDefault && !keptStacks.has(originalDefault.id)) throw new BadRequestException('Keep the first ad group; its ads can be changed.');
        for(const ad of oldAds) if(!keptAds.has(ad.id)&&ad.status!=='archived') await tx.update(adsCreatives).set({status:'archived',updatedAt:new Date()}).where(eq(adsCreatives.id,ad.id));
        for(const stack of oldStacks) if(!keptStacks.has(stack.id)&&!stack.archived) await tx.update(adsCreativeStacks).set({archived:true,updatedAt:new Date()}).where(eq(adsCreativeStacks.id,stack.id));
      }
      const [updated]=await tx.select().from(adsCampaigns).where(eq(adsCampaigns.id,id)).limit(1);return updated;
    }, live ? 'live' : false);
  }

  async submitForReview(campaignId: string, advertiserId: string, control?: MutationControl) {
    controlRequired(control);
    const hash=fingerprint({action:'submit',...control});
    const intent=await this.db.transaction(async(tx)=>{
      const campaign=await this.workflow.lock(tx,campaignId,advertiserId);
      const [existing]=await tx.select().from(adsCampaignSubmissions).where(and(eq(adsCampaignSubmissions.campaignId,campaignId),eq(adsCampaignSubmissions.actorId,advertiserId),eq(adsCampaignSubmissions.requestId,control.requestId))).limit(1);
      if(existing) {
        if(existing.fingerprint!==hash || existing.state==='superseded') throw new ConflictException('This submission request changed or was superseded.');
        if(existing.state==='submitted') return existing;
        if(campaign.contentRevision!==existing.contentRevision || (campaign.submissionIntentId && campaign.submissionIntentId!==existing.id)) throw new ConflictException('This submission no longer matches the campaign.');
        await tx.update(adsCampaigns).set({submissionIntentId:existing.id}).where(eq(adsCampaigns.id,campaignId));
        return existing;
      }
      if(campaign.contentRevision!==control.expectedRevision) throw new ConflictException('This campaign changed. Reload before submitting.');
      this.assertEditable(campaign);
      if(campaign.geoMode==='targeted' && !geoTargetingEnabled()) throw locationTargetingUnavailable('Select Global targeting before submitting.');
      const stacks = await tx
        .select()
        .from(adsCreativeStacks)
        .where(and(eq(adsCreativeStacks.campaignId, campaignId), eq(adsCreativeStacks.archived, false)))
        .orderBy(asc(adsCreativeStacks.position));
      for (const stack of stacks) {
        try {
          resolvedSchedule(
            campaign.schedule,
            stack.schedule,
            campaign.targetHours,
            stack.targetHours,
          );
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
      }
      if (stacks.length === 0)
        throw new BadRequestException(
          "Add at least one ad group before submitting.",
        );
      const creatives = await tx
        .select()
        .from(adsCreatives)
        .where(and(eq(adsCreatives.campaignId, campaignId), sql`${adsCreatives.status} <> 'archived'`));
      await requirePoliticalAnswer(tx, creatives.map(c => c.politicalAnswer));
      if (creatives.some(c => !stacks.some(s => s.id === c.adStackId))) throw new BadRequestException('An ad points to an unavailable ad group.');
      for (const creative of creatives) await this.validateCreative(tx, advertiserId, { ...creative, sizePolicy:creative.sizePolicy as CreativeSizePolicy,allowedPresetIds:parseJsonArray(creative.allowedPresetIds,[]),adType:creative.adType, adFormat:creative.adFormat, mediaAssetId:creative.mediaAssetId??undefined, imageUrl:creative.imageUrl??undefined,videoUrl:creative.videoUrl??undefined });
      for (const stack of stacks) {
        const stackCreatives = creatives.filter(
          (c) => c.adStackId === stack.id,
        );
        if (stackCreatives.length === 0)
          throw new BadRequestException(
            `${stack.name} needs at least one complete ad.`,
          );
        for (const creative of stackCreatives) {
          if (
            (creative.adType === "text" && !creative.headline?.trim()) ||
            !creative.destinationUrl?.trim()
          ) {
            throw new BadRequestException(
              `${stack.name} has an ad with missing headline or destination.`,
            );
          }
          if (creative.adType === "image" && !creative.imageUrl) {
            throw new BadRequestException(
              `${stack.name} has an image ad without an image asset.`,
            );
          }
          if (creative.adType === "video" && !creative.videoUrl) {
            throw new BadRequestException(
              `${stack.name} has a video ad without a video asset.`,
            );
          }
          if (creative.mediaAssetId) {
            const [asset] = await tx
              .select({ id: adsMediaAssets.id })
              .from(adsMediaAssets)
              .where(
                and(
                  eq(adsMediaAssets.id, creative.mediaAssetId),
                  eq(adsMediaAssets.ownerId, advertiserId),
                  eq(adsMediaAssets.status, "ready"),
                ),
              )
              .limit(1);
            if (!asset)
              throw new BadRequestException(
                `${stack.name} has an ad whose media asset is unavailable.`,
              );
          }
        }
        if (stack.geoMode === "targeted") {
          if (!geoTargetingEnabled())
            throw locationTargetingUnavailable(
              "Location targeting is not available yet. Set the ad group’s locations to Global or the same as the campaign.",
            );
          const targets = await tx
            .select({ id: crimfigGeoTargets.id })
            .from(crimfigGeoTargets)
            .where(
              and(
                eq(crimfigGeoTargets.ownerType, "stack"),
                eq(crimfigGeoTargets.ownerId, stack.id),
              ),
            )
            .limit(1);
          if (targets.length === 0)
            throw new BadRequestException(
              `${stack.name} has targeted geography but no locations.`,
            );
        }
      }
      if (campaign.geoMode === "targeted") {
        const targets = await tx
          .select({ id: crimfigGeoTargets.id })
          .from(crimfigGeoTargets)
          .where(
            and(
              eq(crimfigGeoTargets.ownerType, "campaign"),
              eq(crimfigGeoTargets.ownerId, campaign.id),
            ),
          )
          .limit(1);
        if (targets.length === 0)
          throw new BadRequestException(
            "Choose at least one campaign location, or select Global.",
          );
      }

      const before=await this.workflow.snapshot(tx,campaign);
      const [submission]=await tx.insert(adsCampaignSubmissions).values({campaignId,actorId:advertiserId,requestId:control.requestId,contentRevision:campaign.contentRevision,fingerprint:hash,snapshot:before,snapshotHash:fingerprint(before),state:'funding_pending'}).returning();
      await tx.update(adsCampaigns).set({submissionIntentId:submission.id}).where(eq(adsCampaigns.id,campaignId));
      await this.workflow.audit(tx,before,{...before,campaign:{...before.campaign,submissionIntentId:submission.id}},advertiserId,'submission_prepared',control.requestId,['submissionIntentId']);
      return submission;
    });
    if(intent.state==='submitted') {
      const [c]=await this.db.select().from(adsCampaigns).where(and(eq(adsCampaigns.id,campaignId),eq(adsCampaigns.advertiserId,advertiserId))).limit(1);
      if(c.currentSubmissionId!==intent.id) throw new ConflictException('This review was superseded.');return c;
    }
    const snapshot=intent.snapshot as any;
    const isBonusCampaign = Boolean(snapshot?.campaign?.isBonusDelivery);
    let receipt:any;
    if (isBonusCampaign) {
      if (!this.milestones) throw new ServiceUnavailableException('Bonus credit service unavailable.');
      try { return await this.db.transaction(async(tx)=>{
        const c=await this.workflow.lock(tx,campaignId,advertiserId);
        const [submission]=await tx.select().from(adsCampaignSubmissions).where(eq(adsCampaignSubmissions.id,intent.id)).limit(1);
        if(submission.state==='submitted' && c.currentSubmissionId===intent.id) return c;
        if(c.contentRevision!==intent.contentRevision || c.submissionIntentId!==intent.id || ['suspended','trash','completed','cancelled'].includes(c.status)) throw new ConflictException('This revision cannot enter review.');
        // Credit from an earlier submission is still held, so hold only the unspent budget (PLAN-0204).
        const bonusReservedCents=Math.max(c.budgetUsdCents,c.bonusSpentCents);
        await this.milestones!.setBonusHoldForCampaignTx(tx, advertiserId, campaignId, bonusReservedCents-c.bonusSpentCents, control.requestId);
        const before=await this.workflow.snapshot(tx,c), now=new Date();
        const [updated]=await tx.update(adsCampaigns).set({bonusReservedCents,isBonusDelivery:true,status:'paused',moderationStatus:'pending_primary_review',currentSubmissionId:intent.id,submissionIntentId:null,submittedAt:now,approvedSubmissionId:null,approvedRevision:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null,updatedAt:now}).where(eq(adsCampaigns.id,campaignId)).returning();
        await tx.update(adsCreatives).set({reviewStatus:'pending',rejectionReason:null,reviewedAt:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null}).where(and(eq(adsCreatives.campaignId,campaignId),sql`${adsCreatives.status} <> 'archived'`));
        await tx.update(adsCreativeStacks).set({reviewStatus:'pending',rejectionReason:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null,updatedAt:new Date()}).where(eq(adsCreativeStacks.campaignId,campaignId));
        await tx.update(adsCampaignSubmissions).set({state:'submitted',submittedAt:now,updatedAt:now,fundingReference:{kind:'bonus_credit',amountCents:snapshot.campaign.budgetUsdCents}}).where(eq(adsCampaignSubmissions.id,intent.id));
        await this.workflow.audit(tx,before,await this.workflow.snapshot(tx,updated),advertiserId,'submit_review',control.requestId,['currentSubmissionId','moderationStatus','bonusReservedCents']);
        await queueReviewRequest(tx,{id:intent.id,campaignId,title:updated.title});
        return updated;
      }); } catch(error) {
        await this.recordFundingFailure(campaignId,advertiserId,intent.id,error);
        throw error;
      }
    }
    try {
      // Billing validates its durable receipt even when the same campaign was funded before.
      receipt=await this.escrowService.lockCampaignBudget({campaignId,userId:advertiserId,amountUsdCents:snapshot.campaign.budgetUsdCents,campaignTitle:snapshot.campaign.title});
      if(!receipt?.transactionId || !receipt?.operationId || receipt?.escrow?.status!=='active') throw new ServiceUnavailableException('Funding needs reconciliation.');
    } catch(error) {
      await this.recordFundingFailure(campaignId,advertiserId,intent.id,error);
      throw error;
    }
    return this.db.transaction(async(tx)=>{
      const c=await this.workflow.lock(tx,campaignId,advertiserId);
      const [submission]=await tx.select().from(adsCampaignSubmissions).where(eq(adsCampaignSubmissions.id,intent.id)).limit(1);
      if(submission.state==='submitted' && c.currentSubmissionId===intent.id) return c;
      if(c.contentRevision!==intent.contentRevision || c.submissionIntentId!==intent.id || ['suspended','trash','completed','cancelled'].includes(c.status)) throw new ConflictException('Funding is retained for reconciliation; this revision cannot enter review.');
      const before=await this.workflow.snapshot(tx,c), now=new Date();
      // Wallet money now pays for this campaign, so return any bonus credit it still holds (PLAN-0204).
      if(this.milestones) await this.milestones.setBonusHoldForCampaignTx(tx,advertiserId,campaignId,0,control.requestId);
      const [updated]=await tx.update(adsCampaigns).set({bonusReservedCents:c.bonusSpentCents,status:'paused',moderationStatus:'pending_primary_review',currentSubmissionId:intent.id,submissionIntentId:null,submittedAt:now,approvedSubmissionId:null,approvedRevision:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null,updatedAt:now}).where(eq(adsCampaigns.id,campaignId)).returning();
      await tx.update(adsCreatives).set({reviewStatus:'pending',rejectionReason:null,reviewedAt:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null}).where(and(eq(adsCreatives.campaignId,campaignId),sql`${adsCreatives.status} <> 'archived'`));
      await tx.update(adsCreativeStacks).set({reviewStatus:'pending',rejectionReason:null,primaryReviewerId:null,managerReviewerId:null,primaryReviewedAt:null,managerReviewedAt:null,updatedAt:new Date()}).where(eq(adsCreativeStacks.campaignId,campaignId));
      await tx.update(adsCampaignSubmissions).set({state:'submitted',submittedAt:now,updatedAt:now,fundingReference:{transactionId:receipt.transactionId,operationId:receipt.operationId,escrowId:receipt.escrow.id}}).where(eq(adsCampaignSubmissions.id,intent.id));
      await this.workflow.audit(tx,before,await this.workflow.snapshot(tx,updated),advertiserId,'submit_review',control.requestId,['currentSubmissionId','moderationStatus']);
      await queueReviewRequest(tx,{id:intent.id,campaignId,title:updated.title});
      return updated;
    });
  }

  /** A confirmed refusal frees the campaign for editing. An unknown result keeps it locked until checked. */
  private async recordFundingFailure(campaignId:string,advertiserId:string,submissionId:string,error:unknown) {
    const confirmed=error instanceof ConflictException || error instanceof BadRequestException;
    await this.db.transaction(async(tx)=>{
      const c=await this.workflow.lock(tx,campaignId,advertiserId);
      const [record]=await tx.select().from(adsCampaignSubmissions).where(eq(adsCampaignSubmissions.id,submissionId)).limit(1);
      if(record?.state==='submitted') return;
      await tx.update(adsCampaignSubmissions).set({state:confirmed?'funding_rejected':'funding_unknown',updatedAt:new Date()}).where(eq(adsCampaignSubmissions.id,submissionId));
      if(confirmed && c.submissionIntentId===submissionId) await tx.update(adsCampaigns).set({submissionIntentId:null}).where(eq(adsCampaigns.id,campaignId));
    });
  }

  async mutationResult(campaignId:string,owner:string,requestId:string) {
    await this.getCampaignDetails(campaignId,owner);
    const [mutation]=await this.db.select().from(schema.adsCampaignMutations).where(and(eq(schema.adsCampaignMutations.campaignId,campaignId),eq(schema.adsCampaignMutations.actorId,owner),eq(schema.adsCampaignMutations.requestId,requestId))).limit(1);
    const [submission]=await this.db.select({id:adsCampaignSubmissions.id,state:adsCampaignSubmissions.state,contentRevision:adsCampaignSubmissions.contentRevision}).from(adsCampaignSubmissions).where(and(eq(adsCampaignSubmissions.campaignId,campaignId),eq(adsCampaignSubmissions.actorId,owner),eq(adsCampaignSubmissions.requestId,requestId))).limit(1);
    return { mutation:mutation?.result??null, submission:submission??null };
  }

  // ── Reads ───────────────────────────────────────────────────────────────────

  async campaignPage(advertiserId:string,status='all',page=1,pageSize=25,search='',sort='newest') {
    if(!Number.isSafeInteger(page)||page<1||page>100000||!Number.isSafeInteger(pageSize)||pageSize<1||pageSize>100) throw new BadRequestException('Invalid campaign page.');
    const owner=eq(adsCampaigns.advertiserId,advertiserId);
    const review=or(eq(adsCampaigns.moderationStatus,'pending_primary_review'),eq(adsCampaigns.moderationStatus,'pending_manager_approval'));
    if(!['all','draft','active','paused','under_review','rejected','trash','suspended','completed','cancelled'].includes(status)) throw new BadRequestException('Unsupported campaign filter.');
    if (typeof search !== 'string' || search.length > 100) {
      throw new BadRequestException('Invalid campaign search or sort.');
    }
    const matches = search.trim()
      ? sql`strpos(lower(${adsCampaigns.title}), lower(${search.trim()})) > 0`
      : undefined;
    // An ended or used-up campaign keeps its stored status, so its owner can still extend it and no reward or money rule changes.
    const finished=sql<boolean>`coalesce(${adsCampaigns.moderationStatus} = 'approved' AND ${adsCampaigns.status} IN ('active','paused') AND (${adsCampaigns.remainingBudgetUsdCents} <= 0 OR ${adsCampaigns.endsAt} <= now()), false)`;
    const statusFilter=status==='all'?and(owner,sql`${adsCampaigns.status} <> 'trash'`):and(owner,status==='under_review'?review:status==='completed'?or(eq(adsCampaigns.status,'completed'),finished):and(eq(adsCampaigns.status,status as any),sql`NOT ${finished}`,status==='paused'?sql`${adsCampaigns.moderationStatus} NOT IN ('pending_primary_review','pending_manager_approval')`:undefined));
    const filtered = and(statusFilter, matches);
    const order = campaignListOrder(sort);
    return this.db.transaction(async tx=>{
      const rows=await tx.select().from(adsCampaigns).where(filtered).orderBy(order,desc(adsCampaigns.id)).limit(pageSize).offset((page-1)*pageSize);
      const [total]=await tx.select({count:sql<number>`count(*)::int`}).from(adsCampaigns).where(filtered);
      const counts=await tx.select({status:adsCampaigns.status,moderationStatus:adsCampaigns.moderationStatus,finished,count:sql<number>`count(*)::int`}).from(adsCampaigns).where(and(owner,matches)).groupBy(adsCampaigns.status,adsCampaigns.moderationStatus,finished);
      const summary:Record<string,number>={all:0};
      for(const row of counts){const key=['pending_primary_review','pending_manager_approval'].includes(row.moderationStatus)?'under_review':row.finished?'completed':row.status;summary[key]=(summary[key]??0)+row.count;if(row.status!=='trash')summary.all+=row.count;}

      // Fetch creative counts for rows
      const rowIds = rows.map(r => r.id);
      const creativeCounts = rowIds.length > 0
        ? await tx
            .select({
              campaignId: adsCreatives.campaignId,
              totalCreatives: sql<number>`count(*)::int`,
              approvedCreatives: sql<number>`count(*) filter (where ${adsCreatives.reviewStatus} = 'approved')::int`,
            })
            .from(adsCreatives)
            .where(and(inArray(adsCreatives.campaignId, rowIds), eq(adsCreatives.status, 'active'), isNull(adsCreatives.replacesCreativeId)))
            .groupBy(adsCreatives.campaignId)
        : [];

      const creativeMap = new Map<string, { total: number; approved: number }>();
      for (const cc of creativeCounts) {
        creativeMap.set(cc.campaignId, { total: cc.totalCreatives || 0, approved: cc.approvedCreatives || 0 });
      }

      const performanceCounts = rowIds.length > 0
        ? await tx
            .select({
              campaignId: eventCampaignId,
              impressionsCount: sql<number>`count(*) filter (where ${adsInteractions.type} = 'impression')::int`,
              clicksCount: sql<number>`count(*) filter (where ${adsInteractions.type} = 'click')::int`,
              hoversCount: sql<number>`count(*) filter (where ${adsInteractions.type} = 'hover')::int`,
              touchesCount: sql<number>`count(*) filter (where ${adsInteractions.type} = 'touch')::int`,
            })
            .from(adsInteractions)
            .leftJoin(adsPlacements, eq(adsInteractions.placementId, adsPlacements.id))
            .leftJoin(schema.adsServes, eq(adsInteractions.serveId, schema.adsServes.id))
            .where(and(inArray(eventCampaignId, rowIds), eq(adsInteractions.isValid, true)))
            .groupBy(eventCampaignId)
        : [];
      const performanceMap = new Map(performanceCounts.map((metrics) => [metrics.campaignId, metrics]));

      const clickCounts = rowIds.length ? await tx.execute<{
        campaignId: string; observed: number; billed: number;
      }>(sql`
        select campaign_id as "campaignId", count(*)::int as observed,
          count(distinct event_id) filter (where click.valid is true and ${billedClick})::int as billed
        from (${observedClickRows({ campaign: sql.join(rowIds.map(id => sql`${id}`), sql`, `) })}) click
        group by campaign_id
      `) : { rows: [] };
      const clicksByCampaign = new Map<string, { observed: number; billed: number }>();
      for (const row of clickCounts.rows) clicksByCampaign.set(row.campaignId, row);
      return {
        items: rows.map(c => {
          const counts = creativeMap.get(c.id) || { total: 0, approved: 0 };
          const metrics = performanceMap.get(c.id);
          return {
            ...c,
            capabilities: campaignCapabilities(c),
            totalCreativesCount: counts.total,
            approvedCreativesCount: counts.approved,
            impressionsCount: Number(metrics?.impressionsCount ?? 0),
            clicksCount: clicksByCampaign.get(c.id)?.observed ?? 0,
            validClicksCount: Number(metrics?.clicksCount ?? 0),
            billedClicksCount: clicksByCampaign.get(c.id)?.billed ?? 0,
            hoversCount: Number(metrics?.hoversCount ?? 0),
            touchesCount: Number(metrics?.touchesCount ?? 0),
          };
        }),
        page,
        pageSize,
        total: total.count,
        counts: summary,
      };
    },{isolationLevel:'repeatable read',accessMode:'read only'});
  }

  async staffCampaignPage(page = 1, pageSize = 25, search?: string) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new BadRequestException('Invalid campaign page.');
    }
    const cleanSearch = search?.trim();
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`SET LOCAL statement_timeout='8s'`);
      const searchCondition = cleanSearch
        ? or(
            sql`${adsCampaigns.title} ILIKE ${'%' + cleanSearch + '%'}`,
            sql`${schema.users.email} ILIKE ${'%' + cleanSearch + '%'}`,
            sql`${adsCampaigns.id}::text ILIKE ${'%' + cleanSearch + '%'}`
          )
        : undefined;

      const rows = await tx
        .select({
          id: adsCampaigns.id,
          title: adsCampaigns.title,
          advertiserId: adsCampaigns.advertiserId,
          advertiserEmail: schema.users.email,
          advertiserAccountStatus: schema.users.status,
          advertiserEmailVerified: schema.users.isEmailVerified,
          status: adsCampaigns.status,
          moderationStatus: adsCampaigns.moderationStatus,
          budgetUsdCents: adsCampaigns.budgetUsdCents,
          dailyBudgetUsdCents: adsCampaigns.dailyBudgetUsdCents,
          remainingBudgetUsdCents: adsCampaigns.remainingBudgetUsdCents,
          pricingModel: adsCampaigns.pricingModel,
          format: adsCampaigns.format,
          createdAt: adsCampaigns.createdAt,
          updatedAt: adsCampaigns.updatedAt,
        })
        .from(adsCampaigns)
        .leftJoin(schema.users, eq(adsCampaigns.advertiserId, schema.users.id))
        .where(searchCondition)
        .orderBy(desc(adsCampaigns.createdAt), desc(adsCampaigns.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);

      const [totalRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(adsCampaigns)
        .leftJoin(schema.users, eq(adsCampaigns.advertiserId, schema.users.id))
        .where(searchCondition);

      return {
        items: rows.map((c: any) => ({
          ...c,
          budgetUsd: c.budgetUsdCents ? c.budgetUsdCents / 100 : 0,
          dailyBudgetUsd: c.dailyBudgetUsdCents ? c.dailyBudgetUsdCents / 100 : null,
          remainingBudgetUsd: c.remainingBudgetUsdCents ? c.remainingBudgetUsdCents / 100 : 0,
        })),
        page,
        pageSize,
        total: totalRow?.count ?? 0,
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async getAdvertiserCampaigns(advertiserId: string, status?: string) {
    const conditions = [eq(adsCampaigns.advertiserId, advertiserId)];
    if (status && status !== "all")
      conditions.push(eq(adsCampaigns.status, status as any));
    const campaigns = await this.db
      .select()
      .from(adsCampaigns)
      .where(and(...conditions))
      .orderBy(desc(adsCampaigns.createdAt));
    return campaigns.map((c) => ({
      capabilities: campaignCapabilities(c),
      ...c,
      budgetUsd: c.budgetUsdCents / 100,
      dailyBudgetUsd: c.dailyBudgetUsdCents
        ? c.dailyBudgetUsdCents / 100
        : null,
      remainingBudgetUsd: c.remainingBudgetUsdCents / 100,
      spentUsd: (c.budgetUsdCents - c.remainingBudgetUsdCents) / 100,
    }));
  }

  async getStaffDeliveryReadiness(campaignId: string) {
    const [campaign] = await this.db.select({ owner: adsCampaigns.advertiserId }).from(adsCampaigns)
      .where(eq(adsCampaigns.id, campaignId)).limit(1);
    if (!campaign) throw new NotFoundException("Campaign not found.");
    const report = await this.getDeliveryReadiness(campaignId, campaign.owner);
    return { ...report, gates: report.gates.map(gate => ({ ...gate, action: undefined })) };
  }

  async getDeliveryReadiness(campaignId: string, advertiserId: string) {
    const paidAds = await paidAdsStatus(this.db, this.billing);
    return this.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout='8s'`);
      const [campaign] = await tx.select().from(adsCampaigns)
        .where(and(eq(adsCampaigns.id, campaignId), eq(adsCampaigns.advertiserId, advertiserId))).limit(1);
      if (!campaign) throw new NotFoundException("Campaign not found.");

      const [accounts, escrows, serves] = await Promise.all([
        tx.select({ status: schema.users.status, verified: schema.users.isEmailVerified })
          .from(schema.users).where(eq(schema.users.id, advertiserId)).limit(1),
        tx.select({ status: adsCampaignEscrows.status, owner: adsCampaignEscrows.userId })
          .from(adsCampaignEscrows).where(eq(adsCampaignEscrows.campaignId, campaignId)).limit(1),
        tx.select({ id: schema.adsServes.id, at: schema.adsServes.servedAt, reservationId: schema.adsServes.opportunityReservationId, decisionId: schema.adsServes.auctionDecisionId })
          .from(schema.adsServes)
          .where(and(eq(schema.adsServes.campaignId, campaignId), eq(schema.adsServes.inventoryClass, 'paid')))
          .orderBy(desc(schema.adsServes.servedAt)).limit(1),
      ]);
      const [account] = accounts;
      const [escrow] = escrows;
      const [serve] = serves;
      const now = new Date();
      const report = readinessReport('campaign', campaignId, now);
      report.add('ADVERTISER_ACCOUNT', !account ? 'unknown' : account.status === 'ACTIVE' ? 'eligible' : 'blocked',
        account?.status === 'ACTIVE' ? 'Advertiser account is active.' : 'Paid delivery requires an active advertiser account.',
        'Advertiser', 'Auth account');
      report.add('ADVERTISER_EMAIL', !account ? 'unknown' : account.verified ? 'eligible' : 'action_required',
        account?.verified ? 'Email verified.' : 'Check your email verification in CRIMFIG Auth.',
        'Advertiser', 'Auth account', account && !account.verified ? 'verify_email' : undefined);
      const approval = currentApproval(campaign);
      const pending = ['pending_primary_review', 'pending_manager_approval'].includes(campaign.moderationStatus);
      report.add('CAMPAIGN_APPROVAL', approval ? 'eligible' : pending ? 'pending' : 'action_required',
        approval ? 'Current revision is approved.' : campaign.moderationStatus === 'pending_manager_approval'
          ? 'Awaiting manager approval.' : 'Current campaign revision needs approval.',
        pending ? 'Moderation' : 'Advertiser', 'Campaign revision');
      const active = campaign.status === 'active';
      report.add('CAMPAIGN_ACTIVE', active ? 'eligible' : 'blocked',
        active ? 'Campaign is active.' : 'Campaign must be active to deliver.', 'Advertiser', 'Campaign status');
      const inWindow = (!campaign.startsAt || campaign.startsAt <= now) && (!campaign.endsAt || campaign.endsAt > now);
      report.add('CAMPAIGN_WINDOW', inWindow ? 'eligible' : 'blocked',
        inWindow ? 'Campaign is within its start and end dates.' : 'Campaign is outside its start and end dates.',
        'Advertiser', 'Campaign dates');
      const funded = escrow?.status === 'active' && escrow.owner === advertiserId && campaign.remainingBudgetUsdCents > 0;
      report.add('CAMPAIGN_ESCROW', funded ? 'eligible' : 'blocked',
        funded ? 'Active escrow and campaign budget are recorded. Billing checks capacity at delivery.'
          : 'An active funded escrow and remaining budget are required.', 'Advertiser', 'Campaign escrow');

      // PLAN-0089: Explicit Billing Opportunity Reservation Eligibility Check
      const billingAccountEligible = account?.status === 'ACTIVE';
      report.add(
        'BILLING_RESERVATION_ELIGIBILITY',
        billingAccountEligible && funded ? 'eligible' : 'blocked',
        !billingAccountEligible
          ? 'Billing reservation authority requires the advertiser account to be ACTIVE. Current status: ' + (account?.status || 'UNKNOWN') + '.'
          : !funded
            ? 'Billing reservation requires active campaign escrow with unconsumed budget.'
            : 'Advertiser account is ACTIVE and campaign escrow is funded. Billing can reserve delivery opportunities.',
        !billingAccountEligible ? 'Advertiser' : 'Billing Operations',
        'Billing Opportunity Reservation Authority',
        !billingAccountEligible && !account?.verified ? 'verify_email' : undefined
      );

      report.add('ADS_RELEASE', paidAds.ready ? 'eligible' : 'blocked',
        paidAds.ready ? 'Paid ads can run.' : paidAds.reasons.map(reason => reason.message).join(' '),
        'Ads Operations', 'Ads and Billing');
      report.add('REQUEST_ELIGIBILITY', 'unknown',
        'Publisher inventory, targeting, creative compatibility, pacing and traffic are evaluated for each request.',
        'Ads Operations', 'Paid request evaluation');
      const [decision] = serve?.decisionId ? await tx.select({ at: schema.adsAuctionDecisions.createdAt })
        .from(schema.adsAuctionDecisions).where(and(
          eq(schema.adsAuctionDecisions.id, serve.decisionId),
          eq(schema.adsAuctionDecisions.serveId, serve.id),
          eq(schema.adsAuctionDecisions.winnerCampaignId, campaignId),
          eq(schema.adsAuctionDecisions.inventoryClass, 'paid'),
        )).limit(1) : [];
      report.add('AUCTION_SELECTION', decision ? 'observed' : 'unknown',
        decision ? 'A paid auction decision selected this campaign for the latest serve.'
          : 'No linked paid auction selection was found. No-fill and losing requests are outside this sample.',
        'Ads Operations', 'Linked auction decision', undefined, decision?.at);
      report.add('PAID_SERVE', serve ? 'observed' : 'unknown',
        serve ? 'Latest paid serve recorded for this campaign.' : 'No paid serve evidence was found for this campaign.',
        'Ads Operations', 'Paid serve record', undefined, serve?.at);
      if (serve) {
        const [renders, claims, settlements] = await Promise.all([
          tx.select({ at: schema.adsInteractions.createdAt }).from(schema.adsInteractions)
            .where(and(eq(schema.adsInteractions.serveId, serve.id), eq(schema.adsInteractions.type, 'render')))
            .orderBy(desc(schema.adsInteractions.createdAt)).limit(1),
          serve.reservationId ? tx.select({ at: schema.adsOpportunityReservations.claimedAt,
            eventId: schema.adsOpportunityReservations.claimEventId })
            .from(schema.adsOpportunityReservations).where(and(
              eq(schema.adsOpportunityReservations.id, serve.reservationId),
              eq(schema.adsOpportunityReservations.campaignId, campaignId),
              eq(schema.adsOpportunityReservations.serveId, serve.id),
              eq(schema.adsOpportunityReservations.isSimulated, false),
            )).limit(1) : [],
          tx.select({ status: schema.adsSettlementBatches.status, at: schema.adsSettlementBatches.completedAt })
            .from(schema.adsSettlementClaims).innerJoin(schema.adsSettlementBatches,
              eq(schema.adsSettlementClaims.batchId, schema.adsSettlementBatches.id))
            .where(eq(schema.adsSettlementClaims.serveId, serve.id)).limit(1),
        ]);
        const [render] = renders;
        const [claim] = claims;
        report.add('PAID_RENDER', render ? 'observed' : 'unknown',
          render ? 'Render receipt recorded for the latest paid serve.' : 'No render receipt found for the latest paid serve.',
          'Ads Operations', 'Render receipt', undefined, render?.at);
        const [assessment] = claim?.eventId ? await tx.select({
          outcome: schema.adsEventAssessments.outcome, at: schema.adsEventAssessments.createdAt,
        }).from(schema.adsEventAssessments).where(eq(schema.adsEventAssessments.eventId, claim.eventId))
          .orderBy(desc(schema.adsEventAssessments.createdAt), desc(schema.adsEventAssessments.id)).limit(1) : [];
        report.add('BILLABLE_EVENT', assessment?.outcome === 'eligible' ? 'observed'
          : assessment?.outcome === 'invalid' ? 'blocked' : claim?.at ? 'pending' : 'unknown',
          assessment?.outcome === 'eligible' ? 'Billing assessment marked the claimed event eligible.'
            : assessment?.outcome === 'invalid' ? 'Billing assessment marked the event invalid.'
            : claim?.at ? 'Billing claim recorded. Eligible assessment evidence is pending.' : 'No Billing claim found.',
          'Billing Operations', 'Latest Billing event assessment', undefined, assessment?.at ?? claim?.at ?? undefined);
        const [settlement] = settlements;
        report.add('RECONCILIATION', settlement?.status === 'completed' && settlement.at ? 'observed'
          : settlement?.status === 'failed' ? 'unavailable' : settlement ? 'pending' : 'unknown',
          settlement?.status === 'completed' && settlement.at ? 'A completed settlement batch contains this serve.'
            : settlement?.status === 'failed' ? 'Settlement batch failed. Billing Operations owns the investigation.'
            : settlement ? 'Settlement batch is pending.' : 'No settlement claim found for this serve.',
          'Billing Operations', 'Settlement claim and batch', undefined, settlement?.at ?? undefined);
      } else {
        report.add('PAID_RENDER', 'unknown', 'Awaiting paid render evidence.', 'Ads Operations', 'Render receipt');
        report.add('BILLABLE_EVENT', 'unknown', 'Awaiting a validated Billing claim.', 'Billing Operations', 'Billing event');
        report.add('RECONCILIATION', 'unknown', 'Awaiting settlement evidence.', 'Billing Operations', 'Settlement');
      }
      return report.result();
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  /**
   * Why reviewers turned items down since the campaign was last submitted. Starting to edit keeps the reasons; submitting again hides them.
   * A replacement ad on a live campaign has its own scoped submission, so it neither hides nor resets the campaign's reasons.
   * Only the note written for the advertiser leaves this method. Internal notes, staff ids and override reasons never do.
   */
  private async reviewFeedback(campaignId: string) {
    const decisions = await this.db
      .select({
        targetType: adsModerationDecisions.targetType,
        targetId: adsModerationDecisions.targetId,
        decision: adsModerationDecisions.decision,
        reasonCode: adsModerationDecisions.reasonCode,
        advertiserNote: adsModerationDecisions.advertiserNote,
        isEmergencyOverride: adsModerationDecisions.isEmergencyOverride,
        decidedAt: adsModerationDecisions.createdAt,
      })
      .from(adsModerationDecisions)
      .innerJoin(adsCampaignSubmissions, eq(adsCampaignSubmissions.id, adsModerationDecisions.submissionId))
      .where(and(
        eq(adsCampaignSubmissions.campaignId, campaignId),
        sql`${adsCampaignSubmissions.submittedAt} >= coalesce((SELECT max(latest.submitted_at) FROM ads_campaign_submissions latest
          WHERE latest.campaign_id = ${campaignId}::uuid AND latest.snapshot->'scope' IS NULL), '-infinity')`,
      ))
      .orderBy(desc(adsModerationDecisions.createdAt));
    const seen = new Set<string>();
    return decisions.flatMap(({ decision, isEmergencyOverride, ...item }) => {
      const key = `${item.targetType}:${item.targetId}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return decision === 'rejected' ? [{ ...item, reasonCode: isEmergencyOverride ? null : item.reasonCode }] : [];
    });
  }

  async getCampaignDetails(campaignId: string, advertiserId: string) {
    if (!advertiserId) throw new NotFoundException("Campaign not found.");
    const [campaign] = await this.db
      .select()
      .from(adsCampaigns)
      .where(
        and(
          eq(adsCampaigns.id, campaignId),
          eq(adsCampaigns.advertiserId, advertiserId),
        ),
      )
      .limit(1);
    if (!campaign) throw new NotFoundException("Campaign not found.");

    const [stacks, creatives, targets] = await Promise.all([
      this.db
        .select()
        .from(adsCreativeStacks)
        .where(and(eq(adsCreativeStacks.campaignId, campaignId), eq(adsCreativeStacks.archived, false)))
        .orderBy(asc(adsCreativeStacks.position)),
      this.db
        .select()
        .from(adsCreatives)
        .where(and(eq(adsCreatives.campaignId, campaignId), sql`${adsCreatives.status} <> 'archived'`))
        .orderBy(asc(adsCreatives.createdAt)),
      this.db
        .select()
        .from(crimfigGeoTargets)
        .where(
          and(
            eq(crimfigGeoTargets.ownerType, "campaign"),
            eq(crimfigGeoTargets.ownerId, campaignId),
          ),
        ),
    ]);
    const mediaIds = [
      ...new Set(
        creatives.map((c) => c.mediaAssetId).filter((id): id is string => !!id),
      ),
    ];
    const media = mediaIds.length
      ? await this.db
          .select()
          .from(adsMediaAssets)
          .where(
            and(
              eq(adsMediaAssets.ownerId, advertiserId),
              inArray(adsMediaAssets.id, mediaIds),
            ),
          )
      : [];
    const mediaById = new Map(media.map((asset) => [asset.id, asset]));
    const creativeViews = creatives.map((creative) => ({
      ...creative,
      imageSpecs:
        creative.mediaAssetId && mediaById.has(creative.mediaAssetId)
          ? imageSpecsView(mediaById.get(creative.mediaAssetId))
          : null,
    }));
    const stackTargets = stacks.length
      ? await this.db
          .select()
          .from(crimfigGeoTargets)
          .where(
            and(
              eq(crimfigGeoTargets.ownerType, "stack"),
              inArray(
                crimfigGeoTargets.ownerId,
                stacks.map((s) => s.id),
              ),
            ),
          )
      : [];
    const allTargets = [...targets, ...stackTargets];
    const places = await this.locations.getPlacesByIds([
      ...new Set(allTargets.map((t) => t.placeId)),
    ]);
    const placeById = new Map(places.map((p) => [p.id, p]));

    const mapLocations = (ownerTargets: typeof allTargets) =>
      ownerTargets.map((target) => ({
        id: target.placeId,
        scope: target.scope as Exclude<LocationScope, "global">,
        name: placeById.get(target.placeId)?.name || target.placeId,
        resolvedCountries: parseJsonArray(target.resolvedCountries, []),
        resolvedSubdivisions: parseJsonArray(target.resolvedSubdivisions, []),
        resolvedCities: parseJsonArray(target.resolvedCities, []),
      }));

    const campaignDevices = parseJsonArray<string>(campaign.targetDevices, []);
    const campaignHours = parseJsonArray<number>(campaign.targetHours, []);
    const stackViews = stacks.map((stack) => {
      const ownTargets = stackTargets.filter((t) => t.ownerId === stack.id);
      const inherited = stack.geoMode === "inherit";
      return {
        ...stack,
        // Names we gave before "Ad Stacks" became "Ad groups". Names people chose are never changed.
        name: stack.name.replace(/^Ad Stack #(\d+)$/, 'Ad group #$1'),
        creatives: creativeViews.filter((c) => c.adStackId === stack.id),
        settings: {
          geoMode: stack.geoMode,
          locations: mapLocations(ownTargets),
          targetDevices: parseJsonArray<string>(stack.targetDevices, []),
          targetHours: parseJsonArray<number>(stack.targetHours, []),
          schedule: stack.schedule ?? legacySchedule(stack.targetHours, true),
        },
        effectiveSettings: {
          geoMode: inherited ? campaign.geoMode : stack.geoMode,
          locations: inherited
            ? mapLocations(targets)
            : mapLocations(ownTargets),
          targetDevices: stack.targetDevices
            ? parseJsonArray<string>(stack.targetDevices, [])
            : campaignDevices,
          targetHours: stack.targetHours
            ? parseJsonArray<number>(stack.targetHours, [])
            : campaignHours,
          schedule: resolvedSchedule(
            campaign.schedule,
            stack.schedule,
            campaign.targetHours,
            stack.targetHours,
          ),
          frequencyCapPerDay: campaign.frequencyCapPerDay,
          budgetUsdCents: campaign.budgetUsdCents,
          costPerImpressionUsdCents: campaign.costPerImpressionUsdCents,
          costPerClickUsdCents: campaign.costPerClickUsdCents,
          pricingModel: campaign.pricingModel,
        },
      };
    });

    const [submission] = campaign.currentSubmissionId
      ? await this.db
          .select({ requestId: adsCampaignSubmissions.requestId, state: adsCampaignSubmissions.state })
          .from(adsCampaignSubmissions)
          .where(eq(adsCampaignSubmissions.id, campaign.currentSubmissionId))
          .limit(1)
      : campaign.submissionIntentId
        ? await this.db
            .select({ requestId: adsCampaignSubmissions.requestId, state: adsCampaignSubmissions.state })
            .from(adsCampaignSubmissions)
            .where(eq(adsCampaignSubmissions.id, campaign.submissionIntentId))
            .limit(1)
        : [];

    const shown = new Set([campaignId, ...stacks.map((stack) => stack.id), ...creatives.map((creative) => creative.id)]);
    const reviewFeedback = (await this.reviewFeedback(campaignId)).filter((item) => shown.has(item.targetId));

    const [reservation] = await this.db.select({ status: adsCampaignEscrows.status }).from(adsCampaignEscrows)
      .where(eq(adsCampaignEscrows.campaignId, campaignId)).limit(1);

    return {
      ...campaign,
      // Billing's own record of a held wallet budget. Resubmitting does not charge it again.
      budgetReserved: !campaign.isBonusDelivery && reservation?.status === 'active',
      capabilities: campaignCapabilities(campaign),
      submissionRequestId: submission?.requestId ?? null,
      submissionState: submission?.state ?? null,
      reviewFeedback,
      budgetUsd: campaign.budgetUsdCents / 100,
      dailyBudgetUsd: campaign.dailyBudgetUsdCents
        ? campaign.dailyBudgetUsdCents / 100
        : null,
      remainingBudgetUsd: campaign.remainingBudgetUsdCents / 100,
      spentUsd:
        (campaign.budgetUsdCents - campaign.remainingBudgetUsdCents) / 100,
      geoLocations: mapLocations(targets),
      targetDevices: campaignDevices,
      targetHours: campaignHours,
      schedule: campaign.schedule ?? legacySchedule(campaign.targetHours),
      adStacks: stackViews,
      creatives: creativeViews,
    };
  }

  async getPublicCatalog(category?: string) {
    const activeCampaigns = await this.db
      .select({
        id: adsCampaigns.id,
        title: adsCampaigns.title,
        description: adsCampaigns.description,
        category: adsCampaigns.category,
        format: adsCampaigns.format,
        createdAt: adsCampaigns.createdAt,
      })
      .from(adsCampaigns)
      .where(eq(adsCampaigns.status, "active"))
      .orderBy(desc(adsCampaigns.createdAt));
    return activeCampaigns
      .filter((c) => !category || c.category === category)
      .map((c) => ({
        id: c.id,
        title: c.title,
        description: c.description,
        category: c.category,
        format: c.format,
        createdAt: c.createdAt,
        eligibleForPlacement: true,
      }));
  }

  async updateStatus(
    campaignId: string,
    advertiserId: string,
    status:
      | "active"
      | "paused"
      | "under_review"
      | "draft"
      | "rejected"
      | "suspended"
      | "trash",
  ) {
    const [campaign] = await this.db
      .select()
      .from(adsCampaigns)
      .where(
        and(
          eq(adsCampaigns.id, campaignId),
          eq(adsCampaigns.advertiserId, advertiserId),
        ),
      )
      .limit(1);
    if (!campaign) throw new NotFoundException("Campaign not found.");
    if (!["active", "paused", "trash", "draft"].includes(status)) {
      throw new BadRequestException(
        "Use the review workflow for moderation states.",
      );
    }
    if (campaign.status === "suspended")
      throw new BadRequestException(
        "A suspended campaign requires staff review.",
      );
    if (status === "active" && !currentApproval(campaign)) {
      throw new BadRequestException(
        "Campaign must have completed moderation before activation.",
      );
    }
    if (campaign.isBonusDelivery) {
      return this.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('bonus-promo-reserve', 0))`);
        const locked = await this.campaignForUpdate(tx, campaignId, advertiserId);
        let inFlightHoldCents = 0;
        if (status === 'paused') {
          const holdRes = await tx.execute(
            sql`SELECT
                  coalesce((SELECT sum(face_value_microusd) FROM bonus_promo_impressions WHERE campaign_id = ${campaignId}::uuid AND clearance_status <> 'invalidated'), 0)::bigint AS accrued_microusd,
                  coalesce((SELECT count(*) * 500 FROM ads_serves s
                            WHERE s.campaign_id = ${campaignId}::uuid
                              AND s.inventory_class = 'bonus_promo'
                              AND s.served_at >= now() - interval '15 minutes'
                              AND NOT EXISTS (SELECT 1 FROM bonus_promo_impressions b WHERE b.serve_id = s.id)), 0)::bigint AS inflight_microusd`,
          );
          const holdRow = ((holdRes as any).rows ?? holdRes)[0] ?? {};
          const requiredReservedCents = Math.ceil(
            (Number(holdRow.accrued_microusd ?? 0) + Number(holdRow.inflight_microusd ?? 0)) / 10000,
          );
          inFlightHoldCents = Math.max(0, requiredReservedCents - Number(locked.bonusSpentCents ?? 0));
        }
        const unspent = Math.max(
          0,
          Number(locked.bonusReservedCents ?? 0) - Number(locked.bonusSpentCents ?? 0) - inFlightHoldCents,
        );
        if (['paused', 'trash', 'draft'].includes(status) && unspent > 0 && this.milestones) {
          await this.milestones.releaseUnusedBonusForCampaignTx(
            tx,
            advertiserId,
            campaignId,
            unspent,
            `Campaign status changed to ${status}`,
          );
          await tx
            .update(adsCampaigns)
            .set({
              bonusReservedCents: Number(locked.bonusReservedCents ?? 0) - unspent,
              status: status as any,
              updatedAt: new Date(),
            })
            .where(eq(adsCampaigns.id, campaignId));
        } else if (status === 'active') {
          const needed = Math.max(0, Number(locked.remainingBudgetUsdCents ?? 0) - Math.max(0, Number(locked.bonusReservedCents ?? 0) - Number(locked.bonusSpentCents ?? 0)));
          if (needed > 0 && this.milestones) {
            await this.milestones.reserveBonusForCampaignTx(
              tx,
              advertiserId,
              campaignId,
              needed,
              crypto.randomUUID(),
            );
          }
          await tx
            .update(adsCampaigns)
            .set({
              bonusReservedCents: Number(locked.bonusReservedCents ?? 0) + needed,
              status: 'active',
              updatedAt: new Date(),
            })
            .where(eq(adsCampaigns.id, campaignId));
        } else {
          await tx
            .update(adsCampaigns)
            .set({ status: status as any, updatedAt: new Date() })
            .where(eq(adsCampaigns.id, campaignId));
        }
        const [updated] = await tx
          .select()
          .from(adsCampaigns)
          .where(eq(adsCampaigns.id, campaignId))
          .limit(1);
        return updated;
      });
    }
    return this.escrowService.changeCampaignStatus(
      campaignId,
      advertiserId,
      status as "active" | "paused" | "trash" | "draft",
    );
  }
}

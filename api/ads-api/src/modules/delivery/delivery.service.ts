import { defaultHouseDestination, parseHouseDestination, resolveSafeHouseDestinationUrl, isHouseCampaignTokenPayload } from './house-click-policy';
import { resolveSlotCreativeTypes } from '../../../../billing-api/src/modules/ecosystem/creative-slot-policy';
import { cpcVisitorContinuity } from './cpc-visitor-continuity';
import { matchesDeviceTarget } from './device-targeting';
import { responsiveImageBounds } from './image-sizing';
import { pageIsDark, textAdCard, textAdSize } from './text-ad-card';
import { APPROVED_IMAGE_AD_PRESETS, selectGeneralSlotImage } from '../uploads/image-ad-presets';
import { intersectCreativeSlotSizes } from '../uploads/creative-size-policy';
import { adsPublicOrigin } from '@crimfig/shared';
import { houseProgramRequested } from '../cfig/cfig-allocation';
import { assertEventReplay, assertInstanceBinding } from './interaction-binding';
import { DeliveryDeadlineError, DELIVERY_RUNTIME, requireDeliveryTime, withinDeliveryBudget } from './delivery-budgets';
import { EvidenceService } from './evidence.service';
import { OpportunityClient, OpportunityConflictError, OpportunityHttpError } from '../billing/opportunity-client';
import { adDigest, adSiteName, adTypeOpen, AUCTION_RULES, openAdTypes, paidAdsSwitchedOn, stableAdValue, type AdCreativeType } from '@crimfig/shared';
import { currentApproval } from '../campaigns/campaign-workflow';
import { paidDeliveryReadiness } from './paid-delivery-policy';
import { evaluateDirectSlotReadiness } from '../adstation/adstation-gating';
import { AdstationService } from '../adstation/adstation.service';
import { canShowDirectAds, resolveNetworkDeliveryMode, shouldTryNetwork } from '../adstation/network-delivery-mode';
import { dealRunsInSlot } from '../adstation/deal-slots';
import { networkAdAllowed, showsPoliticalAds, sponsorAdAllowed } from '../political-ads/political-rules';
import { selectImageRendition } from '../uploads/prepared-image';
import { resolvedSchedule, scheduleMatches } from '../campaigns/daily-schedule';
import {
  Injectable,
  Inject,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Logger,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import {
  adsPlacements,
  adsCampaigns,
  adsCreatives,
  adsInteractions,
  adsPromoterWebsites,
  adsPromoters,
  adstationSlots,
  adstationDirectCampaigns,
  adsEmbedRunAudits,
  adsServes,
  adsServeRatings,
  adsMediaAssets,
  adsCreativeStacks,
  adsAuctionDecisions,
  adsOpportunityReservations,
  crimfigGeoTargets,
  adsHouseCreatives,
} from '@crimfig/database/schema';
import { eq, sql, and, or, inArray, desc, isNull, lte, gt } from 'drizzle-orm';
import { ImpressionTokenService,
  ImpressionTokenPayload,
} from './impression-token.service';
import { AuctionEngineService, DeliveryEvaluation, ExcludedCandidateAudit } from './auction-engine.service';
import { VerificationService } from '../verification/verification.service';
import { FraudRulesService } from '../verification/fraud-rules.service';
import { recentVisitorViews, visitorLimitReason } from '../verification/visitor-limits';
import { buildThreeReferrerSignals } from './traffic-quality-policy';
import { DEFAULT_AUCTION_POLICY_VERSION } from './pricing-contract';
import { deterministicBonusLedgerUuid } from '../advertiser-milestones/advertiser-milestones.service';

export const HOUSE_CAMPAIGN_UUID = '00000000-0000-4000-8000-00000000cf01';
export const HOUSE_CREATIVE_UUID = '00000000-0000-4000-8000-00000000cf02';
export const HOUSE_PLACEMENT_UUID = '00000000-0000-4000-8000-00000000cf03';

export interface HouseCreativeResolved {
  campaignId: string;
  creativeId: string;
  adType: 'image' | 'text' | 'video';
  format: string;
  headline: string;
  bodyText: string;
  ctaText: string;
  imageUrl: string | null;
  videoUrl: string | null;
  posterUrl: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  destinationUrl: string;
}

export const CRIMFIG_HOUSE_CREATIVE: HouseCreativeResolved = {
  campaignId: HOUSE_CAMPAIGN_UUID,
  creativeId: HOUSE_CREATIVE_UUID,
  adType: 'image',
  format: 'banner',
  headline: 'Advertise with CRIMFIG',
  bodyText: 'Reach real people. Grow your business.',
  ctaText: 'Start Advertising',
  imageUrl: 'https://media.crimfig.com/house-ads/crimfig-advertise-hero-1024x682.jpg',
  videoUrl: null,
  posterUrl: null,
  width: 1024,
  height: 682,
  durationSeconds: null,
  destinationUrl: defaultHouseDestination(),
};

const SLOT_HANDLE_BY_ID: Record<string, string> = {
  cf_slot_0001: 'banner_top',
  cf_slot_0002: 'banner_bottom',
  cf_slot_0003: 'in_content_mid',
  cf_slot_0004: 'in_content_end',
  cf_slot_0005: 'sidebar_sticky',
  cf_slot_0006: 'listing_interstitial',
  cf_slot_0007: 'popup_exit_intent',
  cf_slot_0008: 'app_interstitial',
  cf_slot_0009: 'app_rewarded',
  cf_slot_0010: 'reels_preroll',
};

const VIDEO_PLACEMENTS = new Set([
  'in_content_mid',
  'in_content_end',
  'listing_interstitial',
]);

export function extractHostnameFromHeader(
  rawUrlOrDomain?: string,
): string | null {
  if (!rawUrlOrDomain) return null;
  const trimmed = rawUrlOrDomain.trim();
  if (!trimmed) return null;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      return new URL(trimmed).hostname.toLowerCase().replace(/^www\./, '');
    }
    return trimmed
      .toLowerCase()
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '')
      .replace(/^www\./, '');
  } catch {
    return null;
  }
}

export function domainMatchesRegisteredSite(
  registeredDomain: string,
  candidateHost: string | null,
): boolean {
  if (!candidateHost) return false;
  const reg = registeredDomain.toLowerCase().replace(/^www\./, '');
  const host = candidateHost.toLowerCase().replace(/^www\./, '');
  return host === reg || host.endsWith(`.${reg}`);
}

type RedirectEvidence = {
  binding: ImpressionTokenPayload;
  receivedAt: string;
  validation: ReturnType<FraudRulesService['validateClick']>;
  network: ReturnType<FraudRulesService['computeKeyedIpHash']>;
};

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
    private readonly tokenService: ImpressionTokenService,
    private readonly auctionEngine: AuctionEngineService,
    private readonly fraudRules: FraudRulesService,
    @Optional() private readonly opportunities?: OpportunityClient,
    @Optional() private readonly evidence?: EvidenceService,
    @Optional() private readonly adstation?: AdstationService,
    @Optional() private readonly verification?: VerificationService,
  ) { }

  private publicBaseUrl(): string {
    return adsPublicOrigin();
  }

  /** Media is served by the Ads API itself; reject unrelated or relative external paths. */
  private absoluteMediaUrl(value: string | null | undefined): string | null {
    if (!value) return null;
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('/api/v1/uploads/media/'))
      return `${this.publicBaseUrl()}${value}`;
    return null;
  }

  private directDestination(value: string): string | null {
    try {
      const url = new URL(value);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* Invalid stored destination. */ }
    return null;
  }

  private async serveDirectAd(
    slot: typeof adstationSlots.$inferSelect,
    promoter: typeof adsPromoters.$inferSelect,
    containerWidth: number | undefined,
    clientIp: string | undefined,
    showPolitical: boolean,
  ) {
    if (!resolveSlotCreativeTypes(slot.allowedAdTypes).types.includes('image')) return null;
    const now = new Date();
    const behindPace = sql<boolean>`coalesce(${adstationDirectCampaigns.targetImpressions} > 0
      AND ${adstationDirectCampaigns.deliveredImpressions} < ${adstationDirectCampaigns.targetImpressions} *
        extract(epoch FROM ${now.toISOString()}::timestamptz - ${adstationDirectCampaigns.startsAt}) /
        nullif(extract(epoch FROM ${adstationDirectCampaigns.endsAt} - ${adstationDirectCampaigns.startsAt}), 0), false)`;
    const deals = await this.db.select({ campaign: adstationDirectCampaigns, asset: adsMediaAssets, behindPace })
      .from(adstationDirectCampaigns)
      .innerJoin(adsMediaAssets, eq(adsMediaAssets.id, adstationDirectCampaigns.mediaAssetId))
      .where(and(
        eq(adstationDirectCampaigns.websiteId, slot.websiteId),
        eq(adstationDirectCampaigns.promoterId, promoter.id),
        dealRunsInSlot(slot.id),
        eq(adstationDirectCampaigns.status, 'active'),
        sponsorAdAllowed(showPolitical),
        lte(adstationDirectCampaigns.startsAt, now),
        or(isNull(adstationDirectCampaigns.endsAt), gt(adstationDirectCampaigns.endsAt, now)),
        sql`(${adstationDirectCampaigns.targetImpressions} = 0 OR ${adstationDirectCampaigns.deliveredImpressions} < ${adstationDirectCampaigns.targetImpressions})`,
        eq(adsMediaAssets.ownerId, promoter.userId),
        eq(adsMediaAssets.status, 'ready'),
        inArray(adsMediaAssets.mimeType, ['image/jpeg', 'image/png', 'image/webp']),
      ))
      // The first ad that fits is shown: ads behind schedule go first, and the rest have an equal chance.
      .orderBy(desc(behindPace), sql`random()`)
      .limit(500);

    const sizing = { ...slot, width: containerWidth === undefined ? slot.width : Math.min(slot.width ?? containerWidth, containerWidth) };
    for (const { campaign, asset, behindPace } of deals) {
      if (!this.directDestination(campaign.destinationUrl)) continue;
      const rendition = selectGeneralSlotImage(
        (asset.preparation as { renditions?: Parameters<typeof selectGeneralSlotImage>[0] } | null)?.renditions ??
          [{ url: asset.cdnUrl ?? '', width: asset.width ?? 0, height: asset.height ?? 0, bytes: asset.bytes ?? 0 }],
        sizing,
      );
      const imageUrl = this.absoluteMediaUrl(rendition?.url);
      if (!rendition || !imageUrl) continue;
      const impToken = this.tokenService.generateDirectToken({
        servedId: crypto.randomUUID(), placementId: slot.id, campaignId: campaign.id,
        creativeId: asset.id, promoterId: promoter.id, ipHash: this.tokenService.hashIp(clientIp),
      });
      return { behindPace, ad: {
        adType: 'image' as const, format: rendition.presetId, imageUrl,
        width: rendition.width, height: rendition.height, headline: campaign.headline || campaign.campaignTitle,
        isHouseAd: false, ratingEligible: false, impToken,
        clickUrl: `${this.publicBaseUrl()}/api/v1/delivery/go/${impToken}`,
      } };
    }
    return null;
  }

  /** Counts a sponsor ad event when it passes the checks. Returns where a click should go, or null when it must not open. */
  private async recordDirectInteraction(token: string, eventType: 'impression' | 'viewable_impression' | 'click', clientIp?: string, userAgent?: string) {
    if (!this.adstation) return null;
    const payload = this.tokenService.verifyDirectToken(token, clientIp, eventType === 'click');
    if (!payload) return null;
    const [row] = await this.db.select({
      deal: adstationDirectCampaigns, slot: adstationSlots, website: adsPromoterWebsites,
      runsHere: sql<boolean>`${dealRunsInSlot(payload.placementId)}`,
    }).from(adstationDirectCampaigns)
      .innerJoin(adstationSlots, and(
        eq(adstationSlots.id, payload.placementId),
        eq(adstationSlots.websiteId, adstationDirectCampaigns.websiteId),
        eq(adstationSlots.promoterId, payload.promoterId),
      ))
      .innerJoin(adsPromoterWebsites, eq(adsPromoterWebsites.id, adstationDirectCampaigns.websiteId))
      .where(and(
        eq(adstationDirectCampaigns.id, payload.campaignId),
        eq(adstationDirectCampaigns.promoterId, payload.promoterId),
      )).limit(1);
    if (!row) return null;
    const { deal, slot, website } = row;
    const destination = this.directDestination(deal.destinationUrl);
    // Staff removal archives a deal. Removed deals and blocked slots or websites never open.
    if (!destination || !['active', 'paused', 'completed'].includes(deal.status) || website.isSuspended ||
        slot.lifecycleStatus === 'suspended' || slot.manualReviewStatus === 'rejected') return null;

    const running = deal.status === 'active' && (!deal.endsAt || deal.endsAt > new Date()) &&
      deal.mediaAssetId === payload.creativeId && row.runsHere && canShowDirectAds(slot.slotType) &&
      slot.isActive && slot.lifecycleStatus === 'active' && !slot.retiredAt &&
      evaluateDirectSlotReadiness(slot, website).liveEligible;
    // The saved event key already stops repeats, so the serve ID is left out of these checks.
    const valid = eventType === 'click'
      ? this.fraudRules.validateClick({ placementId: slot.id, clientIp, userAgent, tokenTimestampMs: payload.timestamp }).isValid
      : !this.fraudRules.isKnownBot(userAgent);
    // An ad that has just stopped still opens for someone who already had the page open, without being counted.
    if (!running || !valid) return destination;
    await this.adstation.recordDirectEvent({
      promoterId: payload.promoterId, directCampaignId: deal.id, websiteId: deal.websiteId,
      slotId: payload.placementId, eventType, idempotencyKey: `direct:${payload.servedId}:${eventType}`,
      ...(eventType === 'viewable_impression' ? { isViewable: true, viewDurationMs: 1000 } : {}),
      ...(clientIp ? { ipHash: this.fraudRules.computeKeyedIpHash(clientIp).keyedIpHash, limitVisitor: true } : {}),
    });
    return destination;
  }

  private requestedPlacementHandle(
    token: string,
    isSlotCatalog: boolean,
  ): string {
    if (isSlotCatalog) return SLOT_HANDLE_BY_ID[token] || 'unknown';
    return 'in_content_mid';
  }

  private allowedAdTypes(handle: string): AdCreativeType[] {
    return openAdTypes().filter(type => type !== 'video' || VIDEO_PLACEMENTS.has(handle));
  }

  private billingTypes: { at: number; types: string[] } | undefined;

  /**
   * Types open in both Ads and Billing, so the auction never picks an ad Billing will refuse. No answer means pictures
   * only. Billing is asked at most once a minute, and only where Ads itself has text or video open.
   */
  private async paidAdTypes(): Promise<AdCreativeType[]> {
    const own = openAdTypes();
    if (own.length === 1) return own;
    if (!this.billingTypes || Date.now() - this.billingTypes.at > 60_000) {
      const at = Date.now();
      const answer = await this.opportunities?.status().catch(() => null);
      this.billingTypes = { at, types: answer?.adTypes ?? [] };
    }
    const billing = this.billingTypes.types;
    return own.filter(type => type === 'image' || billing.includes(type));
  }

  /** A valid signature is necessary but never sufficient: bind every identity to its stored serve. */
  private async boundServe(payload: ImpressionTokenPayload, isHouseAd: boolean = false): Promise<boolean> {
    const [serve] = await this.db
      .select()
      .from(adsServes)
      .where(eq(adsServes.id, payload.servedId))
      .limit(1);
    if (!serve) return false;

    const placementMatches =
      serve.placementId === payload.placementId ||
      (!serve.placementId && payload.placementId === HOUSE_PLACEMENT_UUID);

    return (
      placementMatches &&
      ((serve.inventoryClass === 'house' || serve.inventoryClass === 'shadow')
        ? !serve.campaignId &&
        !serve.creativeId &&
        payload.campaignId === HOUSE_CAMPAIGN_UUID &&
        (!serve.houseCreativeId || serve.houseCreativeId === payload.creativeId) &&
        serve.billingPriceNanos === 0n
        : serve.campaignId === payload.campaignId &&
        serve.creativeId === payload.creativeId) &&
      (serve.promoterId === payload.promoterId || !serve.promoterId) &&
      (isHouseAd || serve.ipHash === payload.ipHash) &&
      serve.servedAt.getTime() <= payload.timestamp &&
      payload.timestamp - serve.servedAt.getTime() <= 60_000
    );
  }

  /**
   * Return client-side embed.js / pub-loader.js script code.
   * Fixes G06 (`apiBase` ReferenceError across `resolvedMedia` and `trackViewability`,
   * top-level `document.currentScript` capture, single-initialization guard,
   * `data-ad-slot` + `data-cf-placement` compatibility, render receipt beacon,
   * and visibility/focus viewability gating).
   */
  getEmbedScript(): string {
    const defaultBase = this.publicBaseUrl();
    return `(function() {
  var currentScript = typeof document !== 'undefined' ? document.currentScript : null;
  var apiBase = ${JSON.stringify(defaultBase)};
  if (currentScript && currentScript.src) {
    apiBase = currentScript.src.replace(/\\/api\\/v1\\/delivery\\/(embed|pub-loader)\\.js.*/, '') || apiBase;
  }

  function resolvedMedia(value, baseOverride) {
    var base = baseOverride || apiBase;
    if (!value) return '';
    if (/^https?:\\/\\//i.test(value)) return value;
    if (value.charAt(0) === '/' && value.indexOf('/api/v1/uploads/media/') === 0) return base + value;
    return '';
  }

  if (typeof window !== 'undefined' && window.__cfLoaderV2) { window.__cfLoaderV2.scan(); return; }
  var instances = new Map(), lazySlots=new Map(), widthWaiters=new Map();
  function eventIdentity() { return window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : undefined; }
  // PLAN-0066 F4: runtime and pageview identities exist only for the first (owning) runtime; duplicate includes return earlier.
  var SDK_VERSION = 'cf-sdk/2';
  var sdkInitializationId = eventIdentity(), pageViewId = eventIdentity();
  // Only the site the visitor came from, never the full address.
  var pageReferrerOrigin = '';
  try { pageReferrerOrigin = document.referrer ? new URL(document.referrer).origin.slice(0, 255) : ''; } catch (e) {}
  function instanceIdentity(element) { if (!element.__cfInstanceId) element.__cfInstanceId = eventIdentity(); return element.__cfInstanceId; }
  function claimsFor(element, token, opportunityId) {
    var detected = 0, index = 0;
    try {
      var all = document.querySelectorAll('ins.crimfig-pub-slot');
      for (var i = 0; i < all.length; i++) {
        var t = all[i].getAttribute('data-ad-slot') || all[i].getAttribute('data-cf-placement');
        if (t === token) { if (all[i] === element) index = detected; detected++; }
      }
    } catch (e) {}
    return { pageViewId: pageViewId, slotInstanceId: instanceIdentity(element), opportunityId: opportunityId, sdkInitializationId: sdkInitializationId, instanceIndex: index, instancesDetected: detected };
  }
  function withClaims(ad, body) {
    if (pageReferrerOrigin) body.pageReferrerOrigin = pageReferrerOrigin;
    var c = ad && ad.__cf;
    if (c) { for (var k in c) { if (c[k] !== undefined && c[k] !== null) body[k] = c[k]; } }
    return body;
  }
  function sendBeaconPost(url, data) {
    var body = JSON.stringify(data);
    if (typeof fetch === 'function') {
      fetch(url, {
        method: 'POST',
        credentials: 'omit',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: body
      }).catch(function() {
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && typeof Blob !== 'undefined') {
          try { navigator.sendBeacon(url, new Blob([body], { type: 'application/json' })); } catch (e) {}
        }
      });
    } else if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && typeof Blob !== 'undefined') {
      try { navigator.sendBeacon(url, new Blob([body], { type: 'application/json' })); } catch (e) {}
    }
  }

  function sendRenderBeacon(ad, baseOverride) {
    if (!ad || !ad.impToken) return;
    sendBeaconPost((baseOverride || apiBase) + '/api/v1/delivery/interaction', withClaims(ad, {
      eventId: eventIdentity(),
      occurredAt: new Date().toISOString(),
      impToken: ad.impToken,
      type: 'render',
      source: 'embed'
    }));
  }

  function sendImpressionBeacon(ad, baseOverride) {
    if (!ad || !ad.impToken) return;
    sendBeaconPost((baseOverride || apiBase) + '/api/v1/delivery/interaction', withClaims(ad, {
      eventId: eventIdentity(),
      occurredAt: new Date().toISOString(),
      impToken: ad.impToken,
      type: 'impression',
      source: 'embed'
    }));
  }

  function trackViewability(container, ad, minSeconds, baseOverride) {
    if (!container || !ad || !ad.impToken || !('IntersectionObserver' in window)) return;
    var sent=false, timer=null, ratio=0, startedAt=0, playedFrom=0;
    // A video counts only while it is really playing. Time on the screen alone is not a view.
    var video=ad.adType==='video'?(container.tagName==='VIDEO'?container:container.querySelector('video')):null;
    if(ad.adType==='video'&&!video)return;
    function clear(){if(timer)clearTimeout(timer);timer=null;startedAt=0;}
    function visible(){
      if(video&&(video.error||video.paused||video.ended||video.readyState<3))return false;
      if(!container.isConnected || document.visibilityState!=='visible' || ratio<0.5)return false;
      var rect=container.getBoundingClientRect();
      var x=Math.max(0,Math.min(window.innerWidth-1,rect.left+rect.width/2));
      var y=Math.max(0,Math.min(window.innerHeight-1,rect.top+rect.height/2));
      var top=document.elementFromPoint?document.elementFromPoint(x,y):null;
      return !top || top===container || container.contains(top);
    }
    function update(){
      if(sent)return;
      if(!visible()){clear();return;}
      if(timer)return;
      startedAt=Date.now();playedFrom=video?video.currentTime:0;
      timer=setTimeout(function finish(){
        timer=null;if(!visible()||(video&&video.currentTime<playedFrom)){clear();return;}
        if(video&&video.currentTime-playedFrom<minSeconds){timer=setTimeout(finish,100);return;}
        sent=true;
        var elapsed = (Date.now() - startedAt) / 1000;
        sendBeaconPost((baseOverride||apiBase)+'/api/v1/delivery/viewability',withClaims(ad,{
          eventId:eventIdentity(),
          occurredAt:new Date().toISOString(),
          impToken:ad.impToken,
          visibleRatio:Math.min(1, Math.max(0.5, ratio)),
          durationSeconds:Math.max(minSeconds, elapsed),
          format:ad.format||undefined
        }));
        cleanup();
      },minSeconds*1000);
    }
    var observer=new window.IntersectionObserver(function(entries){entries.forEach(function(entry){ratio=entry.intersectionRatio;update();});},{threshold:[0,0.5,1]});
    var poll=setInterval(update,200);
    function cleanup(){clear();clearInterval(poll);observer.disconnect();document.removeEventListener('visibilitychange',changed);window.removeEventListener('blur',changed);window.removeEventListener('focus',update);}
    function changed(){clear();update();}
    observer.observe(container);document.addEventListener('visibilitychange',changed);window.addEventListener('blur',changed);window.addEventListener('focus',update);
    container.__cfCleanup=cleanup;
  }
  function slotContentWidth(parent) {
    if(!parent || !parent.getClientRects().length)return 0;
    var style=window.getComputedStyle(parent);
    return Math.max(0,Math.min(3840,Math.floor(parent.clientWidth-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0))));
  }
  function stopWaitingForWidth(element){
    var cleanup=widthWaiters.get(element);
    if(cleanup){cleanup();widthWaiters.delete(element);}
  }
  function dispose(element){
    stopWaitingForWidth(element);
    var lazy=lazySlots.get(element);if(lazy){lazy.disconnect();lazySlots.delete(element);}
    var state=instances.get(element);if(state){state.closed=true;state.controller.abort();clearTimeout(state.timer);if(state.assetCancel)state.assetCancel();if(state.stopFit)state.stopFit();instances.delete(element);}
    element.querySelectorAll('*').forEach(function(child){if(child.__cfCleanup)child.__cfCleanup();if(child.tagName==='VIDEO')child.pause();});
  }
  function requestSlot(element,token,base,consent){
    if(instances.has(element)||lazySlots.has(element)||widthWaiters.has(element))return;
    var parent=element.getAttribute('data-ad-format')==='general'?element.parentElement:null;
    var measuredWidth=parent?slotContentWidth(parent):null;
    if(parent&&!measuredWidth){
      var observer=null, waitTimer=0;
      function checkWidth(){
        waitTimer=0;
        if(!element.isConnected){stopWaitingForWidth(element);return;}
        if(!slotContentWidth(element.parentElement))return;
        stopWaitingForWidth(element);requestSlot(element,token,base,consent);
      }
      function retry(){
        if(slotContentWidth(element.parentElement)){if(waitTimer){clearTimeout(waitTimer);waitTimer=0;}checkWidth();return;}
        if(!waitTimer)waitTimer=setTimeout(checkWidth,16);
      }
      if('ResizeObserver' in window){observer=new window.ResizeObserver(retry);observer.observe(parent);}
      window.addEventListener('resize',retry);
      widthWaiters.set(element,function(){if(waitTimer)clearTimeout(waitTimer);if(observer)observer.disconnect();window.removeEventListener('resize',retry);});
      return;
    }
    if('IntersectionObserver' in window && element.getBoundingClientRect().top>window.innerHeight+200){
      var lazy=new IntersectionObserver(function(entries){if(entries.some(function(e){return e.isIntersecting;})){lazy.disconnect();lazySlots.delete(element);requestSlot(element,token,base,consent);}},{rootMargin:'200px'});
      lazySlots.set(element,lazy);lazy.observe(element);return;
    }
    var state={generation:eventIdentity(),closed:false,controller:new AbortController(),timer:null};instances.set(element,state);
    if(!element.__cfSizing)element.__cfSizing={height:element.style.height||'',padding:element.style.padding||'',margin:element.style.margin||''};
    element.style.height=element.__cfSizing.height;element.style.padding=element.__cfSizing.padding;element.style.margin=element.__cfSizing.margin;
    var reservedHeight=Number(element.getAttribute('data-cf-height'));
    element.style.minHeight=(reservedHeight>0&&reservedHeight<=1200?reservedHeight:parent?0:90)+'px';element.style.display='block';
    element.setAttribute('data-cf-state','loading');
    function collapseSlot() {
      if(state.assetCancel)state.assetCancel();
      element.querySelectorAll('*').forEach(function(child){if(child.__cfCleanup)child.__cfCleanup();});
      element.innerHTML='';
      element.style.minHeight='0px';
      element.style.height='0px';
      element.style.padding='0px';
      element.style.margin='0px';
      element.style.display='none';
      element.setAttribute('data-cf-state','unavailable');
    }
    state.timer=setTimeout(function(){state.closed=true;state.controller.abort();collapseSlot();},15000);
    var headers={Accept:'application/json'};
    // A native CMP needs verified vendor and purpose rules before it can enable optional continuity.
    var hasNativeCmp=typeof window.__tcfapi==='function'||typeof window.__gpp==='function';
    if(!hasNativeCmp&&consent!=='denied'&&typeof window.crimfigCpcConsent==='function'&&typeof navigator==='object'&&navigator.globalPrivacyControl!==true){
      try{
        var permission=window.crimfigCpcConsent();
        if(permission&&permission.state==='granted'&&typeof permission.proof==='string'&&permission.proof.length===111
          &&new URL(base,window.location.href).origin===new URL(apiBase,window.location.href).origin){
          consent='granted';
          headers['X-CF-CPC-Consent']=permission.proof;
        }
      }catch(error){/* Optional continuity is unavailable. */}
    }
    var query='?domain='+encodeURIComponent(window.location.hostname)+'&consent='+(consent==='granted'||consent==='denied'?consent:'unknown');
    if(measuredWidth)query+='&containerWidth='+measuredWidth;
    fetch(base+'/api/v1/delivery/ad/'+encodeURIComponent(token)+query,{credentials:'omit',signal:state.controller.signal,headers:headers,
      redirect:headers['X-CF-CPC-Consent']?'error':'follow',cache:headers['X-CF-CPC-Consent']?'no-store':'default'})
      .then(function(res){if(!res.ok)throw new Error('Ad unavailable');return res.json();})
      .then(function(data){if(state.closed||instances.get(element)!==state||!element.isConnected)return;
        if(!data||!data.data){state.closed=true;clearTimeout(state.timer);collapseSlot();return;}
        var ad=data.data;
        if(parent&&ad.adType==='image'&&(!Number.isSafeInteger(ad.width)||ad.width>slotContentWidth(parent)))throw new Error('Creative no longer fits');
        ad.__cf=claimsFor(element,token,state.generation);
        if(!ad.impToken||!['text','image','video'].includes(ad.adType)||ad.adType==='image'&&!resolvedMedia(ad.imageUrl,base)||ad.adType==='video'&&!resolvedMedia(ad.videoUrl,base))throw new Error('Invalid creative');
        return renderAdCard(element,ad,'publisher_network',base,state).then(function(){
          if(state.closed||instances.get(element)!==state||!element.isConnected)return;
          if(parent&&ad.adType==='image'&&ad.width>slotContentWidth(parent)){clearTimeout(state.timer);state.closed=true;collapseSlot();return;}
          clearTimeout(state.timer);state.closed=true;
          element.style.minHeight='0px';element.style.height='';element.setAttribute('data-cf-state','rendered');
          if(parent&&ad.adType==='image'){
            var lastFitWidth=-1, lastDisplay=element.style.display;
            function fit(){
              if(!element.isConnected)return;
              var currentWidth=slotContentWidth(parent);
              if(currentWidth===lastFitWidth)return;
              lastFitWidth=currentWidth;
              var nextDisplay=ad.width<=currentWidth?'block':'none';
              if(nextDisplay!==lastDisplay){lastDisplay=nextDisplay;element.style.display=nextDisplay;}
            }
            var fitObserver=null;
            if('ResizeObserver' in window){fitObserver=new window.ResizeObserver(fit);fitObserver.observe(parent);}
            window.addEventListener('resize',fit);
            state.stopFit=function(){if(fitObserver)fitObserver.disconnect();window.removeEventListener('resize',fit);};
          }
          sendRenderBeacon(ad,base);
          sendImpressionBeacon(ad,base);
          trackViewability(element.firstElementChild||element,ad,ad.adType==='video'?2:1,base);
        });})
      .catch(function(){clearTimeout(state.timer);if(instances.get(element)===state){state.closed=true;collapseSlot();}});
  }
  function initSlots(){
    if(typeof document==='undefined'||typeof window==='undefined')return;
    instances.forEach(function(state,element){if(!element.isConnected)dispose(element);});
    widthWaiters.forEach(function(cleanup,element){if(!element.isConnected)stopWaitingForWidth(element);});
    lazySlots.forEach(function(observer,element){if(!element.isConnected)dispose(element);});
    document.querySelectorAll('ins.crimfig-pub-slot').forEach(function(slot){
      var token=slot.getAttribute('data-ad-slot')||slot.getAttribute('data-cf-placement');
      if(token)requestSlot(slot,token,slot.getAttribute('data-cf-api-base')||apiBase,slot.getAttribute('data-cf-consent'));
    });
    document.querySelectorAll('script[data-placement]').forEach(function(script){
      var token=script.getAttribute('data-placement');var container=document.getElementById('cf-ad-'+token);
      if(token&&container)requestSlot(container,token,apiBase,script.getAttribute('data-cf-consent'));
    });
  }

  var imageBounds = ${responsiveImageBounds.toString()};
  var textCard = ${textAdCard.toString()};
  var darkPage = ${pageIsDark.toString()};
  var imageFormats = ${JSON.stringify(Object.fromEntries([...APPROVED_IMAGE_AD_PRESETS.map(p => [p.id, { width: p.width, height: p.height }]), ['banner', { width: 728, height: 250 }], ['card', { width: 336, height: 280 }], ['sidebar_sticky', { width: 300, height: 600 }]]))};
  function renderAdCard(container, ad, mode, slotApiBase, state) {
    var activeBase = slotApiBase || apiBase;
    var slotFormat=container.getAttribute('data-ad-format');
    var imageFormat=(slotFormat==='general'?ad.format:slotFormat)||ad.format||'banner';
    if(slotFormat==='general'&&ad.adType==='image'){
      var matchingFormat=Object.keys(imageFormats).find(function(format){return imageFormats[format].width===ad.width&&imageFormats[format].height===ad.height;});
      if(matchingFormat)imageFormat=matchingFormat;
    }
    var limits=Object.prototype.hasOwnProperty.call(imageFormats,imageFormat)?imageFormats[imageFormat]:imageFormats.banner;
    var bounds=imageBounds(ad.width,ad.height,limits.width,limits.height);
    var assets=[];
    function readyAsset(asset,event){
      assets.push(new Promise(function(resolve,reject){
        function cleanup(){asset.removeEventListener(event,loaded);asset.removeEventListener('error',failed);}
        function loaded(){cleanup();resolve();}
        function failed(){cleanup();reject(new Error('Creative unavailable'));}
        asset.addEventListener(event,loaded,{once:true});asset.addEventListener('error',failed,{once:true});
        state.assetCancel=function(){cleanup();reject(new Error('Creative disposed'));};
      }));
    }
    var textAd = ad.adType === 'text' ? textCard(document, ad, darkPage(container, window)) : null;
    var card = textAd ? textAd.card : document.createElement('div');
    if (textAd) {
      // Drawn above, with its own label, border and link.
      // The ad tag is an <ins>, which browsers underline.
      container.style.textDecoration = 'none';
    } else if (ad.adType === 'image') {
      // Frameless, clean image serving without dark backgrounds, borders, or redundant text overlays
      var cardMaxWidth = (bounds.width || limits.width) + 'px';
      card.style.cssText = "background:transparent;border:0;padding:0;margin:0 auto;box-shadow:none;position:relative;overflow:hidden;box-sizing:border-box;display:block;max-width:" + cardMaxWidth + ";text-align:center;";
    } else {
      card.style.cssText = "border:1px solid rgba(255,255,255,0.08);background:#171B2A;color:#FFFFFF;border-radius:12px;padding:16px;font-family:'Poppins',Arial,Helvetica,sans-serif;max-width:100%;box-shadow:0 10px 25px rgba(0,0,0,0.3);position:relative;overflow:hidden;box-sizing:border-box;margin:12px 0;";
      var badge = document.createElement('div');
      badge.style.cssText = 'font-size:10px;text-transform:uppercase;color:#94a3b8;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;letter-spacing:0.05em;';
      var badgeLeft = document.createElement('span');
      badgeLeft.textContent = ad.isHouseAd ? 'CRIMFIG House Ad' : (mode === 'owned_site_direct' ? 'Direct Partner' : 'Promoted');
      var badgeRight = document.createElement('span');
      badgeRight.textContent = 'CRIMFIG Ads';
      badgeRight.style.cssText = 'font-weight:700;color:#D4143A;';
      badge.appendChild(badgeLeft);
      badge.appendChild(badgeRight);
      card.appendChild(badge);
    }

    var videoSource = ad.adType === 'video' ? resolvedMedia(ad.videoUrl, activeBase) : '';
    if (videoSource) {
      var videoWrap = document.createElement('div');
      videoWrap.style.cssText = 'position:relative;margin:0 auto 12px auto;max-width:min(100%, 640px);';
      var video = document.createElement('video');
      readyAsset(video,'loadeddata');
      video.src = videoSource;
      if (ad.posterUrl) video.poster = resolvedMedia(ad.posterUrl, activeBase);
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('disablePictureInPicture', '');
      video.setAttribute('disableRemotePlayback', '');
      video.setAttribute('aria-label', ad.headline || 'Advertisement video');
      video.style.cssText = 'width:100%;height:auto;max-height:360px;object-fit:cover;border-radius:8px;display:block;background:#0b1020;';
      videoWrap.appendChild(video);

      var overlay = document.createElement('a');
      overlay.href = ad.clickUrl;
      overlay.target = '_blank';
      overlay.rel = 'noopener noreferrer';
      overlay.setAttribute('aria-label', ad.headline || 'Open advertisement');
      overlay.style.cssText = 'position:absolute;inset:0;z-index:2;';
      videoWrap.appendChild(overlay);

      var play = document.createElement('button');
      play.type = 'button';
      play.textContent = 'Play muted';
      play.setAttribute('aria-label', 'Play advertisement muted');
      play.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:3;background:rgba(212,20,58,.94);color:#fff;border:0;border-radius:999px;padding:10px 16px;font:600 12px Poppins,Arial,sans-serif;cursor:pointer;';
      var started = false;
      var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      play.addEventListener('click', function(event) {
        event.preventDefault();
        event.stopPropagation();
        started = true;
        play.style.display = 'none';
        video.play().catch(function() { play.style.display = 'block'; });
      });
      video.addEventListener('error', function() {
        video.style.display = 'none';
        play.style.display = 'none';
      });
      if (!reduced) play.style.display = 'none';
      videoWrap.appendChild(play);

      if ('IntersectionObserver' in window) {
        var videoObserver=new window.IntersectionObserver(function(entries) {
          entries.forEach(function(entry) {
            if (entry.intersectionRatio >= 0.5) {
              if (!reduced && !started) {
                started = true;
                play.style.display = 'none';
                video.play().catch(function() { started = false; play.style.display = 'block'; });
              }
            } else {
              video.pause();
            }
          });
        }, { threshold: [0, 0.5] });videoObserver.observe(videoWrap);videoWrap.__cfCleanup=function(){videoObserver.disconnect();video.pause();};
      } else if (!reduced) {
        started = true;
        play.style.display = 'none';
        video.play().catch(function() { started = false; play.style.display = 'block'; });
      }
      card.appendChild(videoWrap);
    } else if (ad.imageUrl && resolvedMedia(ad.imageUrl, activeBase)) {
      var img = document.createElement('img');
      readyAsset(img,'load');
      img.src = resolvedMedia(ad.imageUrl, activeBase);
      img.alt = ad.headline || 'Advertisement';
      // Responsive image sizing bounded by target rendition dimensions, scaling down on mobile viewports
      img.style.cssText='max-width:100%;max-height:'+limits.height+'px;width:'+(bounds.width?bounds.width+'px':'auto')+';height:auto;object-fit:contain;display:block;margin:0 auto;border:0;';
      if(bounds.ratio){img.width=bounds.intrinsicWidth;img.height=bounds.intrinsicHeight;img.style.aspectRatio='auto '+bounds.ratio;}
      if (ad.clickUrl && /^https?:\\/\\//i.test(ad.clickUrl)) {
        var imgLink = document.createElement('a');
        imgLink.href = ad.clickUrl;
        imgLink.target = '_blank';
        imgLink.rel = 'noopener noreferrer';
        imgLink.setAttribute('aria-label', ad.headline || 'Open advertisement');
        imgLink.style.cssText = 'display:inline-block;max-width:100%;margin:0 auto;text-decoration:none;';
        imgLink.appendChild(img);
        card.appendChild(imgLink);
      } else {
        card.appendChild(img);
      }
    }

    if (ad.adType === 'video') {
      if (ad.headline) {
        var headline = document.createElement('h4');
        headline.style.cssText = 'margin:0 0 6px 0;font-size:16px;font-weight:700;color:#FFFFFF;line-height:1.3;';
        headline.textContent = ad.headline;
        card.appendChild(headline);
      }

      if (ad.bodyText) {
        var body = document.createElement('p');
        body.style.cssText = 'margin:0 0 14px 0;font-size:13px;color:#F5F6F8;line-height:1.4;opacity:0.85;';
        body.textContent = ad.bodyText;
        card.appendChild(body);
      }

      if (ad.ctaText && ad.clickUrl && /^https?:\\/\\//i.test(ad.clickUrl)) {
        var button = document.createElement('a');
        button.href = ad.clickUrl;
        button.target = '_blank';
        button.rel = 'noopener noreferrer';
        button.style.cssText = 'display:inline-block;background:linear-gradient(135deg,#D4143A,#A80F32);color:#FFFFFF;text-decoration:none;padding:8px 18px;border-radius:8px;font-size:13px;font-weight:600;text-align:center;transition:opacity 0.2s;box-shadow:0 4px 12px rgba(212,20,58,0.25);';
        button.textContent = ad.ctaText + ' \\u2192';
        card.appendChild(button);
      }
    }

    function attachRatingOverlay(hostCard, servedAd, rateBase) {
      if (!hostCard || !servedAd || servedAd.ratingEligible !== true || !servedAd.impToken) return;
      function makeIcon(pathD, color) {
        var createSvg = typeof document.createElementNS === 'function'
          ? function(tag) { return document.createElementNS('http://www.w3.org/2000/svg', tag); }
          : function(tag) { return document.createElement(tag); };
        var svg = createSvg('svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '13');
        svg.setAttribute('height', '13');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('data-cf-icon-color', color);
        svg.style.cssText = 'display:inline-block;flex-shrink:0;';
        var p = createSvg('path');
        p.setAttribute('d', pathD);
        p.setAttribute('fill', color);
        svg.appendChild(p);
        return svg;
      }
      var trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.setAttribute('data-cf-rating-trigger', 'true');
      trigger.setAttribute('aria-label', 'Ads by CRIMFIG — Rate this advert');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.style.cssText = 'position:absolute;top:4px;right:4px;z-index:6;display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;border:1px solid #CBD5E1;background:rgba(255,255,255,0.92);color:#171B2A;font:600 10px/1.2 Poppins,Arial,sans-serif;cursor:pointer;opacity:0.88;transition:opacity 0.15s ease,background-color 0.15s ease;';
      var dot = document.createElement('span');
      dot.setAttribute('data-cf-attribution-icon', 'true');
      dot.textContent = 'i';
      dot.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;border-radius:999px;background:#E2E8F0;color:#171B2A;font-size:9px;font-weight:700;transition:background-color 0.15s ease,color 0.15s ease;';
      var attrLabel = document.createElement('span');
      attrLabel.setAttribute('data-cf-attribution-label', 'true');
      attrLabel.textContent = 'Ads by CRIMFIG';
      attrLabel.style.display = 'none';
      trigger.appendChild(dot);
      trigger.appendChild(attrLabel);

      var overlay = document.createElement('div');
      overlay.setAttribute('data-cf-rating-overlay', 'true');
      overlay.setAttribute('data-cf-rating-theme', 'light');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', 'Rate this advert');
      overlay.tabIndex = -1;
      overlay.style.cssText = "display:none;position:absolute;inset:0;z-index:10;background:rgba(255,255,255,0.85);backdrop-filter:blur(4px);color:#171B2A;font-family:'Poppins',Arial,Helvetica,sans-serif;padding:6px 8px;box-sizing:border-box;flex-direction:column;align-items:center;justify-content:center;text-align:center;overflow:hidden;";
      overlay.addEventListener('click', function(ev) { ev.stopPropagation(); });

      var card = document.createElement('div');
      card.setAttribute('data-cf-rating-card', 'true');
      card.style.cssText = 'position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:10px;box-shadow:0 8px 24px rgba(15,23,42,0.16);padding:12px 14px;max-width:100%;max-height:100%;box-sizing:border-box;';

      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.setAttribute('data-cf-rating-close', 'true');
      closeBtn.setAttribute('aria-label', 'Close');
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'position:absolute;top:4px;right:6px;width:20px;height:20px;padding:0;border:none;border-radius:999px;background:transparent;color:#64748B;font:600 15px/20px Poppins,Arial,sans-serif;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;';

      var brandHeader = document.createElement('div');
      brandHeader.style.cssText = 'font-size:9px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#64748B;line-height:1.1;';
      brandHeader.textContent = 'Ads by CRIMFIG';
      var titleEl = document.createElement('div');
      titleEl.setAttribute('data-cf-rating-title', 'true');
      titleEl.style.cssText = 'font-size:12px;font-weight:700;color:#171B2A;line-height:1.2;white-space:nowrap;';
      titleEl.textContent = 'Rate this advert:';

      var choicesRow = document.createElement('div');
      choicesRow.setAttribute('data-cf-rating-choices', 'true');
      choicesRow.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;';

      var statusEl = document.createElement('div');
      statusEl.setAttribute('data-cf-rating-status', 'true');
      statusEl.style.cssText = 'font-size:10px;font-weight:500;color:#475569;min-height:12px;line-height:1.2;';

      var selectedRating = null;
      var ratingOptions = [
        { id: 'love', label: 'Love it', color: '#D4143A', activeBg: 'rgba(212,20,58,0.08)', pathD: 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z' },
        { id: 'like', label: 'Like it', color: '#2563EB', activeBg: 'rgba(37,99,235,0.08)', pathD: 'M2 21h4V9H2v12zm20-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L13.17 1 6.59 7.59C6.22 7.95 6 8.45 6 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z' },
        { id: 'dislike', label: 'Dislike it', color: '#DC2626', activeBg: 'rgba(220,38,38,0.08)', pathD: 'M22 3h-4v12h4V3zM15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L10.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2z' }
      ];
      var optionButtons = [];
      ratingOptions.forEach(function(opt) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('data-cf-rate', opt.id);
        btn.setAttribute('aria-pressed', 'false');
        btn.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border-radius:6px;border:1px solid #CBD5E1;background:#FFFFFF;color:#171B2A;font:600 11px/1.2 Poppins,Arial,sans-serif;cursor:pointer;';
        btn.appendChild(makeIcon(opt.pathD, opt.color));
        var labelSpan = document.createElement('span');
        labelSpan.textContent = opt.label;
        btn.appendChild(labelSpan);
        btn.addEventListener('click', function(ev) {
          ev.preventDefault();
          ev.stopPropagation();
          selectedRating = opt.id;
          optionButtons.forEach(function(pair) {
            var active = pair.id === opt.id;
            pair.el.setAttribute('aria-pressed', active ? 'true' : 'false');
            pair.el.style.borderColor = active ? opt.color : '#CBD5E1';
            pair.el.style.background = active ? opt.activeBg : '#FFFFFF';
          });
          statusEl.textContent = 'Thanks for rating this advert.';
          sendBeaconPost(rateBase + '/api/v1/delivery/rating', {
            eventId: eventIdentity(),
            occurredAt: new Date().toISOString(),
            impToken: servedAd.impToken,
            rating: opt.id
          });
        });
        optionButtons.push({ id: opt.id, el: btn });
        choicesRow.appendChild(btn);
      });

      function dismissOverlay() {
        if (selectedRating === 'dislike') {
          overlay.setAttribute('data-cf-disliked-hidden', 'true');
          overlay.innerHTML = '';
          var hiddenNotice = document.createElement('div');
          hiddenNotice.style.cssText = 'font-size:11px;font-weight:600;color:#475569;padding:4px 8px;';
          hiddenNotice.textContent = 'Thanks for your feedback — this ad has been hidden.';
          overlay.appendChild(hiddenNotice);
          overlay.style.display = 'flex';
          trigger.style.display = 'none';
          trigger.setAttribute('aria-expanded', 'false');
          return;
        }
        overlay.style.display = 'none';
        trigger.style.display = 'inline-flex';
        trigger.setAttribute('aria-expanded', 'false');
      }

      function applyCompactLayout() {
        var h = container.offsetHeight || 0;
        var compact = h > 0 && h < 110;
        card.style.flexDirection = compact ? 'row' : 'column';
        card.style.padding = compact ? '4px 26px 4px 10px' : '12px 14px';
        brandHeader.style.display = compact ? 'none' : 'block';
        statusEl.style.display = compact ? 'none' : 'block';
        choicesRow.style.flexWrap = compact ? 'nowrap' : 'wrap';
        closeBtn.style.top = compact ? '50%' : '4px';
        closeBtn.style.transform = compact ? 'translateY(-50%)' : 'none';
      }

      closeBtn.addEventListener('click', function(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        dismissOverlay();
      });
      overlay.addEventListener('keydown', function(ev) {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          dismissOverlay();
        }
      });

      function showAttribution() {
        attrLabel.style.display = 'inline';
        trigger.style.opacity = '1';
        trigger.style.background = '#FFFFFF';
        dot.style.background = '#171B2A';
        dot.style.color = '#FFFFFF';
      }
      function hideAttribution() {
        if (document.activeElement !== trigger && overlay.style.display !== 'flex') {
          attrLabel.style.display = 'none';
          trigger.style.opacity = '0.88';
          trigger.style.background = 'rgba(255,255,255,0.92)';
          dot.style.background = '#E2E8F0';
          dot.style.color = '#171B2A';
        }
      }
      hostCard.addEventListener('pointerenter', showAttribution);
      hostCard.addEventListener('mouseenter', showAttribution);
      hostCard.addEventListener('pointerleave', hideAttribution);
      hostCard.addEventListener('mouseleave', hideAttribution);
      trigger.addEventListener('focus', showAttribution);
      trigger.addEventListener('blur', hideAttribution);
      trigger.addEventListener('click', function(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (overlay.getAttribute('data-cf-disliked-hidden') === 'true') return;
        applyCompactLayout();
        trigger.style.display = 'none';
        overlay.style.display = 'flex';
        trigger.setAttribute('aria-expanded', 'true');
        overlay.focus();
      });

      card.appendChild(closeBtn);
      card.appendChild(brandHeader);
      card.appendChild(titleEl);
      card.appendChild(choicesRow);
      card.appendChild(statusEl);
      overlay.appendChild(card);
      hostCard.appendChild(trigger);
      hostCard.appendChild(overlay);
    }

    attachRatingOverlay(card, ad, activeBase);
    container.innerHTML = '';
    container.appendChild(card);
    if (textAd) textAd.fit();
    function engagement(type){sendBeaconPost(activeBase+'/api/v1/delivery/interaction',withClaims(ad,{eventId:eventIdentity(),occurredAt:new Date().toISOString(),impToken:ad.impToken,type:type,source:'embed'}));}
    card.addEventListener('pointerenter',function(){engagement('hover');},{once:true});
    card.addEventListener('pointerdown',function(event){if(event.pointerType==='touch')engagement('touch');},{once:true});
    return Promise.all(assets);
  }

  if (typeof window !== 'undefined') {
    window.__cfLoaderV2={scan:initSlots,version:SDK_VERSION,refresh:function(element){if(!element)return;dispose(element);element.replaceChildren();initSlots();}};
    // PLAN-0066 F5: scoped SDK execution acknowledgement, valid with zero slots; only when a setup challenge is in the page URL.
    try {
      var setup = /[?&]cf_setup=([A-Za-z0-9_-]{8,64})/.exec((window.location && window.location.search) || '');
      if (setup) sendBeaconPost(apiBase + '/api/v1/delivery/sdk-handshake', { challenge: setup[1], sdkVersion: SDK_VERSION, sdkInitializationId: sdkInitializationId, pageViewId: pageViewId, host: window.location.hostname });
    } catch (e) {}
    var scheduled=false;
    new MutationObserver(function(){if(!scheduled){scheduled=true;setTimeout(function(){scheduled=false;initSlots();},100);}}).observe(document.documentElement,{childList:true,subtree:true});
    window.addEventListener('pagehide',function(){instances.forEach(function(state,element){dispose(element);});});
    window.addEventListener('pageshow',initSlots);
    window.cfPubQ = window.cfPubQ || [];
    if (!window.__cfPubLoaderBound) {
      window.__cfPubLoaderBound = true;
      var origPush = window.cfPubQ.push;
      window.cfPubQ.push = function() {
        var res = origPush.apply(window.cfPubQ, arguments);
        initSlots();
        return res;
      };
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initSlots);
    } else {
      initSlots();
    }
  }
})();`;
  }

  private parseStringArray(value: string | string[] | null | undefined, strict = false): string[] {
    if (!value) return [];
    if (Array.isArray(value)) {
      if (strict && value.some((item) => typeof item !== 'string')) throw new Error('Invalid targeting array');
      return value.filter((item) => typeof item === 'string');
    }
    try {
      const parsed = JSON.parse(value);
      if (strict && (!Array.isArray(parsed) || parsed.some((item: unknown) => typeof item !== 'string'))) throw new Error('Invalid targeting array');
      return Array.isArray(parsed)
        ? parsed.filter((item) => typeof item === 'string')
        : [];
    } catch {
      if (strict) throw new Error('Invalid targeting array');
      return [];
    }
  }

  private parseNumberArray(value: string | number[] | null | undefined): number[] {
    if (!value) return [];
    if (Array.isArray(value)) {
      return value.filter((item) => typeof item === 'number');
    }
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed)
        ? parsed.filter((item) => typeof item === 'number')
        : [];
    } catch {
      return [];
    }
  }

  private regionMatches(target: string, client: string): boolean {
    const a = target.toUpperCase();
    const b = client.toUpperCase();
    return a === b || a.endsWith(`-${b}`) || b.endsWith(`-${a}`);
  }

  private deviceFromUserAgent(
    userAgent?: string,
  ): 'desktop' | 'android' | 'ios' | 'tablet' | undefined {
    if (!userAgent) return undefined;
    const value = userAgent.toLowerCase();
    if (/ipad|tablet/.test(value)) return 'tablet';
    if (/iphone|ipod/.test(value)) return 'ios';
    if (/android/.test(value))
      return /mobile/.test(value) ? 'android' : 'tablet';
    if (/mozilla|chrome|safari|firefox|edg/.test(value)) return 'desktop';
    return undefined;
  }

  /**
   * Apply canonical campaign/stack targeting and effective device/daypart
   * overrides before auction scoring. Unknown client geography fails closed.
   */
  private async filterEligibleCandidates(
    candidates: any[],
    clientGeo?: {
      country?: string;
      region?: string;
      city?: string;
      device?: string;
    },
    exclusions: Array<{ campaignId: string; creativeId: string; reasonCode: string; stage: string }> = [],
  ): Promise<any[]> {
    if (candidates.length === 0) return [];
    const campaignIds = [
      ...new Set(candidates.map((candidate) => candidate.campaignId)),
    ];
    const stackIds = [
      ...new Set(
        candidates.map((candidate) => candidate.adStackId).filter(Boolean),
      ),
    ];
    const targetConditions = [
      and(
        eq(crimfigGeoTargets.ownerType, 'campaign'),
        inArray(crimfigGeoTargets.ownerId, campaignIds),
      ),
    ];
    if (stackIds.length > 0) {
      targetConditions.push(
        and(
          eq(crimfigGeoTargets.ownerType, 'stack'),
          inArray(crimfigGeoTargets.ownerId, stackIds),
        ) as any,
      );
    }
    const targetRows = await this.db
      .select()
      .from(crimfigGeoTargets)
      .where(
        targetConditions.length === 1
          ? targetConditions[0]
          : or(...targetConditions),
      );
    const targetsByOwner = new Map<string, typeof targetRows>();
    for (const row of targetRows) {
      const key = `${row.ownerType}:${row.ownerId}`;
      const list = targetsByOwner.get(key) || [];
      list.push(row);
      targetsByOwner.set(key, list);
    }

    const effectiveTargets = (candidate: any) => {
      const stackMode = candidate.stackGeoMode || 'inherit';
      const geoMode =
        stackMode === 'inherit'
          ? candidate.campaignGeoMode || 'global'
          : stackMode;
      if (geoMode === 'global')
        return { geoMode, rows: [] as typeof targetRows };
      const owner =
        stackMode === 'targeted'
          ? `stack:${candidate.adStackId}`
          : `campaign:${candidate.campaignId}`;
      return { geoMode, rows: targetsByOwner.get(owner) || [] };
    };

    return candidates.filter((candidate) => {
      const reject = (reasonCode: string) => {
        exclusions.push({ campaignId: candidate.campaignId, creativeId: candidate.creativeId, reasonCode, stage: 'targeting_schedule' });
        return false;
      };
      try {
        for (const value of [candidate.targetCountries, candidate.targetStates, candidate.targetDevices, candidate.stackTargetDevices]) {
          this.parseStringArray(value, true);
        }
        for (const value of [candidate.targetHours, candidate.stackTargetHours]) {
          if (value == null || value === '') continue;
          const hours = typeof value === 'string' ? JSON.parse(value) : value;
          if (!Array.isArray(hours) || hours.some(hour => !Number.isInteger(hour) || hour < 0 || hour > 23)) return reject('INVALID_TARGETING');
        }
      } catch { return reject('INVALID_TARGETING'); }
      const targeting = effectiveTargets(candidate);
      const countries =
        targeting.geoMode === 'targeted'
          ? [
            ...new Set(
              targeting.rows.flatMap((row) =>
                this.parseStringArray(row.resolvedCountries),
              ),
            ),
          ]
          : this.parseStringArray(candidate.targetCountries);
      const subdivisions =
        targeting.geoMode === 'targeted'
          ? [
            ...new Set(
              targeting.rows.flatMap((row) =>
                this.parseStringArray(row.resolvedSubdivisions),
              ),
            ),
          ]
          : this.parseStringArray(candidate.targetStates);
      const cities =
        targeting.geoMode === 'targeted'
          ? [
            ...new Set(
              targeting.rows.flatMap((row) =>
                this.parseStringArray(row.resolvedCities),
              ),
            ),
          ]
          : [];
      if (targeting.geoMode === 'targeted' && targeting.rows.length === 0)
        return reject('GEO_TARGETS_MISSING');
      if (
        countries.length > 0 &&
        (!clientGeo?.country ||
          !countries
            .map((c) => c.toUpperCase())
            .includes(clientGeo.country.toUpperCase()))
      ) {
        return reject('COUNTRY_MISMATCH');
      }
      if (subdivisions.length > 0) {
        if (
          !clientGeo?.region ||
          !subdivisions.some((value) =>
            this.regionMatches(value, clientGeo.region!),
          )
        )
          return reject('STATE_MISMATCH');
      }
      if (cities.length > 0) {
        if (!clientGeo?.city || !cities.includes(clientGeo.city)) return reject('CITY_MISMATCH');
      }
      const devices = candidate.stackTargetDevices != null && candidate.stackTargetDevices !== ''
        ? this.parseStringArray(candidate.stackTargetDevices)
        : this.parseStringArray(candidate.targetDevices);
      if (!matchesDeviceTarget(devices, clientGeo?.device)) return reject('DEVICE_MISMATCH');
      try {
        candidate.schedule = resolvedSchedule(
          candidate.campaignSchedule,
          candidate.stackSchedule,
          candidate.targetHours,
          candidate.stackTargetHours,
        );
        candidate.scheduleValidated = true;
      } catch {
        this.logger.warn('Invalid stored campaign schedule excluded');
        return reject('INVALID_SCHEDULE');
      }
      const hours = candidate.stackTargetHours
        ? this.parseNumberArray(candidate.stackTargetHours)
        : this.parseNumberArray(candidate.targetHours);
      candidate.targetCountries = countries.length ? countries : null;
      candidate.targetStates = subdivisions.length ? subdivisions : null;
      candidate.targetCities = cities.length ? cities : null;
      candidate.targetDevices = devices.length ? devices : null;
      candidate.targetHours = hours.length ? hours : null;
      return true;
    });
  }

  private async tryServeBonusPromoOnUnsoldSlot(params: {
    requestId: string;
    slot: any;
    website: any;
    promoter: any;
    allowedTypes: Set<'text' | 'image' | 'video'>;
    resolvedDevice?: 'desktop' | 'android' | 'ios' | 'mobile' | 'tablet';
    clientGeo?: { country?: string; region?: string };
    clientIp: string;
    userAgent?: string;
  }) {
    if (!params.slot || !params.website || !params.promoter) return null;
    if (params.website.policyStatus !== 'approved') return null;

    try {
      const sw = await this.db.execute(
        sql`SELECT enabled, is_locked_off FROM program_feature_switches WHERE key = 'bonus_ad_delivery' LIMIT 1`,
      );
      const swRow = (sw.rows ?? sw)[0] as any;
      if (!swRow || swRow.is_locked_off || swRow.enabled !== true) return null;

      const budgetRes = await this.db.execute(
        sql`SELECT remaining_promo_budget_cents, reserved_liability_cents, is_issuance_halted
            FROM advertiser_promo_budget ORDER BY updated_at DESC LIMIT 1`,
      );
      const budget = (budgetRes.rows ?? budgetRes)[0];
      if (
        !budget ||
        budget.is_issuance_halted ||
        Number(budget.remaining_promo_budget_cents ?? 0) - Number(budget.reserved_liability_cents ?? 0) <= 0
      ) {
        return null;
      }

      const rawCandidates = await this.db
        .select({
          campaignId: adsCampaigns.id,
          advertiserId: adsCampaigns.advertiserId,
          creativeId: adsCreatives.id,
          adType: adsCreatives.adType,
          adFormat: adsCreatives.adFormat,
          headline: adsCreatives.headline,
          bodyText: adsCreatives.bodyText,
          ctaText: adsCreatives.ctaText,
          imageUrl: adsCreatives.imageUrl,
          videoUrl: adsCreatives.videoUrl,
          posterUrl: adsCreatives.posterUrl,
          width: adsCreatives.width,
          height: adsCreatives.height,
          destinationUrl: adsCreatives.destinationUrl,
          targetDevices: adsCampaigns.targetDevices,
          campaignSchedule: adsCampaigns.schedule,
          stackSchedule: adsCreativeStacks.schedule,
          stackDevices: adsCreativeStacks.targetDevices,
          startsAt: adsCampaigns.startsAt,
          endsAt: adsCampaigns.endsAt,
        })
        .from(adsCampaigns)
        .innerJoin(adsCreatives, eq(adsCampaigns.id, adsCreatives.campaignId))
        .innerJoin(adsCreativeStacks, eq(adsCreatives.adStackId, adsCreativeStacks.id))
        .where(
          and(
            eq(adsCampaigns.status, 'active'),
            eq(adsCampaigns.isBonusDelivery, true),
            eq(adsCampaigns.moderationStatus, 'approved'),
            sql`${adsCampaigns.currentSubmissionId} = ${adsCampaigns.approvedSubmissionId}`,
            sql`${adsCampaigns.contentRevision} = ${adsCampaigns.approvedRevision}`,
            sql`${adsCampaigns.submissionIntentId} IS NULL`,
            sql`${adsCampaigns.remainingBudgetUsdCents} > 0`,
            sql`${adsCampaigns.bonusReservedCents} > ${adsCampaigns.bonusSpentCents}`,
            networkAdAllowed(showsPoliticalAds(params.slot, params.website), params.promoter.id),
            eq(adsCreatives.status, 'active'),
            eq(adsCreatives.reviewStatus, 'approved'),
          ),
        )
        .limit(50);

      if (!rawCandidates.length) return null;

      const now = new Date();
      const parseArr = (raw: string | null | undefined): string[] | null => {
        if (!raw) return null;
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      };
      let blockedSelfDealing = false;
      const eligible = rawCandidates.filter(c => {
        if (c.advertiserId === params.promoter.userId) {
          blockedSelfDealing = true;
          return false;
        }
        if (c.startsAt && c.startsAt > now) return false;
        if (c.endsAt && c.endsAt <= now) return false;
        if (!params.allowedTypes.has(c.adType as 'text' | 'image' | 'video')) return false;
        const cDev = parseArr(c.targetDevices);
        if (cDev && params.resolvedDevice && !matchesDeviceTarget(cDev, params.resolvedDevice)) return false;
        const sDev = parseArr(c.stackDevices);
        if (sDev && params.resolvedDevice && !matchesDeviceTarget(sDev, params.resolvedDevice)) return false;
        return scheduleMatches(resolvedSchedule(c.campaignSchedule, c.stackSchedule, null, null), now);
      });

      if (!eligible.length) {
        if (blockedSelfDealing) {
          await this.db.execute(
            sql`INSERT INTO platform_admin_silent_alerts (category, severity, advertiser_id, summary, details)
                VALUES ('self_dealing_risk', 'warning', ${params.promoter.userId}::uuid,
                        'Self-dealing blocked on bonus-credit delivery: advertiser bonus campaign skipped on own website.',
                        ${JSON.stringify({ websiteId: params.website.id, slotId: params.slot.id })}::jsonb)`,
          ).catch(() => { });
        }
        return null;
      }

      const ipHash = this.tokenService.hashIp(params.clientIp);
      const placementTokenId = HOUSE_PLACEMENT_UUID;
      const issuedBonusServe = await this.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout='5s'`);
        await tx.execute(sql`set local statement_timeout='8s'`);
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('bonus-promo-reserve', 0))`);

        const swTx = await tx.execute(
          sql`SELECT enabled, is_locked_off FROM program_feature_switches WHERE key = 'bonus_ad_delivery' LIMIT 1`,
        );
        const swTxRow = ((swTx as any).rows ?? swTx)[0];
        if (!swTxRow || swTxRow.is_locked_off || swTxRow.enabled !== true) return null;

        const budgetTxRes = await tx.execute(
          sql`SELECT id, remaining_promo_budget_cents, is_issuance_halted
              FROM advertiser_promo_budget ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
        );
        const budgetTx = ((budgetTxRes as any).rows ?? budgetTxRes)[0];
        if (!budgetTx || budgetTx.is_issuance_halted) return null;

        const reserveUsageRes = await tx.execute(
          sql`SELECT
                coalesce((SELECT sum(promoter_earnings_microusd) FROM bonus_promo_impressions WHERE clearance_status = 'pending'), 0)::bigint AS pending_microusd,
                coalesce((SELECT sum(carry_microusd) FROM bonus_promo_promoter_carries), 0)::bigint AS carry_microusd,
                coalesce((SELECT count(*) FROM ads_serves s
                          WHERE s.inventory_class = 'bonus_promo'
                            AND s.served_at >= now() - interval '15 minutes'
                            AND NOT EXISTS (SELECT 1 FROM bonus_promo_impressions b WHERE b.serve_id = s.id)), 0)::bigint AS inflight_count`,
        );
        const reserveUsage = ((reserveUsageRes as any).rows ?? reserveUsageRes)[0] ?? {};
        const committedAfterServeMicroUsd =
          Number(reserveUsage.pending_microusd ?? 0) +
          Number(reserveUsage.carry_microusd ?? 0) +
          (Number(reserveUsage.inflight_count ?? 0) + 1) * 275;
        if (committedAfterServeMicroUsd > Number(budgetTx.remaining_promo_budget_cents ?? 0) * 10000) {
          return null;
        }

        let selectedWinner: (typeof eligible)[number] | null = null;
        for (const cand of eligible) {
          const campLockRes = await tx.execute(
            sql`SELECT id, status, moderation_status, bonus_reserved_cents, bonus_spent_cents, remaining_budget_usd_cents
                FROM ads_campaigns
                WHERE id = ${cand.campaignId}::uuid
                FOR UPDATE`,
          );
          const campLock = ((campLockRes as any).rows ?? campLockRes)[0];
          if (
            !campLock ||
            campLock.status !== 'active' ||
            campLock.moderation_status !== 'approved' ||
            Number(campLock.remaining_budget_usd_cents ?? 0) <= 0
          ) {
            continue;
          }
          const campUsageRes = await tx.execute(
            sql`SELECT
                  coalesce((SELECT sum(face_value_microusd) FROM bonus_promo_impressions WHERE campaign_id = ${cand.campaignId}::uuid AND clearance_status <> 'invalidated'), 0)::bigint AS accrued_microusd,
                  coalesce((SELECT count(*) FROM ads_serves s
                            WHERE s.campaign_id = ${cand.campaignId}::uuid
                              AND s.inventory_class = 'bonus_promo'
                              AND s.served_at >= now() - interval '15 minutes'
                              AND NOT EXISTS (SELECT 1 FROM bonus_promo_impressions b WHERE b.serve_id = s.id)), 0)::bigint AS inflight_count`,
          );
          const campUsage = ((campUsageRes as any).rows ?? campUsageRes)[0] ?? {};
          const nextCampMicroUsd =
            Number(campUsage.accrued_microusd ?? 0) + (Number(campUsage.inflight_count ?? 0) + 1) * 500;
          if (nextCampMicroUsd <= Number(campLock.bonus_reserved_cents ?? 0) * 10000) {
            selectedWinner = cand;
            break;
          }
        }
        if (!selectedWinner) return null;

        const [decision] = await tx.insert(adsAuctionDecisions).values({
          requestId: params.requestId,
          promoterId: params.promoter.id,
          websiteId: params.website.id,
          slotId: params.slot.id,
          slotTagId: params.slot.slotTagId,
          inventoryClass: 'bonus_promo',
          deliveryMode: 'normal',
          trafficRiskStatus: 'normal',
          financialEligibility: 'pending',
          policyVersion: DEFAULT_AUCTION_POLICY_VERSION,
          bidderGroupingMode: 'advertiser',
          tieSeed: crypto.randomUUID(),
          candidateCount: eligible.length,
          eligibleGroupCount: 1,
          evaluatedCandidates: [{ campaignId: selectedWinner.campaignId, creativeId: selectedWinner.creativeId, isBonusDelivery: true }],
          excludedCandidates: [],
          winnerCampaignId: selectedWinner.campaignId,
          winnerCreativeId: selectedWinner.creativeId,
          pricingModel: 'cpm',
          clearingPriceMicros: 500_000,
          billingPriceNanos: 500_000_000n,
          recordHash: adDigest({ requestId: params.requestId, campaignId: selectedWinner.campaignId, creativeId: selectedWinner.creativeId, kind: 'bonus_promo' }),
        }).returning({ id: adsAuctionDecisions.id });

        const [serve] = await tx.insert(adsServes).values({
          placementId: null,
          campaignId: selectedWinner.campaignId,
          creativeId: selectedWinner.creativeId,
          promoterId: params.promoter.id,
          slotHandle: params.slot.slotTagId,
          requestId: params.requestId,
          websiteId: params.website.id,
          slotId: params.slot.id,
          inventoryClass: 'bonus_promo',
          deliveryMode: 'normal',
          trafficRiskStatus: 'normal',
          financialEligibility: 'pending',
          auctionDecisionId: decision.id,
          policyVersion: DEFAULT_AUCTION_POLICY_VERSION,
          clearingPriceMicros: 500_000,
          pricingVersion: 2,
          billingPriceNanos: 500_000_000n,
          pricingModel: 'cpm',
          ipHash,
          userAgentHash: params.userAgent ? this.tokenService.hashIp(params.userAgent) : null,
          geoCountry: params.clientGeo?.country || null,
          geoRegion: params.clientGeo?.region || null,
          deviceType: params.resolvedDevice,
          contentSnapshot: {
            isBonusDelivery: true,
            destinationUrl: selectedWinner.destinationUrl,
            adType: selectedWinner.adType,
            adFormat: selectedWinner.adFormat,
            headline: selectedWinner.headline,
            imageUrl: selectedWinner.imageUrl,
            campaignId: selectedWinner.campaignId,
            creativeId: selectedWinner.creativeId,
          },
        }).returning({ id: adsServes.id });

        await tx.update(adsAuctionDecisions).set({ serveId: serve.id }).where(eq(adsAuctionDecisions.id, decision.id));
        return { winner: selectedWinner, serve };
      });
      if (!issuedBonusServe) return null;
      const { winner, serve } = issuedBonusServe;

      const impToken = this.tokenService.generateToken({
        servedId: serve.id,
        placementId: placementTokenId,
        campaignId: winner.campaignId,
        creativeId: winner.creativeId,
        promoterId: params.promoter.id,
        ipHash,
      });

      return {
        adType: winner.adType,
        format: params.slot.format === 'general' ? winner.adFormat : params.slot.format || winner.adFormat,
        headline: winner.headline,
        bodyText: winner.bodyText,
        ctaText: winner.ctaText,
        imageUrl: winner.imageUrl,
        videoUrl: winner.videoUrl,
        posterUrl: winner.posterUrl,
        width: winner.width,
        height: winner.height,
        durationSeconds: null,
        isHouseAd: false,
        isBonusPromoAd: true,
        ratingEligible: true,
        impToken,
        clickUrl: `${this.publicBaseUrl()}/api/v1/delivery/go/${impToken}?pid=${params.promoter.id}`,
      };
    } catch (err) {
      this.logger.warn(`Bonus promo serve failed: ${(err as any)?.message ?? err}`);
      return null;
    }
  }

  /**
   * Builds and persists a zero-charge CrimFig House Ad or Shadow Ad response (`PLAN-0047`).
   * Invariant: billingPriceNanos = 0n, clearingPriceMicros = 0, financialEligibility = 'invalid'.
   * Never debits advertiser budgets or credits promoter earnings/points.
   */
  private async serveHouseOrShadowAd(params: {
    containerWidth?: number;
    requestId: string;
    serveBefore?: number;
    parentOpportunityId?: string;
    consentState?: 'granted' | 'denied' | 'unknown';
    slotTagId: string;
    slotId: string | null;
    websiteId: string | null;
    promoterId: string;
    placementId: string | null;
    format: string;
    inventoryClass: 'house' | 'shadow';
    deliveryMode: 'normal' | 'shadow';
    trafficRiskStatus: 'normal' | 'suspicious' | 'high_risk' | 'confirmed_fraud';
    fallbackReasonCode?: string;
    terminationStage?: string;
    candidateEvaluationStatus?: 'not_evaluated' | 'evaluated' | 'failed';
    candidateCount?: number;
    excludedCandidates?: any[];
    evaluatedCandidates?: any[];
    clientIp?: string;
    userAgent?: string;
    referrerDomain?: string;
    clientGeo?: { country?: string; region?: string; device?: string };
  }) {
    const ipHash = this.tokenService.hashIp(params.clientIp);
    const tieSeed = crypto.createHash('sha256').update(`${params.requestId}:${params.slotTagId}`).digest('hex');

    const exclusions = params.excludedCandidates ?? (params.fallbackReasonCode
      ? [{ reasonCode: params.fallbackReasonCode, stage: params.terminationStage || 'pre_auction' }]
      : []);
    const decisionDraft = {
      consentState: params.consentState ?? "unknown",
      requestId: params.requestId,
      slotHandle: params.slotTagId,
      policyVersion: DEFAULT_AUCTION_POLICY_VERSION,
      bidderGroupingMode: 'advertiser' as const,
      tieSeed,
      candidateCount: params.candidateCount ?? 0,
      eligibleGroupCount: 0,
      evaluatedCandidates: params.evaluatedCandidates ?? [],
      excludedCandidates: exclusions,
      winnerCampaignId: null,
      winnerCreativeId: null,
      runnerUpCampaignId: null,
      pricingModel: 'cpm' as const,
      clearingPriceMicros: 0,
      billingPriceNanos: 0n,
      secondPriceMicros: 0,
      winnerScoreMicros: 0,
      previousHash: null,
    };
    const recordHash = this.auctionEngine.computeDecisionHash(decisionDraft);

    const issued = await this.db.transaction(async tx => {
      if (params.serveBefore) requireDeliveryTime(params.serveBefore, 'default_commit');
      await tx.execute(sql`set local lock_timeout='5s'`); await tx.execute(sql`set local statement_timeout='8s'`);
      // 1. Resolve an eligible House creative BEFORE writing serve/evidence (PLAN-0061 P0)
      let activeHouseCreative = CRIMFIG_HOUSE_CREATIVE;
      let chosenHouseCreativeId: string | null = null;
      let chosenHouseCreativeVersion = 1;
      let houseTextSize: ReturnType<typeof textAdSize> = textAdSize(null, params.format, params.containerWidth);

      {
        const dbHouseCreatives = await tx
          .select()
          .from(adsHouseCreatives)
          .where(
            and(
              eq(adsHouseCreatives.isActive, true),
              eq(adsHouseCreatives.isArchived, false)
            )
          )
          .orderBy(desc(adsHouseCreatives.priority))
          .for('share');

        if (dbHouseCreatives && dbHouseCreatives.length > 0) {
          // PLAN-0067: Size-aware House creative matching considering slot allowed preset policy
          const candidateCreatives = dbHouseCreatives.filter(c =>
            (params.format === 'general' ? adTypeOpen(c.adType) : this.allowedAdTypes(params.format).includes(c.adType as any)) &&
            (params.format === 'general' || c.format === params.format || c.format === 'any') &&
            (c.adType === 'text' || (c.adType === 'image' && !!c.imageUrl) || (c.adType === 'video' && !!c.videoUrl))
          );

          // If slot has specific allowed presets, prefer creative matching one of them
          let preferred = candidateCreatives[0];
          if (params.slotId) {
            const [slotRecord] = await tx
              .select({
                presetPolicy: adstationSlots.presetPolicy,
                allowedPresetIds: adstationSlots.allowedPresetIds,
                width: adstationSlots.width,
                height: adstationSlots.height,
                allowedAdTypes: adstationSlots.allowedAdTypes,
              })
              .from(adstationSlots)
              .where(eq(adstationSlots.id, params.slotId))
              .limit(1);

            houseTextSize = textAdSize(slotRecord, params.format, params.containerWidth);
            if (params.format === 'general') {
              const allowed = resolveSlotCreativeTypes(slotRecord?.allowedAdTypes);
              preferred = candidateCreatives.find(candidate => {
                if (!allowed.types.includes(candidate.adType as 'text' | 'image' | 'video')) return false;
                if (candidate.adType === 'text') return houseTextSize !== null;
                if (candidate.adType !== 'image') return true;
                const preset = APPROVED_IMAGE_AD_PRESETS.find(item => item.id === candidate.targetPreset);
                const width = candidate.renditionWidth ?? candidate.width;
                const height = candidate.renditionHeight ?? candidate.height;
                if (!preset || width !== preset.width || height !== preset.height) return false;
                if (params.containerWidth != null && preset.width > params.containerWidth) return false;
                if (slotRecord?.width != null && preset.width > slotRecord.width) return false;
                if (slotRecord?.height != null && preset.height > slotRecord.height) return false;
                if (slotRecord?.allowedPresetIds == null) return true;
                try {
                  const ids: unknown = JSON.parse(slotRecord.allowedPresetIds);
                  if (!Array.isArray(ids)) return false;
                  if (ids.length === 0) return true;
                  return ids.includes(preset.id);
                } catch {
                  return false;
                }
              })!;
            } else {
              // Text and video need the owner's choice. Pictures always carry on.
              const chosen = resolveSlotCreativeTypes(slotRecord?.allowedAdTypes).types;
              const fitting = candidateCreatives.filter(c => c.adType === 'image' || chosen.includes(c.adType as AdCreativeType));
              preferred = fitting[0];
              if (slotRecord?.allowedPresetIds) try {
                const allowed: string[] = JSON.parse(slotRecord.allowedPresetIds);
                const matchingPreset = fitting.find(c => c.targetPreset && allowed.includes(c.targetPreset));
                if (matchingPreset) {
                  preferred = matchingPreset;
                }
              } catch {
                // fallback to default candidate
              }
            }
          }

          if (!preferred) return null;
          if (preferred) {
            chosenHouseCreativeId = preferred.id;
            chosenHouseCreativeVersion = preferred.version || 1;
            activeHouseCreative = {
              campaignId: HOUSE_CAMPAIGN_UUID,
              creativeId: preferred.id,
              adType: (preferred.adType as 'image' | 'text' | 'video') || 'image',
              format: (params.format === 'general' ? preferred.targetPreset : preferred.format) || 'banner',
              headline: preferred.headline,
              bodyText: preferred.bodyText,
              ctaText: preferred.ctaText || 'Start Advertising',
              imageUrl: preferred.imageUrl || null,
              videoUrl: preferred.videoUrl || null,
              posterUrl: preferred.posterUrl || null,
              width: (preferred.adType === 'text' && houseTextSize?.width) || preferred.renditionWidth || preferred.width || 300,
              height: (preferred.adType === 'text' && houseTextSize?.height) || preferred.renditionHeight || preferred.height || 250,
              durationSeconds: null,
              destinationUrl: resolveSafeHouseDestinationUrl(preferred.destinationUrl),
            };
          }
        }
        else return null;
      }


      let houseRewardContext: any = null;
      if (params.slotId) {
        const [supply] = await tx.select({ slot: adstationSlots, site: adsPromoterWebsites, promoter: adsPromoters }).from(adstationSlots)
          .innerJoin(adsPromoterWebsites, eq(adsPromoterWebsites.id, adstationSlots.websiteId)).innerJoin(adsPromoters, eq(adsPromoters.id, adstationSlots.promoterId)).where(eq(adstationSlots.id, params.slotId)).for('share').limit(1);
        if (!supply || supply.promoter.id !== params.promoterId || supply.site.id !== params.websiteId || supply.site.promoterId !== params.promoterId || !supply.slot.isActive || !['testing', 'installation_pending', 'active'].includes(supply.slot.lifecycleStatus) || !supply.site.isActive || supply.site.isSuspended || supply.site.verificationStatus !== 'verified' || !supply.site.verificationExpiresAt || !['testing', 'pending_approval', 'approved'].includes(supply.site.policyStatus) || !supply.promoter.isActive || supply.promoter.isSuspended) throw new ForbiddenException('Ad delivery is unavailable');
        const [owner] = await tx.select({ status: schema.users.status }).from(schema.users).where(eq(schema.users.id, supply.promoter.userId)).for('share').limit(1);
        if (owner?.status !== 'ACTIVE') throw new ForbiddenException('Ad delivery is unavailable');
        const controls = await tx.execute(sql`SELECT 1 FROM ads_traffic_controls WHERE is_active AND (expires_at IS NULL OR expires_at>now()) AND ((target_scope='slot' AND target_id=${params.slotId}) OR(target_scope='website' AND target_id=${params.websiteId}) OR(target_scope='promoter' AND target_id=${params.promoterId})) LIMIT 1`);
        if (controls.rows.length) { params.inventoryClass = 'shadow'; params.deliveryMode = 'shadow'; params.trafficRiskStatus = 'suspicious'; }
        let rewardPolicy: any = null;
        let houseSwitchEnabled = true;
        try {
          const sw = await tx.execute(sql`SELECT enabled FROM program_feature_switches WHERE key='house_cfig_earning' LIMIT 1`);
          if ((sw.rows ?? sw)[0]?.enabled !== undefined) houseSwitchEnabled = Boolean((sw.rows ?? sw)[0].enabled);
        } catch { }
        if (houseProgramRequested(process.env, houseSwitchEnabled)) {
          const result = await tx.execute(sql`SELECT id,terms FROM cfig_policies WHERE approved_at IS NOT NULL AND (terms->>'effectiveFrom')::timestamptz<=clock_timestamp() ORDER BY (terms->>'effectiveFrom')::timestamptz DESC,id DESC LIMIT 1`);
          rewardPolicy = result.rows[0] ?? null;
        }
        houseRewardContext = {
          websitePolicy: supply.site.policyStatus, websitePolicyRevision: supply.site.policyRevision,
          ownershipStatus: supply.site.verificationStatus, ownershipValidAtServe: true, ownershipExpiresAt: supply.site.verificationExpiresAt.toISOString(),
          promoterUserId: supply.promoter.userId, slotPolicyRevision: supply.slot.policyRevision,
          programAuthorized: !!rewardPolicy, policyId: rewardPolicy?.id ?? null, policyDigest: rewardPolicy ? adDigest(rewardPolicy.terms) : null
        };

      }
      const [decision] = await tx.insert(adsAuctionDecisions).values({
        requestId: params.requestId,
        promoterId: params.promoterId,
        websiteId: params.websiteId,
        slotId: params.slotId,
        slotTagId: params.slotTagId,
        inventoryClass: params.inventoryClass,
        deliveryMode: params.deliveryMode,
        trafficRiskStatus: params.trafficRiskStatus,
        financialEligibility: 'invalid',
        policyVersion: DEFAULT_AUCTION_POLICY_VERSION,
        bidderGroupingMode: 'advertiser',
        tieSeed,
        candidateCount: params.candidateCount ?? 0,
        eligibleGroupCount: 0,
        evaluatedCandidates: params.evaluatedCandidates ?? [],
        excludedCandidates: exclusions,
        winnerCampaignId: null,
        winnerCreativeId: null,
        runnerUpCampaignId: null,
        pricingModel: 'cpm',
        clearingPriceMicros: 0,
        billingPriceNanos: 0n,
        recordHash,
      })
        .returning({ id: adsAuctionDecisions.id });
      if (!decision?.id) throw new Error('House decision could not be recorded');
      const decisionId = decision.id;
      const houseIssuedAt = new Date();
      const [serve] = await tx.insert(adsServes).values({
        servedAt: houseIssuedAt,
        placementId: params.placementId,
        campaignId: null,
        creativeId: null,
        houseCreativeId: chosenHouseCreativeId,
        houseCreativeVersion: chosenHouseCreativeVersion,
        houseDestinationUrl: activeHouseCreative.destinationUrl,
        promoterId: params.promoterId,
        slotHandle: params.slotTagId,
        requestId: params.requestId,
        websiteId: params.websiteId,
        slotId: params.slotId,
        inventoryClass: params.inventoryClass,
        deliveryMode: params.deliveryMode,
        trafficRiskStatus: params.trafficRiskStatus,
        financialEligibility: 'invalid',
        auctionDecisionId: decisionId,
        policyVersion: DEFAULT_AUCTION_POLICY_VERSION,
        clearingPriceMicros: 0,
        pricingVersion: 2,
        billingPriceNanos: 0n,
        pricingModel: 'cpm',
        ipHash,
        userAgentHash: params.userAgent
          ? this.tokenService.hashIp(params.userAgent)
          : null,
        geoCountry: params.clientGeo?.country || null,
        geoRegion: params.clientGeo?.region || null,
        deviceType: params.clientGeo?.device || null,
        contentSnapshot: {
          houseRewardContext,
          destinationUrl: activeHouseCreative.destinationUrl,
          adType: activeHouseCreative.adType,
          headline: activeHouseCreative.headline,
          imageUrl: activeHouseCreative.imageUrl,
          houseCreativeId: chosenHouseCreativeId,
        },
      })
        .returning({ id: adsServes.id });
      if (!serve?.id) throw new Error('House serve could not be recorded');
      await tx.update(adsAuctionDecisions).set({ serveId: serve.id }).where(eq(adsAuctionDecisions.id, decisionId));
      if (!this.evidence) throw new Error('Durable decision recording is unavailable');
      await this.evidence.append(params.requestId, {
        version: 1,
        stage: 'issued',
        houseRewardContext, serverServedAt: houseIssuedAt.toISOString(),
        serveId: serve.id,
        inventoryClass: params.inventoryClass,
        deliveryMode: params.deliveryMode,
        slotId: params.slotId,
        websiteId: params.websiteId,
        decisionId,
        houseCreativeId: chosenHouseCreativeId,
        parentOpportunityId: params.parentOpportunityId ?? null,
        runtimeVersion: DELIVERY_RUNTIME.version,
        decision: stableAdValue(decisionDraft)
      }, tx);
      if (params.serveBefore) requireDeliveryTime(params.serveBefore, 'default_commit');
      return { serveId: serve.id, decisionId, activeHouseCreative };
    });

    if (!issued) return null;
    const { serveId, decisionId, activeHouseCreative } = issued;
    const tokenPlacementId = params.placementId || HOUSE_PLACEMENT_UUID;
    const impToken = this.tokenService.generateToken({
      servedId: serveId,
      placementId: tokenPlacementId,
      campaignId: HOUSE_CAMPAIGN_UUID,
      creativeId: activeHouseCreative.creativeId,
      promoterId: params.promoterId,
      ipHash,
    });

    const baseUrl = this.publicBaseUrl();
    const clickUrl = `${baseUrl}/api/v1/delivery/go/${impToken}?pid=${params.promoterId}`;

    return {
      adType: activeHouseCreative.adType,
      format: params.format === 'general' ? activeHouseCreative.format : params.format || activeHouseCreative.format,
      headline: activeHouseCreative.headline,
      bodyText: activeHouseCreative.bodyText,
      ctaText: activeHouseCreative.ctaText,
      ...(activeHouseCreative.adType === 'text' ? { siteName: adSiteName(activeHouseCreative.destinationUrl) } : {}),
      imageUrl: activeHouseCreative.imageUrl,
      videoUrl: activeHouseCreative.videoUrl,
      posterUrl: activeHouseCreative.posterUrl,
      width: activeHouseCreative.width,
      height: activeHouseCreative.height,
      durationSeconds: null,
      // A shadow serve shows a House ad and must look like any other House ad.
      isHouseAd: true,
      ratingEligible: true,
      impToken,
      clickUrl,
    };
  }

  /**
   * Serve creative asset and log audit ping (`GET /api/v1/delivery/ad/:placementToken`).
   * Enforces:
   * - Supply Admission (`G01`, `G03`): Rejects unknown or unverified/suspended slots/sites,
   *   validates domain match against registered website domain, and ignores client `mode`/`fill` overrides.
   * - Zero-Charge House Ad & Shadow Serving (`G04`, `A19`, `A20`): Serves CrimFig House Ad when
   *   website/slot is in `testing`, when traffic risk is suspicious/high_risk, or when no paid campaign fills.
   * - Unlimited Candidate Evaluation & Tamper-Evident Decision Audit (`G02`, `PLAN-0049`):
   *   Evaluates all eligible active campaigns (no `.limit(20)` truncation) and records an immutable decision snapshot.
   */
  async getAdForPlacement(
    token: string,
    clientIp?: string,
    userAgent?: string,
    referrerDomain?: string,
    _ignoredClientMode?: string,
    _ignoredClientFill?: boolean,
    clientGeo?: {
      country?: string;
      region?: string;
      city?: string;
      device?: string;
    },
    requestHeaders?: { origin?: string; referer?: string; measurementConsent?: boolean; consentState?: 'granted' | 'denied' | 'unknown'; transportRequestId?: string; privacyControl?: boolean; continuityProof?: string; containerWidth?: number },
  ) {
    const hintedWidth = requestHeaders?.containerWidth;
    const containerWidth = typeof hintedWidth === 'number' && Number.isSafeInteger(hintedWidth)
      && hintedWidth > 0 && hintedWidth <= 3840 ? hintedWidth : undefined;
    this.tokenService.assertConfigured();
    const requestId = crypto.randomUUID();
    const serverDeadline = Date.now() + DELIVERY_RUNTIME.serverMs;
    let canonicalSlot: any = null, canonicalWebsite: any = null, canonicalPromoter: any = null;
    let paidReadiness: ReturnType<typeof paidDeliveryReadiness> | undefined;
    let directFallback: NonNullable<Awaited<ReturnType<DeliveryService['serveDirectAd']>>>['ad'] | undefined;
    try {
      const isSlotCatalog = token.startsWith('cf_slot_');

      // Reject unowned shared catalog slot IDs (`cf_slot_0001`..`cf_slot_0010`) on public delivery (`G01`)
      if (isSlotCatalog) {
        throw new ForbiddenException(
          'Shared slot catalog handles cannot serve ads directly. Register and verify your website in AdStation to create a canonical slot tag.',
        );
      }

      // 1. Check if token is a canonical AdStation slot (`adstation_slots.slotTagId`)


      if (token.startsWith('cf-slot-')) {
        const [slotRow] = await this.db
          .select({
            slot: adstationSlots,
            website: adsPromoterWebsites,
            promoter: adsPromoters,
          })
          .from(adstationSlots)
          .innerJoin(
            adsPromoterWebsites,
            eq(adstationSlots.websiteId, adsPromoterWebsites.id),
          )
          .innerJoin(
            adsPromoters,
            eq(adstationSlots.promoterId, adsPromoters.id),
          )
          .where(eq(adstationSlots.slotTagId, token))
          .limit(1);

        if (!slotRow) {
          throw new NotFoundException('Ad slot not found');
        }

        canonicalSlot = slotRow.slot;
        canonicalWebsite = slotRow.website;
        canonicalPromoter = slotRow.promoter;

        // Supply admission gates (`G01`):
        if (
          !canonicalPromoter.isActive ||
          canonicalPromoter.isSuspended ||
          !canonicalWebsite.isActive ||
          canonicalWebsite.isSuspended ||
          canonicalWebsite.verificationStatus !== 'verified' || !canonicalWebsite.verificationExpiresAt ||
          canonicalWebsite.policyStatus === 'unverified' ||
          canonicalWebsite.policyStatus === 'rejected' ||
          canonicalWebsite.policyStatus === 'suspended'
        ) {
          throw new ForbiddenException(
            'This website is not verified or eligible for ad delivery.',
          );
        }

        if (
          !canonicalSlot.isActive ||
          ['paused', 'suspended', 'disabled', 'draft'].includes(
            canonicalSlot.lifecycleStatus,
          )
        ) {
          throw new ForbiddenException(
            `Ad slot "${canonicalSlot.slotTagId}" is currently ${canonicalSlot.lifecycleStatus}.`,
          );
        }

        const directCapable = canShowDirectAds(canonicalSlot.slotType);
        const directReadiness = directCapable ? evaluateDirectSlotReadiness(canonicalSlot, canonicalWebsite) : null;
        if (canonicalSlot.slotType === 'direct') {
          const readiness = directReadiness!;
          if (canonicalSlot.retiredAt || !readiness.liveEligible) {
            throw new ForbiddenException(
              `Direct Ad Slot "${canonicalSlot.slotTagId}" is not eligible for live delivery: ${readiness.blockerReasons.join(' ')}`,
            );
          }
        }

        // Enforce domain match against Origin / Referer / domain query parameter
        const headerHost =
          extractHostnameFromHeader(requestHeaders?.origin) ||
          extractHostnameFromHeader(requestHeaders?.referer) ||
          extractHostnameFromHeader(referrerDomain);

        if (
          !headerHost ||
          !domainMatchesRegisteredSite(canonicalWebsite.domain, headerHost)
        ) {
          throw new ForbiddenException(
            `Domain mismatch: slot "${canonicalSlot.slotTagId}" is bound exclusively to https://${canonicalWebsite.domain}.`,
          );
        }

        this.verification?.requestWebsiteRenewal(canonicalWebsite);
        if (canonicalSlot.slotType === 'direct' && !this.adstation) return null;

        // Update website heartbeat timestamp
        await this.db
          .update(adsPromoterWebsites)
          .set({ embedPingLastAt: new Date() })
          .where(eq(adsPromoterWebsites.id, canonicalWebsite.id));

        const controls = await this.db.execute(sql`SELECT action FROM ads_traffic_controls WHERE is_active AND (expires_at IS NULL OR expires_at>now()) AND
        ((target_scope='slot' AND target_id=${canonicalSlot.id}) OR(target_scope='website' AND target_id=${canonicalWebsite.id}) OR(target_scope='promoter' AND target_id=${canonicalPromoter.id}))`);
        const restricted = controls.rows.length > 0;
        // Evaluate supply-time traffic risk for shadow-serving protection
        const recentViews = clientIp
          ? await recentVisitorViews(this.db, this.fraudRules.computeKeyedIpHash(clientIp).keyedIpHash, canonicalWebsite.id)
          : 0;
        const riskAssessment = this.fraudRules.assessSupplyRequestRisk({
          slotTagId: canonicalSlot.slotTagId,
          clientIp,
          userAgent,
          originOrRefererHost: headerHost,
          registeredDomain: canonicalWebsite.domain,
          trustScore: Math.min(
            canonicalPromoter.trustScore ?? 70,
            canonicalWebsite.trustScore ?? 70,
          ),
          recentViews,
        });

        // A busy shared IP address stops paid Network ads, not a sponsor's own ad.
        const trafficBlocked = restricted ||
          (riskAssessment.trafficRiskStatus !== 'normal' && riskAssessment.reasonCode !== 'IP_RATE_IMP');
        if (canonicalSlot.slotType === 'direct' && trafficBlocked) return null;
        if (directCapable && !trafficBlocked) {
          const websiteSlots = await this.db.select().from(adstationSlots)
            .where(eq(adstationSlots.websiteId, canonicalWebsite.id));
          const mode = resolveNetworkDeliveryMode(canonicalSlot, canonicalWebsite, websiteSlots);
          const directAllowed = Boolean(this.adstation) && mode !== 'full' && canonicalSlot.lifecycleStatus === 'active' &&
            !canonicalSlot.retiredAt && directReadiness!.liveEligible;
          // A failed sponsor lookup must not stop Network ads.
          const direct = !directAllowed ? null : await withinDeliveryBudget(
            this.serveDirectAd(canonicalSlot, canonicalPromoter, containerWidth, clientIp, showsPoliticalAds(canonicalSlot, canonicalWebsite)),
            Math.min(serverDeadline, Date.now() + DELIVERY_RUNTIME.candidateMs),
            'direct_candidate_fetch',
          ).catch((error: unknown) => {
            this.logger.warn(`Sponsor ad lookup failed for slot ${canonicalSlot!.id}: ${error instanceof Error ? error.name : 'UNKNOWN'}`);
            return null;
          });
          directFallback = direct?.ad;
          const bucket = Math.floor(parseInt(requestId.slice(0, 8), 16) / 0x100000000 * 100);
          if (!shouldTryNetwork(mode, Boolean(direct), direct?.behindPace ?? false, bucket)) return directFallback ?? null;
        }

        // Evaluate pre-auction gates explicitly (PLAN-0087)
        paidReadiness = paidDeliveryReadiness(await paidAdsSwitchedOn(this.db));
        let earlyFallbackReason: string | null = null;
        const earlyFallbackStage = 'supply_admission';

        if (canonicalSlot.lifecycleStatus === 'testing') {
          earlyFallbackReason = 'SLOT_TESTING_MODE';
        } else if (canonicalSlot.lifecycleStatus === 'installation_pending') {
          earlyFallbackReason = 'SLOT_INSTALLATION_PENDING';
        } else if (directCapable && canonicalSlot.installationStatus !== 'verified') {
          // Billing refuses unverified supply. A House ad lets the owner prove the installation.
          earlyFallbackReason = 'SLOT_INSTALLATION_PENDING';
        } else if (canonicalWebsite.policyStatus === 'testing' || canonicalWebsite.policyStatus === 'pending_approval') {
          earlyFallbackReason = 'WEBSITE_POLICY_NOT_APPROVED';
        } else if (!paidReadiness.ready) {
          earlyFallbackReason = paidReadiness.reason;
        } else if (restricted) {
          earlyFallbackReason = 'TRAFFIC_CONTROL_RESTRICTION';
        } else if (riskAssessment.trafficRiskStatus !== 'normal') {
          earlyFallbackReason = 'TRAFFIC_RISK_' + String(riskAssessment.trafficRiskStatus).toUpperCase();
        }

        if (earlyFallbackReason) {
          if (directFallback) return directFallback;
          const isShadowRisk = restricted || riskAssessment.trafficRiskStatus !== 'normal';
          return this.serveHouseOrShadowAd({
            containerWidth,
            consentState: requestHeaders?.consentState,
            serveBefore: serverDeadline,
            requestId,
            slotTagId: canonicalSlot.slotTagId,
            slotId: canonicalSlot.id,
            websiteId: canonicalWebsite.id,
            promoterId: canonicalPromoter.id,
            placementId: null,
            format: canonicalSlot.format || 'banner',
            inventoryClass: isShadowRisk ? 'shadow' : 'house',
            deliveryMode: isShadowRisk ? 'shadow' : 'normal',
            trafficRiskStatus: riskAssessment.trafficRiskStatus,
            fallbackReasonCode: earlyFallbackReason,
            terminationStage: earlyFallbackStage,
            candidateEvaluationStatus: 'not_evaluated',
            excludedCandidates: [{
              reasonCode: earlyFallbackReason,
              stage: earlyFallbackStage,
              admission: {
                slotLifecycle: canonicalSlot.lifecycleStatus,
                websitePolicy: canonicalWebsite.policyStatus,
                paidReady: paidReadiness.ready,
                paidReadinessReason: paidReadiness.reason,
                trafficRestricted: restricted,
                trafficRisk: riskAssessment.trafficRiskStatus,
                consentState: requestHeaders?.consentState ?? 'unknown',
                measurementConsent: requestHeaders?.measurementConsent ?? null,
              },
            }],
            clientIp,
            userAgent,
            referrerDomain: headerHost,
            clientGeo: {
              country: clientGeo?.country,
              region: clientGeo?.region,
              device: clientGeo?.device || this.deviceFromUserAgent(userAgent),
            },
          });
        }
      }

      // Legacy routes must obey the same release gate; a token cannot bypass the
      // missing distributed reservation authority by selecting a different path.
      paidReadiness ??= paidDeliveryReadiness(await paidAdsSwitchedOn(this.db));
      if (!paidReadiness.ready) throw new ForbiddenException('Paid ad delivery is not available. Verified canonical slots can serve CRIMFIG default ads.');

      // 2. Legacy / Share-Link Placement lookup (`ads_placements.placementToken`)
      let placement: any = null;
      if (!canonicalSlot) {
        const [foundPlacement] = await this.db
          .select({
            id: adsPlacements.id,
            promoterId: adsPlacements.promoterId,
            imageMaxBytes: adsPlacements.imageMaxBytes,
            campaignId: adsPlacements.campaignId,
            creativeId: adsPlacements.creativeId,
            websiteId: adsPlacements.websiteId,
            status: adsPlacements.status,
            campaignStatus: adsCampaigns.status,
            campaignModeration: adsCampaigns.moderationStatus,
            contentRevision: adsCampaigns.contentRevision,
            currentSubmissionId: adsCampaigns.currentSubmissionId,
            approvedSubmissionId: adsCampaigns.approvedSubmissionId,
            approvedRevision: adsCampaigns.approvedRevision,
            submissionIntentId: adsCampaigns.submissionIntentId,
            creativeReview: adsCreatives.reviewStatus,
            creativeStatus: adsCreatives.status,
            campaignSchedule: adsCampaigns.schedule,
            stackSchedule: adsCreativeStacks.schedule,
            campaignGeoMode: adsCampaigns.geoMode,
            stackGeoMode: adsCreativeStacks.geoMode,
            adStackId: adsCreatives.adStackId,
            targetHours: adsCampaigns.targetHours,
            stackTargetHours: adsCreativeStacks.targetHours,
            targetCountries: adsCampaigns.targetCountries,
            targetStates: adsCampaigns.targetStates,
            targetDevices: adsCampaigns.targetDevices,
            stackTargetDevices: adsCreativeStacks.targetDevices,
            remainingBudget: adsCampaigns.remainingBudgetUsdCents,
            headline: adsCreatives.headline,
            bodyText: adsCreatives.bodyText,
            ctaText: adsCreatives.ctaText,
            imageUrl: adsCreatives.imageUrl,
            preparation: adsMediaAssets.preparation,
            imageBytes: adsMediaAssets.bytes,
            sizePolicy: adsCreatives.sizePolicy, creativePresetIds: adsCreatives.allowedPresetIds,
            videoUrl: adsCreatives.videoUrl,
            posterUrl: adsCreatives.posterUrl,
            adType: adsCreatives.adType,
            adFormat: adsCreatives.adFormat,
            width: adsCreatives.width,
            height: adsCreatives.height,
            durationSeconds: adsMediaAssets.durationSeconds,
            destinationUrl: adsCreatives.destinationUrl,
          })
          .from(adsPlacements)
          .innerJoin(adsCampaigns, eq(adsPlacements.campaignId, adsCampaigns.id))
          .innerJoin(adsCreatives, eq(adsPlacements.creativeId, adsCreatives.id))
          .leftJoin(
            adsCreativeStacks,
            eq(adsCreatives.adStackId, adsCreativeStacks.id),
          )
          .leftJoin(
            adsMediaAssets,
            eq(adsCreatives.mediaAssetId, adsMediaAssets.id),
          )
          // Share links have no choice for the publisher, so political ads never show there.
          .where(and(eq(adsPlacements.placementToken, token), sql`${adsCreatives.politicalLabel} IS DISTINCT FROM 'political'`))
          .limit(1);

        placement = foundPlacement;

        if (!placement) {
          throw new NotFoundException(
            'Ad placement unavailable or budget exhausted',
          );
        }

        if (
          placement.status !== 'active' ||
          placement.campaignStatus !== 'active' ||
          placement.remainingBudget <= 0
        ) {
          throw new NotFoundException(
            'Ad placement unavailable or budget exhausted',
          );
        }

        // If placement is bound to a website, verify website status and domain match (`G01`)
        if (placement.websiteId) {
          const [site] = await this.db
            .select()
            .from(adsPromoterWebsites)
            .where(eq(adsPromoterWebsites.id, placement.websiteId))
            .limit(1);

          if (
            !site ||
            !site.isActive ||
            site.isSuspended ||
            site.verificationStatus !== 'verified'
          ) {
            throw new ForbiddenException(
              'Publisher website is not verified or active for ad delivery',
            );
          }

          const headerHost =
            extractHostnameFromHeader(requestHeaders?.origin) ||
            extractHostnameFromHeader(requestHeaders?.referer) ||
            extractHostnameFromHeader(referrerDomain);

          if (
            headerHost &&
            !domainMatchesRegisteredSite(site.domain, headerHost)
          ) {
            throw new ForbiddenException(
              `Domain mismatch for placement on ${site.domain}`,
            );
          }

          if (headerHost) this.verification?.requestWebsiteRenewal(site);
          await this.db
            .update(adsPromoterWebsites)
            .set({ embedPingLastAt: new Date() })
            .where(eq(adsPromoterWebsites.id, placement.websiteId));
        }
      }

      // Complete bounded candidate snapshot: exceeding capacity yields no-fill, never an auction over an arbitrary prefix.
      const candidateDeadline = Math.min(serverDeadline, Date.now() + DELIVERY_RUNTIME.candidateMs);
      const activeCandidates = await withinDeliveryBudget(this.db
        .select({
          campaignId: adsCampaigns.id,
          creativeId: adsCreatives.id,
          ownerId: adsCampaigns.advertiserId,
          category: adsCampaigns.category,
          startsAt: adsCampaigns.startsAt,
          endsAt: adsCampaigns.endsAt,
          frequencyCapPerDay: adsCampaigns.frequencyCapPerDay,
          headline: adsCreatives.headline,
          bodyText: adsCreatives.bodyText,
          ctaText: adsCreatives.ctaText,
          imageUrl: adsCreatives.imageUrl,
          preparation: adsMediaAssets.preparation,
          imageBytes: adsMediaAssets.bytes,
          sizePolicy: adsCreatives.sizePolicy, creativePresetIds: adsCreatives.allowedPresetIds,
          videoUrl: adsCreatives.videoUrl,
          posterUrl: adsCreatives.posterUrl,
          adType: adsCreatives.adType,
          width: adsCreatives.width,
          height: adsCreatives.height,
          durationSeconds: adsMediaAssets.durationSeconds,
          destinationUrl: adsCreatives.destinationUrl,
          pricingModel: adsCampaigns.pricingModel,
          pricingVersion: adsCampaigns.pricingVersion,
          contentRevision: adsCampaigns.contentRevision,
          currentSubmissionId: adsCampaigns.currentSubmissionId,
          costPerImpressionUsdCents: adsCampaigns.costPerImpressionUsdCents,
          costPerClickUsdCents: adsCampaigns.costPerClickUsdCents,
          remainingBudgetUsdCents: adsCampaigns.remainingBudgetUsdCents,
          hourlyPacingUsdCents: adsCampaigns.hourlyPacingUsdCents,
          targetCountries: adsCampaigns.targetCountries,
          targetStates: adsCampaigns.targetStates,
          targetDevices: adsCampaigns.targetDevices,
          targetHours: adsCampaigns.targetHours,
          campaignSchedule: adsCampaigns.schedule,
          campaignGeoMode: adsCampaigns.geoMode,
          adStackId: adsCreatives.adStackId,
          creativeStatus: adsCreatives.status,
          creativeModerationStatus: adsCreatives.reviewStatus,
          stackArchived: adsCreativeStacks.archived,
          stackGeoMode: adsCreativeStacks.geoMode,
          stackTargetDevices: adsCreativeStacks.targetDevices,
          stackTargetHours: adsCreativeStacks.targetHours,
          stackSchedule: adsCreativeStacks.schedule,
          format: adsCreatives.adFormat,
        })
        .from(adsCampaigns)
        .innerJoin(adsCreatives, eq(adsCampaigns.id, adsCreatives.campaignId))
        .innerJoin(
          adsCreativeStacks,
          eq(adsCreatives.adStackId, adsCreativeStacks.id),
        )
        .leftJoin(
          adsMediaAssets,
          eq(adsCreatives.mediaAssetId, adsMediaAssets.id),
        )
        .where(
          and(
            eq(adsCampaigns.status, 'active'),
            eq(adsCampaigns.isBonusDelivery, false),
            eq(adsCampaigns.pricingVersion, 2),
            eq(adsCampaigns.moderationStatus, 'approved'),
            sql`${adsCampaigns.currentSubmissionId} = ${adsCampaigns.approvedSubmissionId}`,
            sql`${adsCampaigns.contentRevision} = ${adsCampaigns.approvedRevision}`,
            sql`${adsCampaigns.submissionIntentId} IS NULL`,
            eq(adsCreatives.status, 'active'),
            eq(adsCreatives.reviewStatus, 'approved'),
            sql`${adsCampaigns.remainingBudgetUsdCents} > 0`,
            canonicalSlot && canonicalWebsite && canonicalPromoter
              ? networkAdAllowed(showsPoliticalAds(canonicalSlot, canonicalWebsite), canonicalPromoter.id)
              : sql`${adsCreatives.politicalLabel} IS DISTINCT FROM 'political'`,
          ),
        ).limit(2001), candidateDeadline, 'candidate_fetch');
      if (activeCandidates.length > 2000) throw new Error('CANDIDATE_CAPACITY_EXCEEDED');

      const formattedCandidates = activeCandidates.map((c) => ({
        ...c,
        pricingModel: (c.pricingModel || 'cpm') as 'cpm' | 'cpc',
      }));

      const requestedHandle = canonicalSlot
        ? canonicalSlot.slotTagId
        : this.requestedPlacementHandle(token, false);
      const slotTypePolicy = canonicalSlot
        ? resolveSlotCreativeTypes(canonicalSlot.allowedAdTypes)
        : null;
      const paidTypes = await this.paidAdTypes();
      const allowedTypes = new Set((slotTypePolicy?.types ?? this.allowedAdTypes(requestedHandle)).filter(type => paidTypes.includes(type)));

      if (
        placement &&
        !allowedTypes.has(
          (placement.adType || 'text') as 'text' | 'image' | 'video',
        )
      ) {
        throw new NotFoundException(
          'This placement does not support the creative type.',
        );
      }

      const resolvedDevice = (clientGeo?.device ||
        this.deviceFromUserAgent(userAgent)) as
        | 'desktop'
        | 'android'
        | 'ios'
        | 'tablet'
        | undefined;

      const preAuctionExclusions: DeliveryEvaluation['preAuctionExclusions'] = [];
      const eligibleCandidates = await withinDeliveryBudget(this.filterEligibleCandidates(
        formattedCandidates,
        {
          ...clientGeo,
          device: resolvedDevice,
        },
        preAuctionExclusions,
      ), candidateDeadline, 'candidate_targeting');

      const requestedLayout = canonicalSlot
        ? canonicalSlot.format || 'banner'
        : requestedHandle.startsWith('banner_')
          ? 'banner'
          : 'card';
      const imageCap = Math.min(
        placement?.imageMaxBytes ?? 250000,
        requestedLayout === 'banner' ? 100000 : 300000,
      );

      const compatibleCandidates = eligibleCandidates.filter((candidate: any) => {
        const reject = (reasonCode: string) => {
          preAuctionExclusions.push({ campaignId: candidate.campaignId, creativeId: candidate.creativeId, reasonCode, stage: 'creative_compatibility' });
          return false;
        };
        if (!allowedTypes.has(candidate.adType || 'text')) return reject('CREATIVE_TYPE_NOT_ALLOWED');
        if (requestedLayout !== 'general' && candidate.format !== requestedLayout && !(canonicalSlot && candidate.adType === 'text') && (canonicalSlot || candidate.adType !== 'video'))
          return reject('CREATIVE_FORMAT_MISMATCH');
        if (candidate.adType === 'text') {
          const size = textAdSize(canonicalSlot, requestedLayout, containerWidth);
          if (!size) return reject('CREATIVE_SIZE_POLICY_MISMATCH');
          candidate.renderPresetId = size.presetId;
          candidate.width = size.width;
          candidate.height = size.height;
        }
        if (candidate.adType === 'image') {
          const measuredSlot = canonicalSlot?.format === 'general' && containerWidth !== undefined
            ? { ...canonicalSlot, width: Math.min(canonicalSlot.width ?? containerWidth, containerWidth) } : canonicalSlot;
          const sizingSlot = intersectCreativeSlotSizes(measuredSlot ?? { allowedPresetIds: JSON.stringify(APPROVED_IMAGE_AD_PRESETS.filter(preset => requestedLayout === 'banner' ? preset.ratioDecimal >= 3 : preset.ratioDecimal < 3).map(preset => preset.id)) }, candidate.sizePolicy, candidate.creativePresetIds);
          if (!sizingSlot) return reject('CREATIVE_SIZE_POLICY_MISMATCH');
          const general = requestedLayout === 'general' && canonicalSlot
            ? selectGeneralSlotImage(candidate.preparation?.renditions ?? [{
              url: candidate.imageUrl, bytes: candidate.imageBytes, width: candidate.width, height: candidate.height,
            }], sizingSlot)
            : null;
          const restricted = candidate.sizePolicy === 'single' || candidate.sizePolicy === 'selected';
          const rendition = requestedLayout === 'general' ? general
            : restricted ? selectGeneralSlotImage((candidate.preparation?.renditions ?? [{ url: candidate.imageUrl, bytes: candidate.imageBytes, width: candidate.width, height: candidate.height }]).filter((image: any) => image.bytes <= imageCap), sizingSlot)
              : selectImageRendition(candidate, requestedLayout, imageCap);
          if (general) candidate.renderPresetId = general.presetId;
          if (!rendition) return reject('CREATIVE_RENDITION_INCOMPATIBLE');
          candidate.imageUrl = rendition.url;
          candidate.width = rendition.width;
          candidate.height = rendition.height;
        }
        return true;
      });

      const allowedCategories = canonicalWebsite?.allowedCategories
        ? this.parseStringArray(canonicalWebsite.allowedCategories)
        : canonicalPromoter?.allowedCategories
          ? this.parseStringArray(canonicalPromoter.allowedCategories)
          : undefined;

      const deliveryEvaluation: DeliveryEvaluation = {
        device: resolvedDevice ?? null,
        deviceSource: clientGeo?.device ? 'request_context' : resolvedDevice ? 'user_agent' : 'unknown',
        auctionPolicyVersion: AUCTION_RULES.version,
        counts: {
          discovered: formattedCandidates.length, targetingEligible: eligibleCandidates.length,
          creativeCompatible: compatibleCandidates.length, auctionEntered: compatibleCandidates.length, eligibleGroups: 0
        },
        preAuctionExclusions: preAuctionExclusions.slice(0, 100),
        omittedPreAuctionExclusions: Math.max(0, preAuctionExclusions.length - 100),
      };
      const auctionExclusions: ExcludedCandidateAudit[] = [];
      const auctionDeadline = Math.min(serverDeadline, Date.now() + DELIVERY_RUNTIME.auctionMs);
      requireDeliveryTime(auctionDeadline, 'auction');
      const auctionResult = this.auctionEngine.resolveAuction(
        compatibleCandidates,
        {
          slotHandle: requestedHandle,
          requestId,
          policyVersion: AUCTION_RULES.version,
          bidderGroupingMode: AUCTION_RULES.bidderGrouping,
          promoterAllowedCategories:
            allowedCategories && allowedCategories.length > 0
              ? allowedCategories
              : undefined,
          clientIp,
          clientDevice: resolvedDevice,
          clientGeoCountry: clientGeo?.country,
          clientGeoRegion: clientGeo?.region,
          clientGeoCity: clientGeo?.city,
          deliveryEvaluation,
        },
        null,
        auctionExclusions,
      );

      requireDeliveryTime(auctionDeadline, 'auction');
      // If canonical slot has no eligible paid campaign winner, fall back cleanly to zero-charge CrimFig House Ad (`G04`)
      if (!auctionResult && canonicalSlot) {
        let fallbackReasonCode = 'AUCTION_NO_WINNER';
        let terminationStage = 'auction';

        if (formattedCandidates.length === 0) {
          fallbackReasonCode = 'NO_PAID_CANDIDATES';
          terminationStage = 'candidate_discovery';
        } else if (eligibleCandidates.length === 0) {
          fallbackReasonCode = 'TARGETING_CRITERIA_MISMATCH';
          terminationStage = 'targeting_schedule';
        } else if (compatibleCandidates.length === 0) {
          fallbackReasonCode = 'CREATIVE_RENDITION_INCOMPATIBLE';
          terminationStage = 'creative_compatibility';
        }

        // PLAN-0154 Option B: Fill eligible unsold inventory with approved bonus-credit campaigns
        // ONLY when bonus_ad_delivery switch is ON, Promotional Ad Reserve has cash backing,
        // and promoter/website owner is NOT the campaign advertiser (anti-self-dealing).
        const bonusServed = await this.tryServeBonusPromoOnUnsoldSlot({
          requestId,
          slot: canonicalSlot,
          website: canonicalWebsite,
          promoter: canonicalPromoter,
          allowedTypes,
          resolvedDevice,
          clientGeo,
          clientIp: clientIp ?? '0.0.0.0',
          userAgent,
        });
        if (bonusServed) return bonusServed;
        if (directFallback) return directFallback;

        return this.serveHouseOrShadowAd({
          containerWidth,
          consentState: requestHeaders?.consentState,
          serveBefore: serverDeadline,
          requestId,
          slotTagId: canonicalSlot.slotTagId,
          slotId: canonicalSlot.id,
          websiteId: canonicalWebsite.id,
          promoterId: canonicalPromoter.id,
          placementId: null,
          format: canonicalSlot.format || 'banner',
          inventoryClass: 'house',
          deliveryMode: 'normal',
          trafficRiskStatus: 'normal',
          fallbackReasonCode,
          terminationStage,
          candidateEvaluationStatus: 'evaluated',
          candidateCount: formattedCandidates.length,
          excludedCandidates: [{ reasonCode: fallbackReasonCode, stage: terminationStage, count: formattedCandidates.length, deliveryEvaluation },
          ...preAuctionExclusions, ...auctionExclusions.map(item => ({ ...item, stage: 'auction' }))],
          clientIp,
          userAgent,
          referrerDomain,
          clientGeo: {
            country: clientGeo?.country,
            region: clientGeo?.region,
            device: resolvedDevice,
          },
        });
      }

      if (!auctionResult && !placement) {
        throw new NotFoundException('No eligible ad creative available');
      }

      if (!auctionResult && placement) {
        if (
          !currentApproval({
            ...placement,
            moderationStatus: placement.campaignModeration,
          }) ||
          placement.creativeReview !== 'approved' ||
          placement.creativeStatus !== 'active'
        )
          throw new NotFoundException(
            'This creative is not approved for delivery.',
          );
        const direct = await this.filterEligibleCandidates([placement], {
          ...clientGeo,
          device: resolvedDevice,
        });
        if (!direct.length || !scheduleMatches(direct[0].schedule, new Date()))
          throw new NotFoundException(
            'This placement is outside its effective schedule or targeting.',
          );
      }

      const winningCreative = auctionResult ? auctionResult.winner : placement!;
      if (
        (winningCreative as any).adType === 'image' &&
        winningCreative === placement
      ) {
        const restricted = (winningCreative as any).sizePolicy === 'single' || (winningCreative as any).sizePolicy === 'selected';
        const restriction = intersectCreativeSlotSizes({ allowedPresetIds: null }, (winningCreative as any).sizePolicy, (winningCreative as any).creativePresetIds);
        const rendition = restricted
          ? restriction && selectGeneralSlotImage(((winningCreative as any).preparation?.renditions ?? [{ url: winningCreative.imageUrl, width: (winningCreative as any).width, height: (winningCreative as any).height, bytes: (winningCreative as any).imageBytes }]).filter((image: any) => image.bytes <= Math.min((placement as any).imageMaxBytes ?? 250000, 300000)), restriction)
          : selectImageRendition(
            winningCreative,
            (winningCreative as any).adFormat || 'card',
            Math.min((placement as any).imageMaxBytes ?? 250000, 300000),
          );
        if (!rendition)
          throw new NotFoundException(
            'No compatible image rendition for this placement.',
          );
        winningCreative.imageUrl = rendition.url;
        (winningCreative as any).width = rendition.width;
        (winningCreative as any).height = rendition.height;
      }

      // Never trust client mode/fill parameters to zero out paid campaign prices (`G03`)
      const clearingPriceMicros = auctionResult
        ? auctionResult.clearingPriceMicros
        : 0;
      const billingPriceNanos = BigInt(auctionResult?.billingPriceNanos || 0);
      const finalCampaignId = auctionResult
        ? auctionResult.winner.campaignId
        : placement!.campaignId;
      const finalCreativeId = auctionResult
        ? auctionResult.winner.creativeId
        : placement!.creativeId;
      const promoterId = canonicalPromoter
        ? canonicalPromoter.id
        : placement!.promoterId;
      const placementId = placement ? placement.id : HOUSE_PLACEMENT_UUID;
      const ipHash = this.tokenService.hashIp(clientIp);

      if (!canonicalSlot || !canonicalWebsite || !this.opportunities || !auctionResult) throw new ForbiddenException('Paid delivery requires canonical funded inventory');
      let serve: { id: string };
      let billingStage: 'billing_reserve' | 'billing_issue' = 'billing_reserve';
      const handoffStartedAt = Date.now();
      let reserveAttempted = false;
      let reserveConfirmedAt: number | undefined;
      try {
        const cpcVisitorKey = auctionResult.winner.pricingModel === 'cpc' && requestHeaders?.origin
          && requestHeaders.origin.startsWith('https://')
          && domainMatchesRegisteredSite(canonicalWebsite.domain, extractHostnameFromHeader(requestHeaders.origin) || '')
          ? cpcVisitorContinuity(requestHeaders, requestHeaders.origin, finalCampaignId, {
            origin: process.env.ADS_CPC_CONTINUITY_PUBLISHER_ORIGIN,
            issuerSecret: process.env.ADS_CPC_CONTINUITY_ISSUER_SECRET,
            continuitySecret: process.env.ADS_CPC_CONTINUITY_HASH_SECRET,
          })
          : undefined;
        const viewer = this.fraudRules.computeKeyedIpHash(clientIp).keyedIpHash;
        requireDeliveryTime(serverDeadline, 'reserve');
        reserveAttempted = true;
        const receipt = await this.opportunities.reserve({
          serveBefore: new Date(serverDeadline).toISOString(), opportunityId: requestId, campaignId: finalCampaignId, creativeId: finalCreativeId,
          submissionId: (winningCreative as any).currentSubmissionId, contentRevision: (winningCreative as any).contentRevision,
          promoterId, websiteId: canonicalWebsite.id, slotId: canonicalSlot.id, policyVersion: AUCTION_RULES.version,
          priceNanos: billingPriceNanos.toString(), clearingPriceMicros, visitorKey: viewer, cpcVisitorKey, ipHash, selectedImageUrl: winningCreative.imageUrl ?? undefined,
          decision: stableAdValue({ ...auctionResult.decisionSnapshot, consentState: requestHeaders?.consentState ?? "unknown" })
        });
        billingStage = 'billing_issue';
        reserveConfirmedAt = Date.now();
        const issued = await this.opportunities.issue(receipt); serve = { id: issued.serveId };
      } catch (error) {
        // Unknown remote outcomes retain their existing opportunity for reconciliation. Never locally release an issued token.
        const upstreamStatus = error instanceof OpportunityHttpError ? error.upstreamStatus : error instanceof ConflictException ? 409 : null;
        const rejectionReasons: Record<number, string> = {
          400: 'BILLING_REQUEST_INVALID',
          401: 'BILLING_AUTHORIZATION_REJECTED',
          403: 'BILLING_AUTHORIZATION_REJECTED',
          409: 'BILLING_OPPORTUNITY_CONFLICT',
        };
        const rejection = upstreamStatus === null ? undefined : rejectionReasons[upstreamStatus];
        const reasonCode = error instanceof DeliveryDeadlineError ? 'DELIVERY_DEADLINE_EXCEEDED' :
          (error instanceof OpportunityConflictError ? error.reasonCode : undefined) ?? rejection ?? 'BILLING_OUTCOME_UNCONFIRMED';
        const capacityDetails = error instanceof OpportunityConflictError ? error.capacityDetails : undefined;
        const attemptOutcome = rejection ? 'rejected' : 'unconfirmed';
        if (directFallback) return directFallback;
        return this.serveHouseOrShadowAd({
          containerWidth, consentState: requestHeaders?.consentState, serveBefore: serverDeadline, parentOpportunityId: requestId, requestId: crypto.randomUUID(), slotTagId: canonicalSlot.slotTagId, slotId: canonicalSlot.id, websiteId: canonicalWebsite.id,
          promoterId, placementId: null, format: canonicalSlot.format || 'banner', inventoryClass: 'house', deliveryMode: 'normal', trafficRiskStatus: 'normal',
          candidateCount: auctionResult.decisionSnapshot.candidateCount,
          excludedCandidates: [{
            reasonCode, stage: billingStage, campaignId: finalCampaignId, creativeId: finalCreativeId,
            ...(capacityDetails ? { capacityDetails } : {}),
            deliveryEvaluation: auctionResult.decisionSnapshot.evaluatedCandidates?.[0]?.deliveryEvaluation ?? deliveryEvaluation,
            parentOpportunityId: requestId,
            transportRequestId: requestHeaders?.transportRequestId ?? null,
            creativeCompatibility: {
              stackId: winningCreative.adStackId ?? null,
              format: winningCreative.format ?? null,
              type: winningCreative.adType ?? null,
              status: winningCreative.creativeStatus ?? null,
              approval: winningCreative.creativeModerationStatus ?? null,
              stackArchived: winningCreative.stackArchived ?? null,
              slotId: canonicalSlot.id,
              slotFormat: canonicalSlot.format,
              allowedTypeSource: slotTypePolicy?.source ?? null,
              allowedTypes: slotTypePolicy?.types ?? [],
              submissionId: winningCreative.currentSubmissionId ?? null,
              contentRevision: winningCreative.contentRevision ?? null,
            },
            billingHandoff: {
              reserve: reserveConfirmedAt !== undefined ? 'confirmed' : reserveAttempted ? attemptOutcome : 'not_attempted',
              issue: reserveConfirmedAt !== undefined ? attemptOutcome : 'not_attempted',
              elapsedMs: Date.now() - handoffStartedAt,
            },
            upstreamStatus
          }],
          clientIp, userAgent, referrerDomain: canonicalWebsite.domain, clientGeo
        });
      }

      // Generate cryptographic signed impression token binding this serve
      const impToken = this.tokenService.generateToken({
        servedId: serve.id,
        placementId,
        campaignId: finalCampaignId,
        creativeId: finalCreativeId,
        promoterId,
        ipHash,
      });

      const { keyedIpHash, keyId } = this.fraudRules.computeKeyedIpHash(clientIp);

      // Record provisional impression telemetry (payable settlement requires validated viewable_impression or click)
      if (placement) {
        await this.db.insert(adsInteractions).values({
          placementId: placement.id,
          promoterId,
          serveId: serve.id,
          websiteId: canonicalWebsite?.id || placement.websiteId || null,
          slotId: canonicalSlot?.id || null,
          type: 'impression',
          source:
            canonicalSlot || placement.websiteId ? 'embed' : 'share_link',
          // PLAN-0066: trusted (proxy-verified) IP is stored and used for decisions.
          actorIp: clientIp || null,
          userAgent,
          referrer: referrerDomain,
          isValid: true,
          assessmentStatus: 'provisional',
          ivtCategory: 'unclassified',
          financialEligibility: 'pending',
          keyedIpHash,
          keyId,
        });
      }

      const baseUrl = this.publicBaseUrl();
      const clickUrl = `${baseUrl}/api/v1/delivery/go/${impToken}?pid=${promoterId}`;

      const adType = ((winningCreative as any).adType ||
        ((winningCreative as any).videoUrl
          ? 'video'
          : (winningCreative as any).imageUrl
            ? 'image'
            : 'text')) as 'text' | 'image' | 'video';

      return {
        adType,
        format:
          (winningCreative as any).renderPresetId ||
          (winningCreative as any).adFormat ||
          (winningCreative as any).format ||
          'card',
        headline: winningCreative.headline,
        bodyText: winningCreative.bodyText,
        ctaText: winningCreative.ctaText,
        ...(adType === 'text' ? { siteName: adSiteName((winningCreative as any).destinationUrl) } : {}),
        imageUrl: this.absoluteMediaUrl(winningCreative.imageUrl),
        videoUrl: this.absoluteMediaUrl((winningCreative as any).videoUrl),
        posterUrl: this.absoluteMediaUrl((winningCreative as any).posterUrl),
        width: (winningCreative as any).width || null,
        height: (winningCreative as any).height || null,
        durationSeconds: (winningCreative as any).durationSeconds || null,
        isHouseAd: false,
        ratingEligible: true,
        impToken,
        clickUrl,
      };
    } catch (error) {
      if (this.evidence) await this.evidence.append(requestId, { version: 1, stage: 'no_fill', reasonCode: 'REQUEST_NOT_SERVED', errorCategory: error instanceof Error ? error.name : 'UNKNOWN', runtimeVersion: DELIVERY_RUNTIME.version, elapsedMs: DELIVERY_RUNTIME.serverMs - (serverDeadline - Date.now()), slotHandleHash: adDigest(token), consentState: requestHeaders?.consentState ?? 'unknown', serverReceivedAt: new Date() });
      if (error instanceof DeliveryDeadlineError && ['candidate_fetch', 'candidate_targeting', 'auction'].includes(error.stage) && canonicalSlot && Date.now() < serverDeadline) {
        if (directFallback) return directFallback;
        return this.serveHouseOrShadowAd({
          containerWidth, consentState: requestHeaders?.consentState, serveBefore: serverDeadline, parentOpportunityId: requestId, requestId: crypto.randomUUID(), slotTagId: canonicalSlot.slotTagId, slotId: canonicalSlot.id, websiteId: canonicalWebsite.id,
          promoterId: canonicalPromoter.id, placementId: null, format: canonicalSlot.format || 'banner', inventoryClass: 'house', deliveryMode: 'normal', trafficRiskStatus: 'normal', fallbackReasonCode: 'DELIVERY_DEADLINE_EXCEEDED', terminationStage: error.stage, candidateEvaluationStatus: 'failed', clientIp, userAgent, referrerDomain, clientGeo
        });
      }
      throw error;
    }
  }

  /**
   * Handle click redirect from share link or embed card (`GET /api/v1/delivery/go/:placementToken`).
   * Supports zero-charge House/Shadow Ad clicks (`G11`) without requiring campaign budget,
   * while enforcing active state, budget, and GIVT/SIVT validation on paid campaign clicks.
   */
  async handleClick(
    token: string,
    clientIp?: string,
    userAgent?: string,
    referrer?: string,
  ) {
    if (token.startsWith('direct_')) {
      const destination = await this.recordDirectInteraction(token, 'click', clientIp, userAgent);
      if (!destination) throw new NotFoundException('Direct ad is unavailable');
      return destination;
    }
    let placementId: string | undefined;
    let serveId: string | undefined;
    let campaignId: string | undefined;
    let creativeId: string | undefined;
    let promoterId: string | undefined;
    let destinationUrl: string | undefined;

    // 1. Try to decode as cryptographically signed impression token (resilient to mobile proxy IP drift)
    const strictTokenPayload = this.tokenService.verifyToken(token, clientIp);
    const tokenPayload =
      strictTokenPayload ||
      this.tokenService.verifyToken(token, clientIp, { allowIpMismatch: true });

    const housePayload = tokenPayload?.campaignId === HOUSE_CAMPAIGN_UUID
      ? tokenPayload
      : this.tokenService.verifyToken(token, clientIp, { allowIpMismatch: true, allowExpired: true });

    if (housePayload?.campaignId === HOUSE_CAMPAIGN_UUID) {
      try {
        const bound = await this.boundServe(housePayload, true);
        if (bound) {
          if (Date.now() - housePayload.timestamp <= 15 * 60 * 1000) {
            try {
              await this.logInteraction({ impToken: token, type: 'click', source: 'embed', clientIp, userAgent, referrer });
            } catch { this.logger.warn('House click telemetry could not be recorded'); }
          }
          const [serve] = await this.db.select({ destination: adsServes.houseDestinationUrl }).from(adsServes)
            .where(eq(adsServes.id, housePayload.servedId)).limit(1);
          const destination = parseHouseDestination(serve?.destination);
          if (destination) return destination;
        }
        const [creative] = await this.db.select({ destination: adsHouseCreatives.destinationUrl }).from(adsHouseCreatives)
          .where(eq(adsHouseCreatives.id, housePayload.creativeId)).limit(1);
        return resolveSafeHouseDestinationUrl(creative?.destination);
      } catch {
        this.logger.warn('House click destination recovery used the default');
        return defaultHouseDestination();
      }
    }
    if (!tokenPayload && isHouseCampaignTokenPayload(token)) return defaultHouseDestination();

    if (tokenPayload && !(await this.boundServe(tokenPayload))) {
      throw new NotFoundException(
        'Click attribution does not match its ad serve',
      );
    }
    if (!tokenPayload && token.startsWith('imp_'))
      throw new NotFoundException('Click token invalid or expired');

    if (tokenPayload) {
      serveId = tokenPayload.servedId;
      placementId = tokenPayload.placementId;
      campaignId = tokenPayload.campaignId;
      creativeId = tokenPayload.creativeId;
      promoterId = tokenPayload.promoterId;

      const [issued] = await this.db.select().from(adsServes).where(eq(adsServes.id, serveId!)).limit(1);
      const render = issued?.contentSnapshot as any;
      if (render?.destinationUrl) destinationUrl = render.destinationUrl;
    } else {
      // 2. Fallback to legacy placementToken lookup
      const [placement] = await this.db
        .select({
          id: adsPlacements.id,
          promoterId: adsPlacements.promoterId,
          campaignId: adsPlacements.campaignId,
          creativeId: adsPlacements.creativeId,
          campaignStatus: adsCampaigns.status,
          remainingBudget: adsCampaigns.remainingBudgetUsdCents,
          destinationUrl: adsCreatives.destinationUrl,
        })
        .from(adsPlacements)
        .innerJoin(adsCampaigns, eq(adsPlacements.campaignId, adsCampaigns.id))
        .innerJoin(adsCreatives, eq(adsPlacements.creativeId, adsCreatives.id))
        .where(eq(adsPlacements.placementToken, token))
        .limit(1);

      if (placement) {
        placementId = placement.id;
        campaignId = placement.campaignId;
        creativeId = placement.creativeId;
        promoterId = placement.promoterId;
        destinationUrl = placement.destinationUrl;
      }
    }

    if (!placementId || !campaignId || !destinationUrl) {
      throw new NotFoundException(
        'Placement or click token invalid or expired',
      );
    }

    // Verify campaign is active with budget
    const [campaign] = await this.db
      .select({
        status: adsCampaigns.status,
        moderationStatus: adsCampaigns.moderationStatus,
        contentRevision: adsCampaigns.contentRevision,
        currentSubmissionId: adsCampaigns.currentSubmissionId,
        approvedSubmissionId: adsCampaigns.approvedSubmissionId,
        approvedRevision: adsCampaigns.approvedRevision,
        submissionIntentId: adsCampaigns.submissionIntentId,
        remainingBudget: adsCampaigns.remainingBudgetUsdCents,
        conversionTrackingEnabled: adsCampaigns.conversionTrackingEnabled,
      })
      .from(adsCampaigns)
      .where(eq(adsCampaigns.id, campaignId))
      .limit(1);

    if (
      !campaign ||
      (tokenPayload ? campaign.status === 'suspended' : campaign.status !== 'active' || !currentApproval(campaign) || campaign.remainingBudget <= 0)
    ) {
      throw new NotFoundException('Campaign inactive or budget exhausted');
    }

    // logInteraction owns the stateful fraud assessment. Running validateClick here
    // first consumes the dedupe key and rejects the very same click as DUP_CLICK.
    // Record click interaction telemetry with validation & GIVT/SIVT status for batch settlement
    if (!tokenPayload) throw new NotFoundException('Signed click attribution is required');
    const attemptId = crypto.randomUUID();
    const clickId = 'clk_' + Date.now().toString(36) + '_' + attemptId.replace(/-/g, '');
    const receivedAt = new Date();
    const expiresAt = new Date(receivedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    const recovery: RedirectEvidence | undefined = strictTokenPayload ? {
      binding: strictTokenPayload,
      receivedAt: receivedAt.toISOString(),
      validation: this.fraudRules.validateClick({
        placementId: strictTokenPayload.placementId, serveId, clientIp, userAgent,
        tokenTimestampMs: strictTokenPayload.timestamp,
      }),
      network: this.fraudRules.computeKeyedIpHash(clientIp),
    } : undefined;

    try {
      await this.db.insert(schema.adsClicks).values({
        id: attemptId,
        clickId,
        serveId,
        recordingReason: strictTokenPayload ? 'RECORDING_UNCONFIRMED' : 'IP_BINDING_MISMATCH',
        campaignId,
        promoterId: promoterId || null,
        clickedAt: receivedAt,
        recovery,
        expiresAt,
      });

      if (strictTokenPayload) {
        const interaction = await this.logInteraction({
          eventId: attemptId, impToken: token, type: 'click', source: 'share_link',
          clientIp, userAgent, referrer,
        }, recovery);
        await this.db.update(schema.adsClicks).set({
          interactionId: interaction?.id ?? null,
          recordingReason: interaction ? null : 'EVENT_NOT_RECORDED',
          recovery: null,
        }).where(eq(schema.adsClicks.id, attemptId));
      }
    } catch {
      this.logger.warn('Click recording or receipt linkage could not be confirmed');
    }

    if (!campaign.conversionTrackingEnabled) return destinationUrl;
    // The ID goes before any #section, or neither the page nor tracking could read it.
    const [page, ...section] = destinationUrl.split('#');
    const separator = page.includes('?') ? '&' : '?';
    return [`${page}${separator}cf_click=${clickId}`, ...section].join('#');
  }

  /**
   * Ultra-fast non-blocking execution audit logging for embed runs
   */
  async logAuditPing(params: {
    placementToken?: string;
    domain?: string;
    bundleId?: string;
    clientIp?: string;
    userAgent?: string;
    referrer?: string;
  }) {
    let placementId: string | undefined;
    let promoterId: string | undefined;
    let websiteId: string | undefined;
    let appId: string | undefined;

    if (params.placementToken) {
      const [placement] = await this.db
        .select({
          id: adsPlacements.id,
          promoterId: adsPlacements.promoterId,
          websiteId: adsPlacements.websiteId,
          appId: adsPlacements.appId,
        })
        .from(adsPlacements)
        .where(eq(adsPlacements.placementToken, params.placementToken))
        .limit(1);

      if (placement) {
        placementId = placement.id;
        promoterId = placement.promoterId;
        websiteId = placement.websiteId || undefined;
        appId = placement.appId || undefined;
      }
    }

    await this.db.insert(adsEmbedRunAudits).values({
      placementId,
      promoterId,
      websiteId,
      appId,
      domain: params.domain ? params.domain.toLowerCase().trim() : null,
      bundleId: params.bundleId ? params.bundleId.trim() : null,
      ipAddress: params.clientIp,
      userAgent: params.userAgent,
      referrer: params.referrer,
      runTimestamp: new Date(),
      isProcessed: false,
    });
  }

  /**
   * Fast-path tracking for user engagement, render receipts, and verified viewability events (`G07`).
   * Persists `visibleRatio`, `durationMs`, `assessmentStatus`, `ivtCategory`, `financialEligibility`,
   * and keyed IP hash while enforcing zero financial eligibility on House/Shadow serves.
   */
  // Recovery consumes server-side evidence saved only after strict token verification.
  async recoverRedirectAttempt(attemptId: string) {
    const [receipt] = await this.db.select().from(schema.adsClicks)
      .where(eq(schema.adsClicks.id, attemptId)).limit(1);
    if (!receipt?.recovery || receipt.interactionId || receipt.recordingReason !== 'RECORDING_UNCONFIRMED') return false;
    const recovery = receipt.recovery as RedirectEvidence;
    if (receipt.expiresAt <= new Date() || recovery.receivedAt !== receipt.clickedAt.toISOString() ||
      recovery.binding.servedId !== receipt.serveId || recovery.binding.campaignId !== receipt.campaignId ||
      recovery.binding.promoterId !== receipt.promoterId) return false;
    const event = await this.logInteraction({ type: 'click', source: 'share_link', eventId: attemptId }, recovery);
    await this.db.update(schema.adsClicks).set({
      interactionId: event?.id ?? null, recovery: null,
      recordingReason: event ? null : 'EVENT_NOT_RECORDED',
    }).where(eq(schema.adsClicks.id, attemptId));
    return Boolean(event);
  }

  async recordAdvertRating(params: {
    impToken: string;
    rating: 'love' | 'like' | 'dislike';
    eventId?: string;
    occurredAt?: string;
  }) {
    if (!['love', 'like', 'dislike'].includes(params.rating)) {
      throw new BadRequestException('Unsupported advert rating');
    }
    // Ratings use the signed serve identity without paid interaction restrictions.
    const payload = this.tokenService.verifyToken(params.impToken, undefined, {
      allowIpMismatch: true,
      allowExpired: true,
    });
    if (!payload) throw new BadRequestException('Invalid advert rating token');
    const [serve] = await this.db.select({ id: adsServes.id }).from(adsServes)
      .where(eq(adsServes.id, payload.servedId)).limit(1);
    if (!serve) {
      throw new NotFoundException('Advert serve not found');
    }

    const values = {
      rating: params.rating,
      eventId: params.eventId ?? crypto.randomUUID(),
      occurredAt: params.occurredAt ? new Date(params.occurredAt) : null,
      updatedAt: new Date(),
    };
    const [saved] = await this.db.insert(adsServeRatings)
      .values({ serveId: serve.id, ...values })
      .onConflictDoUpdate({
        target: adsServeRatings.serveId,
        set: values,
        setWhere: sql`${adsServeRatings.eventId} <> ${values.eventId}::uuid`,
      })
      .returning();
    return saved;
  }

  async logInteraction(params: {
    placementToken?: string;
    impToken?: string;
    type:
    | 'hover'
    | 'touch'
    | 'render'
    | 'impression'
    | 'viewable_impression'
    | 'click'
    | 'reels_view'
    | 'video_q25'
    | 'video_q50'
    | 'video_q75'
    | 'video_complete';
    source?: string;
    clientIp?: string;
    claimedIp?: string | null;
    claims?: { pageViewId?: string; slotInstanceId?: string; opportunityId?: string; sdkInitId?: string; instanceIndex?: number; instancesDetected?: number };
    userAgent?: string;
    referrer?: string;
    /** Site the visitor came from, as reported by the ad script. Never proof of anything on its own. */
    pageReferrerOrigin?: string;
    visibleRatio?: number;
    durationSeconds?: number;
    eventId?: string; occurredAt?: string;
  }, recovery?: RedirectEvidence) {
    if (params.impToken?.startsWith('direct_')) {
      if (params.type === 'impression') await this.recordDirectInteraction(params.impToken, 'impression', params.clientIp, params.userAgent);
      if (params.type === 'viewable_impression' && (params.visibleRatio ?? 0) >= 0.5 && (params.durationSeconds ?? 0) >= 1) {
        await this.recordDirectInteraction(params.impToken, 'viewable_impression', params.clientIp, params.userAgent);
      }
      return;
    }
    let placementId: string | undefined;
    let promoterId: string | undefined;
    let serveId: string | undefined;
    let websiteId: string | null = null;
    let slotId: string | null = null;
    let isHouseOrShadowServe = false;
    let isBonusPromoServe = false;
    let bonusServeRecord: any = null;
    let signedPayload: ImpressionTokenPayload | undefined;

    // 1. If signed impToken is provided, decode cryptographic payload
    if (params.impToken || recovery) {
      let payload = recovery?.binding ?? this.tokenService.verifyToken(params.impToken!, params.clientIp);
      if (!payload && params.type === 'click') {
        const houseCandidate = this.tokenService.verifyToken(params.impToken!, params.clientIp, { allowIpMismatch: true });
        if (houseCandidate?.campaignId === HOUSE_CAMPAIGN_UUID) payload = houseCandidate;
      }
      if (!payload) return;

      isHouseOrShadowServe =
        payload.campaignId === HOUSE_CAMPAIGN_UUID;

      if (!(await this.boundServe(payload, isHouseOrShadowServe))) return;

      signedPayload = payload;
      placementId = payload.placementId;
      promoterId = payload.promoterId;
      serveId = payload.servedId;

      const [serveRecord] = await this.db
        .select()
        .from(adsServes)
        .where(eq(adsServes.id, payload.servedId))
        .limit(1);

      if (serveRecord) {
        bonusServeRecord = serveRecord;
        websiteId = serveRecord.websiteId || null;
        slotId = serveRecord.slotId || null;
        if (serveRecord.inventoryClass === 'bonus_promo') {
          isBonusPromoServe = true;
        } else if (
          serveRecord.inventoryClass === 'house' ||
          serveRecord.inventoryClass === 'shadow' ||
          serveRecord.deliveryMode === 'shadow'
        ) {
          isHouseOrShadowServe = true;
        }
      }
    }

    // 2. Fallback to placementToken lookup if not resolved from impToken
    if (!placementId && params.placementToken) {
      const [placement] = await this.db
        .select({
          id: adsPlacements.id,
          promoterId: adsPlacements.promoterId,
          websiteId: adsPlacements.websiteId,
        })
        .from(adsPlacements)
        .where(eq(adsPlacements.placementToken, params.placementToken))
        .limit(1);

      if (placement) {
        placementId = placement.id;
        promoterId = placement.promoterId;
        websiteId = placement.websiteId || null;
      }
    }

    if (!placementId) {
      return;
    }

    // Evaluate GIVT/SIVT & viewability thresholds
    let isValid = true;
    let invalidReason: string | null = null;
    let ivtCategory: 'unclassified' | 'GIVT' | 'SIVT' = 'unclassified';
    let assessmentStatus:
      | 'provisional'
      | 'validated'
      | 'suspicious'
      | 'invalidated'
      | 'unknown' = 'provisional';
    let financialEligibility:
      | 'pending'
      | 'eligible'
      | 'quarantined'
      | 'invalid' = 'pending';

    if (
      params.type === 'impression' ||
      params.type === 'viewable_impression' ||
      params.type === 'render'
    ) {
      let minDuration = 1;
      if (params.type === 'viewable_impression' && signedPayload && !isHouseOrShadowServe) {
        const [issued] = await this.db.select({ snapshot: adsServes.contentSnapshot }).from(adsServes).where(eq(adsServes.id, signedPayload.servedId)).limit(1);
        const snapshot = issued?.snapshot as any;
        const creative = snapshot ? { adType: snapshot.adType, format: snapshot.adFormat } : null;
        if (!creative) {
          isValid = false;
          invalidReason = 'VIEWABILITY_THRESHOLD';
          ivtCategory = 'GIVT';
          assessmentStatus = 'invalidated';
          financialEligibility = 'invalid';
        } else {
          minDuration =
            creative.adType === 'video' || creative.format === 'video' ? 2 : 1;
        }
      }

      if (isValid) {
        const validation = this.fraudRules.validateImpression({
          placementId,
          serveId,
          clientIp: params.clientIp,
          userAgent: params.userAgent,
          referrer: params.referrer,
          visibleRatio: params.visibleRatio,
          durationSeconds: params.durationSeconds,
          minDurationSeconds: minDuration,
          isViewableEvent: params.type === 'viewable_impression',
          eventType: params.type as any,
        });
        isValid = validation.isValid;
        invalidReason = validation.reasonCode || null;
        ivtCategory = validation.ivtCategory;
        assessmentStatus = validation.assessmentStatus;
        financialEligibility = validation.financialEligibility;
      }
    } else if (params.type === 'click') {
      const validation = recovery?.validation ?? this.fraudRules.validateClick({
        placementId,
        serveId,
        clientIp: params.clientIp,
        userAgent: params.userAgent,
        tokenTimestampMs: signedPayload?.timestamp,
      });
      isValid = validation.isValid;
      invalidReason = validation.reasonCode || null;
      ivtCategory = validation.ivtCategory;
      assessmentStatus = validation.assessmentStatus;
      financialEligibility = validation.financialEligibility;
    }

    // House and Shadow serves are permanently non-payable (`financialEligibility = 'invalid'`)
    if (isHouseOrShadowServe) {
      financialEligibility = 'invalid';
    }

    const { keyedIpHash, keyId } = recovery?.network ?? this.fraudRules.computeKeyedIpHash(
      params.clientIp,
    );
    const durationMs =
      typeof params.durationSeconds === 'number' &&
        Number.isFinite(params.durationSeconds)
        ? Math.round(params.durationSeconds * 1000)
        : null;
    const visibleRatioStr =
      typeof params.visibleRatio === 'number' &&
        Number.isFinite(params.visibleRatio)
        ? params.visibleRatio.toFixed(4)
        : null;

    if (placementId === HOUSE_PLACEMENT_UUID && !slotId) {
      // Do not fail on foreign key constraint if HOUSE_PLACEMENT_UUID is not seeded in ads_placements
      return;
    }

    if (!this.evidence) throw new Error('Durable evidence collection is unavailable');
    const rawId = crypto.randomUUID(), clientEventId = params.eventId ?? crypto.randomUUID();
    let safeReferrer: string | null = null; try { if (params.referrer) { const url = new URL(params.referrer); safeReferrer = url.origin; } } catch { safeReferrer = null; }
    const recorded = await this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout='5s'`); await tx.execute(sql`set local statement_timeout='8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ad-event:${clientEventId}`},0))`);
      if (signedPayload && !isHouseOrShadowServe) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ads-escrow:${signedPayload.campaignId}`},0))`);
      }
      const [existing] = await tx.select().from(adsInteractions).where(eq(adsInteractions.eventId, clientEventId)).limit(1);
      if (existing) { assertEventReplay(existing, { ...params.claims, serveId, type: params.type, source: params.source || 'embed' }); return existing; }
      // Serialize every event for a serve before resolving its browser identity.
      // This also protects first claims arriving concurrently on different stages.
      if (serveId) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ad-serve-binding:${serveId}`},0))`);
        const observations = await tx.select({
          pageViewId: sql<string>`max(${adsInteractions.pageViewId}::text)`,
          slotInstanceId: sql<string>`max(${adsInteractions.slotInstanceId}::text)`,
          opportunityId: sql<string>`max(${adsInteractions.opportunityId}::text)`,
          sdkInitId: sql<string>`max(${adsInteractions.sdkInitId}::text)`
        }).from(adsInteractions).where(eq(adsInteractions.serveId, serveId));
        for (const prior of observations) assertInstanceBinding(prior, params.claims ?? {});
      }
      // PLAN-0066 F2: durable once-per-serve stages (survives restarts/replicas; legacy beacons without eventId cannot duplicate).
      if (serveId && ['render', 'impression', 'viewable_impression'].includes(params.type)) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ad-serve-stage:${serveId}:${params.type}`},0))`);
        const [stage] = await tx.select().from(adsInteractions).where(and(eq(adsInteractions.serveId, serveId), eq(adsInteractions.type, params.type as any))).limit(1);
        if (stage) return stage;
      }
      if (serveId && signedPayload && !isHouseOrShadowServe && params.type === 'click' && isValid) {
        const [prior] = await tx.select({ id: adsInteractions.id }).from(adsInteractions)
          .where(and(eq(adsInteractions.serveId, serveId), eq(adsInteractions.type, 'click'),
            eq(adsInteractions.verificationVersion, 2), eq(adsInteractions.isValid, true))).limit(1);
        if (prior) {
          isValid = false;
          invalidReason = 'DUP_CLICK';
          ivtCategory = 'GIVT';
          assessmentStatus = 'invalidated';
          financialEligibility = 'invalid';
        }
      }
      const occurredAt = recovery ? new Date(recovery.receivedAt) : new Date();
      if (isValid && !isHouseOrShadowServe && ['click', 'render', 'impression', 'viewable_impression'].includes(params.type)) {
        const limitReason = await visitorLimitReason(tx, {
          type: params.type as 'click' | 'render' | 'impression' | 'viewable_impression',
          keyedIpHash, websiteId, occurredAt,
          placementId: placementId === HOUSE_PLACEMENT_UUID ? null : placementId!,
          paidClickCampaignId: bonusServeRecord?.pricingModel === 'cpc' ? bonusServeRecord.campaignId : null,
        });
        if (limitReason) {
          isValid = false;
          invalidReason = limitReason;
          ivtCategory = limitReason === 'DUP_CLICK' ? 'GIVT' : 'SIVT';
          assessmentStatus = 'invalidated';
          financialEligibility = 'invalid';
        }
      }
      const claims = params.claims ?? {};
      const source = params.pageReferrerOrigin === undefined ? null : buildThreeReferrerSignals({ initialPageReferrer: params.pageReferrerOrigin });
      const [event] = await tx.insert(adsInteractions).values({
        id: rawId, eventId: clientEventId, createdAt: occurredAt,
        placementId: placementId === HOUSE_PLACEMENT_UUID ? null : placementId,
        promoterId: promoterId || placementId,
        serveId,
        websiteId,
        slotId,
        type: params.type,
        source: params.source || 'embed',
        actorIp: params.clientIp ? params.clientIp.slice(0, 45) : null, claimedIp: params.claimedIp ? params.claimedIp.slice(0, 45) : null,
        pageViewId: claims.pageViewId ?? null, slotInstanceId: claims.slotInstanceId ?? null, opportunityId: claims.opportunityId ?? null,
        sdkInitId: claims.sdkInitId ?? null, instanceIndex: claims.instanceIndex ?? null, instancesDetected: claims.instancesDetected ?? null,
        userAgent: params.userAgent?.slice(0, 512),
        referrer: safeReferrer,
        initialPageReferrerOrigin: source?.initialPageReferrerOrigin ?? null,
        acquisitionSourceClass: source?.acquisitionSourceClass ?? null,
        visibleRatio: visibleRatioStr,
        durationMs,
        measurable: true,
        assessmentStatus,
        ivtCategory,
        financialEligibility: isHouseOrShadowServe || !signedPayload ? 'invalid' : financialEligibility === 'invalid' ? 'invalid' : 'pending',
        keyedIpHash,
        keyId,
        verificationVersion:
          signedPayload && isValid && !isHouseOrShadowServe ? 2 : 0,
        isValid: isHouseOrShadowServe ? false : isValid,
        invalidReason: isHouseOrShadowServe
          ? invalidReason || 'HOUSE_OR_SHADOW_NON_BILLABLE'
          : invalidReason,
      }).returning();
      await this.evidence!.append(event.id, {
        version: 1, serveId, eventId: clientEventId, type: event.type, serverReceivedAt: event.createdAt,
        clientOccurredAt: params.occurredAt ?? null, clientTimeTrust: 'untrusted', visibleRatio: event.visibleRatio, durationMs: event.durationMs,
        measurable: event.measurable, verificationVersion: event.verificationVersion, assessmentStatus: event.assessmentStatus, financialEligibility: event.financialEligibility,
        keyedIpHash: event.keyedIpHash, keyId: event.keyId, websiteId, slotId, referrer: safeReferrer,
        instanceClaims: { pageViewId: event.pageViewId, slotInstanceId: event.slotInstanceId, opportunityId: event.opportunityId, sdkInitId: event.sdkInitId, instanceIndex: event.instanceIndex, instancesDetected: event.instancesDetected }
      }, tx);

      // PLAN-0154 / PLAN-0155 (G02 + G05): Atomically enforce cash backing, original serve validity,
      // per-campaign allocation & grant consumption, and 55% promotional reserve earnings (72h hold).
      if (isBonusPromoServe && params.type === 'viewable_impression' && isValid && bonusServeRecord?.campaignId && bonusServeRecord?.websiteId) {
        const servedAtMs = bonusServeRecord.servedAt ? new Date(bonusServeRecord.servedAt).getTime() : NaN;
        const eventAtMs = event.createdAt.getTime();
        const withinOriginalValidity =
          Number.isFinite(servedAtMs) &&
          eventAtMs >= servedAtMs - 5_000 &&
          eventAtMs - servedAtMs <= 15 * 60_000;

        if (withinOriginalValidity) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('bonus-promo-reserve', 0))`);
          const [camp] = await tx
            .select({
              advertiserId: adsCampaigns.advertiserId,
              status: adsCampaigns.status,
              budgetUsdCents: adsCampaigns.budgetUsdCents,
              bonusReservedCents: adsCampaigns.bonusReservedCents,
            })
            .from(adsCampaigns)
            .where(eq(adsCampaigns.id, bonusServeRecord.campaignId))
            .for('update')
            .limit(1);
          const [promoOwner] = await tx
            .select({ userId: adsPromoters.userId })
            .from(adsPromoters)
            .where(eq(adsPromoters.id, bonusServeRecord.promoterId))
            .limit(1);

          if (
            camp &&
            promoOwner &&
            camp.advertiserId !== promoOwner.userId &&
            !['trash', 'cancelled', 'suspended', 'draft'].includes(camp.status)
          ) {
            await tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${'advertiser-claim:' + camp.advertiserId}, 0))`,
            );
            const budgetLockRes = await tx.execute(
              sql`SELECT id, remaining_promo_budget_cents
                  FROM advertiser_promo_budget ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
            );
            const budgetLock = ((budgetLockRes as any).rows ?? budgetLockRes)[0];
            const backingCheckRes = await tx.execute(
              sql`SELECT
                    coalesce((SELECT sum(promoter_earnings_microusd) FROM bonus_promo_impressions WHERE clearance_status = 'pending'), 0)::bigint AS pending_microusd,
                    coalesce((SELECT sum(carry_microusd) FROM bonus_promo_promoter_carries), 0)::bigint AS carry_microusd,
                    coalesce((SELECT sum(face_value_microusd) FROM bonus_promo_impressions WHERE campaign_id = ${bonusServeRecord.campaignId}::uuid AND clearance_status <> 'invalidated'), 0)::bigint AS campaign_accrued_microusd`,
            );
            const backingCheck = ((backingCheckRes as any).rows ?? backingCheckRes)[0] ?? {};
            const nextLiabilityMicroUsd =
              Number(backingCheck.pending_microusd ?? 0) + Number(backingCheck.carry_microusd ?? 0) + 275;
            const nextCampaignMicroUsd = Number(backingCheck.campaign_accrued_microusd ?? 0) + 500;

            const allocRowsRes = await tx.execute(
              sql`SELECT id, credit_id, reserved_cents, consumed_cents, consumed_microusd
                  FROM advertiser_bonus_campaign_allocations
                  WHERE campaign_id = ${bonusServeRecord.campaignId}::uuid
                    AND advertiser_id = ${camp.advertiserId}::uuid
                  ORDER BY created_at ASC, id ASC
                  FOR UPDATE`,
            );
            const allocRows = (((allocRowsRes as any).rows ?? allocRowsRes) as any[]);
            const totalAllocCapacityMicro = allocRows.reduce(
              (sum, a) =>
                sum +
                Math.max(
                  0,
                  (Number(a.reserved_cents) + Number(a.consumed_cents)) * 10000 - Number(a.consumed_microusd ?? 0),
                ),
              0,
            );
            const hasExplicitAllocations = allocRows.length > 0;

            if (
              budgetLock &&
              nextLiabilityMicroUsd <= Number(budgetLock.remaining_promo_budget_cents ?? 0) * 10000 &&
              nextCampaignMicroUsd <= Number(camp.bonusReservedCents ?? 0) * 10000 &&
              (!hasExplicitAllocations || totalAllocCapacityMicro >= 500)
            ) {
              const inserted = await tx.execute(
                sql`INSERT INTO bonus_promo_impressions (serve_id, interaction_id, campaign_id, creative_id, advertiser_id, promoter_id, website_id, face_value_microusd, promoter_earnings_microusd, clearance_status, hold_expires_at)
                    VALUES (${bonusServeRecord.id}::uuid, ${event.id}::uuid, ${bonusServeRecord.campaignId}::uuid, ${bonusServeRecord.creativeId ?? null}::uuid, ${camp.advertiserId}::uuid, ${bonusServeRecord.promoterId}::uuid, ${bonusServeRecord.websiteId}::uuid, 500, 275, 'pending', now() + interval '72 hours')
                    ON CONFLICT (serve_id) DO NOTHING RETURNING id`,
              );
              if (((inserted as any).rows ?? inserted).length > 0) {
                let microLeft = 500;
                for (const alloc of allocRows) {
                  if (microLeft <= 0) break;
                  const capMicro =
                    (Number(alloc.reserved_cents) + Number(alloc.consumed_cents)) * 10000 -
                    Number(alloc.consumed_microusd ?? 0);
                  if (capMicro <= 0) continue;
                  const takeMicro = Math.min(microLeft, capMicro);
                  const nextMicro = Number(alloc.consumed_microusd ?? 0) + takeMicro;
                  const nextConsumedCents = Math.ceil(nextMicro / 10000);
                  const deltaCents = nextConsumedCents - Number(alloc.consumed_cents);

                  await tx.execute(
                    sql`UPDATE advertiser_bonus_campaign_allocations
                        SET consumed_microusd = ${nextMicro},
                            consumed_cents = ${nextConsumedCents},
                            reserved_cents = reserved_cents - ${deltaCents},
                            updated_at = now()
                        WHERE id = ${alloc.id}::uuid`,
                  );
                  if (deltaCents > 0) {
                    await tx.execute(
                      sql`UPDATE advertiser_bonus_credits
                          SET reserved_credit_cents = reserved_credit_cents - ${deltaCents},
                              consumed_credit_cents = consumed_credit_cents + ${deltaCents},
                              state = CASE
                                WHEN remaining_credit_cents = 0 AND reserved_credit_cents - ${deltaCents} = 0 THEN 'exhausted'
                                ELSE state
                              END
                          WHERE id = ${alloc.credit_id}::uuid`,
                    );
                    const balRes = await tx.execute(
                      sql`SELECT coalesce(sum(remaining_credit_cents), 0)::int AS total
                          FROM advertiser_bonus_credits
                          WHERE advertiser_id = ${camp.advertiserId}::uuid`,
                    );
                    const balanceAfter = Number(((balRes as any).rows ?? balRes)[0]?.total ?? 0);
                    const consumeReqId = deterministicBonusLedgerUuid(
                      'consume',
                      String(bonusServeRecord.id),
                      String(alloc.credit_id),
                    );
                    await tx.execute(
                      sql`INSERT INTO advertiser_bonus_ledger (advertiser_id, credit_id, campaign_id, request_id, kind, amount_cents, balance_after_cents, metadata)
                          VALUES (${camp.advertiserId}::uuid, ${alloc.credit_id}::uuid, ${bonusServeRecord.campaignId}::uuid, ${consumeReqId}::uuid, 'campaign_consume', ${-deltaCents}, ${balanceAfter}, ${JSON.stringify({ serveId: bonusServeRecord.id, interactionId: event.id, consumedMicrousd: nextMicro })}::jsonb)
                          ON CONFLICT (request_id) DO NOTHING`,
                    );
                  }
                  microLeft -= takeMicro;
                }

                const consumedCents = Math.ceil(nextCampaignMicroUsd / 10000);
                const nextRemainingBudget = Math.max(0, Number(camp.budgetUsdCents ?? 0) - consumedCents);
                const fullyExhausted = nextCampaignMicroUsd >= Number(camp.budgetUsdCents ?? 0) * 10000;
                await tx.execute(
                  sql`UPDATE ads_campaigns
                      SET bonus_spent_cents = ${consumedCents},
                          remaining_budget_usd_cents = ${nextRemainingBudget},
                          status = CASE WHEN ${fullyExhausted} AND status = 'active' THEN 'completed' ELSE status END
                      WHERE id = ${bonusServeRecord.campaignId}::uuid`,
                );
                const reservedCents = Math.ceil(nextLiabilityMicroUsd / 10000);
                await tx.execute(
                  sql`UPDATE advertiser_promo_budget
                      SET reserved_liability_cents = ${reservedCents},
                          updated_at = now()
                      WHERE id = ${budgetLock.id}::uuid`,
                );
              }
            } else {
              await tx.execute(
                sql`UPDATE ads_interactions
                    SET financial_eligibility = 'invalid',
                        invalid_reason = coalesce(invalid_reason, 'BONUS_BACKING_EXHAUSTED')
                    WHERE id = ${event.id}::uuid`,
              );
              event.financialEligibility = 'invalid';
            }
          }
        } else {
          await tx.execute(
            sql`UPDATE ads_interactions
                SET financial_eligibility = 'invalid',
                    invalid_reason = coalesce(invalid_reason, 'BONUS_SERVE_EXPIRED')
                WHERE id = ${event.id}::uuid`,
          );
          event.financialEligibility = 'invalid';
        }
      }
      return event;
    });
    if (recorded.serveId && recorded.verificationVersion === 2 && recorded.financialEligibility === 'pending' && !isBonusPromoServe && ['click', 'viewable_impression'].includes(recorded.type)) {
      const [serve] = await this.db.select().from(adsServes).where(eq(adsServes.id, recorded.serveId)).limit(1);
      if (serve?.opportunityReservationId && this.opportunities) { try { await this.opportunities.claim(serve.opportunityReservationId, recorded.id); } catch {/* Durable event remains available to the reconciler; no payment is inferred. */ } }
    }
    return recorded;

  }
}

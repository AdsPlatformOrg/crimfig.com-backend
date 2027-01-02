import { createHash } from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adsCampaignMutations, adsCampaigns, adsCampaignSubmissions, adsCreatives, adsCreativeStacks, crimfigGeoPlaces } from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';
import { AdsStaffGrants } from '../security/ads-staff-grants';
import { CampaignWorkflow, controlRequired, fingerprint, uuidPattern, type ReviewControl } from '../campaigns/campaign-workflow';
import { pendingModerationWork } from './moderation-reporting';
import { ModerationService, type ReviewTransaction, type SharedReview } from './moderation.service';
import { knownReviewReason, reviewOptions } from './review-policy';

/** A listed code, words for the advertiser, or both. */
export interface ReviewReason { reasonCode?: string; advertiserNote?: string }
export interface SubmissionReview extends ReviewControl {
  approvedAdIds: string[];
  rejectedAds: (ReviewReason & { id: string })[];
  /** Rejects the campaign itself, for example for its targeting. Its ads are then not decided. */
  rejectCampaign?: ReviewReason;
}
type Work = { type: 'campaign' | 'stack' | 'creative'; id: string; stage: 'reviewer' | 'manager' };
type Stage = 'primary' | 'manager';
const PAGE_SIZE = 25;

/** The same request always gives each item the same ID, so a repeated request can never record a second decision. */
function itemRequestId(requestId: string, stage: Stage, id: string) {
  const hex = createHash('sha256').update(`${requestId}:${stage}:${id}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Reviews everything one submission is waiting for in a single step. Each item still gets its own decision record. */
@Injectable()
export class SubmissionReviewService {
  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly moderation: ModerationService,
    private readonly staffGrants: AdsStaffGrants,
  ) {}

  /** One row per submission, oldest first. A rejected campaign is finished, even if some of its ads were never decided. */
  async list(actorId: string, page = 1) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 4000) throw new BadRequestException('Invalid queue page.');
    const roles = await this.staffGrants.rolesFor(actorId);
    const { rows } = await this.db.execute<Record<string, any>>(sql`WITH work AS (${pendingModerationWork()}), waiting AS (
        SELECT w.campaign_id, w.submission_id, w.content_revision, w.submitted_at,
          count(*) FILTER (WHERE w.target_type = 'creative')::int AS ads,
          count(*) FILTER (WHERE w.stage = 'reviewer')::int AS first_review
        FROM work w GROUP BY 1, 2, 3, 4)
      SELECT c.id, c.title, c.advertiser_id, c.budget_usd_cents, waiting.*, (waiting.submission_id = c.current_submission_id) AS whole_campaign,
        count(*) OVER ()::int AS total
      FROM waiting JOIN ads_campaigns c ON c.id = waiting.campaign_id
      WHERE c.moderation_status <> 'rejected'
      ORDER BY waiting.submitted_at ASC NULLS FIRST, waiting.submission_id
      LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`);
    return {
      items: rows.map(row => ({
        campaignId: row.id as string, title: row.title as string, budgetUsdCents: Number(row.budget_usd_cents),
        submissionId: row.submission_id as string, contentRevision: Number(row.content_revision),
        submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
        kind: row.whole_campaign ? 'campaign' as const : 'new_ads' as const, adCount: row.ads as number,
        stage: row.first_review ? 'reviewer' as const : 'manager' as const,
        canReview: row.advertiser_id !== actorId && this.passes(roles, row.first_review > 0).length > 0,
      })),
      total: (rows[0]?.total as number) ?? 0, page, pageSize: PAGE_SIZE, asOf: new Date().toISOString(),
    };
  }

  /** Everything the reviewer must see before one press decides it all. */
  async detail(submissionId: string, actorId: string) {
    // Read before the transaction: a role lookup inside one locks its rows, which a read-only transaction refuses.
    const roles = await this.staffGrants.rolesFor(actorId);
    return this.db.transaction(async tx => {
      await tx.execute(sql`set transaction isolation level repeatable read read only`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      const [submission] = await tx.select().from(adsCampaignSubmissions).where(eq(adsCampaignSubmissions.id, submissionId)).limit(1);
      if (!submission) throw new NotFoundException('Submission not found.');
      const [campaign] = await tx.select().from(adsCampaigns).where(eq(adsCampaigns.id, submission.campaignId)).limit(1);
      if (!campaign) throw new NotFoundException('Campaign not found.');
      const work = await this.waiting(tx, campaign, submissionId);
      if (!work.length) throw new ConflictException('This submission is no longer waiting for review.');
      const firstReview = work.some(item => item.stage === 'reviewer');
      const passes = this.passes(roles, firstReview);
      const snapshot = submission.snapshot as { campaign?: any; stacks?: any[]; creatives?: any[]; targets?: any[] };
      const live = await tx.select().from(adsCreatives).where(and(eq(adsCreatives.campaignId, campaign.id), ne(adsCreatives.status, 'archived')));
      const deciding = this.ads(work, passes);
      const sameReviewer = !this.isAdmin(roles) && passes[0] === 'manager' && work.length > 0 && await this.reviewedBy(tx, work, actorId);
      const ads = deciding.map(id => {
        const ad = snapshot.creatives?.find(item => item.id === id);
        if (!ad) throw new ConflictException('This submission changed. Reload the queue.');
        const replaced = ad.replacesCreativeId ? live.find(item => item.id === ad.replacesCreativeId) : undefined;
        // The answer belongs to what was sent. Staff can change the label while the ad waits.
        return { ...this.adContent({ ...ad, politicalLabel: live.find(item => item.id === id)?.politicalLabel }), replaces: replaced ? this.adContent(replaced) : null };
      });
      const targets = (snapshot.targets ?? []).filter(target => typeof target?.placeId === 'string');
      const places = targets.length ? await tx.select({ id: crimfigGeoPlaces.id, name: crimfigGeoPlaces.name }).from(crimfigGeoPlaces)
        .where(inArray(crimfigGeoPlaces.id, [...new Set(targets.map(target => target.placeId as string))])) : [];
      const blocker = campaign.advertiserId === actorId ? 'Owners cannot review their own campaigns.'
        : !passes.length ? (firstReview ? 'Your Ads staff role cannot do the first review.' : 'Your Ads staff role cannot do the second review.')
        : sameReviewer ? 'You did the first review. A different manager must do the second.' : null;
      return {
        campaign: { id: campaign.id, title: campaign.title, description: campaign.description, category: campaign.category, budgetUsdCents: campaign.budgetUsdCents,
          dailyBudgetUsdCents: campaign.dailyBudgetUsdCents, pricingModel: campaign.pricingModel, schedule: campaign.schedule, targetHours: campaign.targetHours, targetDevices: campaign.targetDevices,
          geoMode: campaign.geoMode, startsAt: campaign.startsAt, endsAt: campaign.endsAt },
        submissionId, contentRevision: submission.contentRevision, submittedAt: submission.submittedAt,
        kind: submissionId === campaign.currentSubmissionId ? 'campaign' as const : 'new_ads' as const,
        stage: firstReview ? 'reviewer' as const : 'manager' as const,
        /** True when this one press finishes the review. */
        finishes: passes.includes('manager'),
        canReview: !blocker, blocker,
        locations: targets.map(target => ({ adGroupId: target.ownerType === 'stack' ? String(target.ownerId) : null, name: places.find(place => place.id === target.placeId)?.name ?? target.placeId as string })),
        adGroups: (snapshot.stacks ?? []).filter(stack => ads.some(ad => ad.adStackId === stack.id)).map(stack => ({ id: stack.id as string, name: String(stack.name ?? ''),
          geoMode: stack.geoMode ?? null, targetDevices: stack.targetDevices ?? null, schedule: stack.schedule ?? null })),
        ads, reasons: reviewOptions().reasons,
      };
    });
  }

  async review(campaignId: string, actorId: string, params: SubmissionReview) {
    controlRequired(params);
    if (!uuidPattern.test(params.submissionId || '')) throw new BadRequestException('A current submission ID is required.');
    for (const reason of [...params.rejectedAds, ...(params.rejectCampaign ? [params.rejectCampaign] : [])]) {
      if (reason.reasonCode ? !knownReviewReason(reason.reasonCode) : !reason.advertiserNote?.trim()) throw new BadRequestException('Choose a listed reason, or write one, for each rejection.');
      if ((reason.advertiserNote?.length ?? 0) > 2000) throw new BadRequestException('Review text is too long.');
    }
    const hash = fingerprint({ action: 'review_submission', campaignId, ...params });
    return this.db.transaction(async tx => {
      const campaign = await new CampaignWorkflow(this.db).lock(tx, campaignId);
      const roles = await this.staffGrants.rolesFor(actorId, tx);
      if (!roles.some(role => ['super_admin', 'ads_admin', 'ads_reviewer', 'ads_manager'].includes(role))) throw new ForbiddenException('Your Ads staff role cannot review campaigns.');
      if (campaign.advertiserId === actorId) throw new BadRequestException('Owners cannot review their own campaigns.');
      const [prior] = await tx.select().from(adsCampaignMutations).where(and(eq(adsCampaignMutations.campaignId, campaignId),
        eq(adsCampaignMutations.actorId, actorId), eq(adsCampaignMutations.requestId, params.requestId))).limit(1);
      if (prior) {
        if (prior.purgedAt || prior.fingerprint !== hash) throw new ConflictException('This request changed. Reload before trying again.');
        return prior.result as Awaited<ReturnType<SubmissionReviewService['finish']>>;
      }
      if (campaign.contentRevision !== params.expectedRevision) throw new ConflictException('This submission changed. Reload before reviewing.');
      const work = await this.waiting(tx, campaign, params.submissionId);
      if (!work.length) throw new ConflictException('This submission is no longer waiting for review.');
      const passes = this.passes(roles, work.some(item => item.stage === 'reviewer'));
      if (!passes.length) throw new ForbiddenException('Your Ads staff role cannot perform this review.');

      const control = { submissionId: params.submissionId, expectedRevision: params.expectedRevision, reviewerId: actorId };
      const shared: SharedReview = { tx, roles };
      const decide = (stage: Stage, type: Work['type'], id: string, reason?: ReviewReason) => this.moderation.decide(campaignId, type, id, stage, {
        ...control, requestId: itemRequestId(params.requestId, stage, id), decision: reason ? 'rejected' : 'approved',
        ...(reason ? { reasonCode: reason.reasonCode, advertiserNote: reason.advertiserNote?.trim() || undefined } : {}),
      }, shared);

      if (params.rejectCampaign) {
        const item = work.find(entry => entry.type === 'campaign');
        if (!item) throw new BadRequestException('Only a whole campaign can be rejected. Reject the ads instead.');
        if (params.approvedAdIds.length || params.rejectedAds.length) throw new BadRequestException('Reject the campaign or its ads, not both.');
        const stage = item.stage === 'reviewer' ? 'primary' : 'manager';
        if (!passes.includes(stage)) throw new ForbiddenException('Your Ads staff role cannot perform this review.');
        await decide(stage, 'campaign', campaignId, params.rejectCampaign);
        return this.finish(tx, campaignId, actorId, params, hash);
      }

      // The reviewer must have been shown exactly the ads that are waiting now.
      const waiting = this.ads(work, passes);
      const decided = [...params.approvedAdIds, ...params.rejectedAds.map(ad => ad.id)];
      if (decided.length !== waiting.length || new Set(decided).size !== decided.length || waiting.some(id => !decided.includes(id))) {
        throw new ConflictException('The ads waiting for review changed. Reload before reviewing.');
      }
      const rejected = new Map(params.rejectedAds.map(ad => [ad.id, ad]));

      for (const stage of passes) {
        // Read again each time: the first pass moves its approved items on to the second.
        const due = (await this.waiting(tx, campaign, params.submissionId)).filter(item => item.stage === (stage === 'primary' ? 'reviewer' : 'manager'));
        for (const item of due.filter(entry => entry.type === 'creative')) await decide(stage, 'creative', item.id, rejected.get(item.id));
        for (const item of due.filter(entry => entry.type === 'stack')) await decide(stage, 'stack', item.id, await this.noAdLeft(tx, campaignId, stage, rejected, item.id));
        if (due.some(entry => entry.type === 'campaign')) await decide(stage, 'campaign', campaignId, await this.noAdLeft(tx, campaignId, stage, rejected));
      }
      return this.finish(tx, campaignId, actorId, params, hash);
    });
  }

  private isAdmin(roles: string[]) { return roles.includes('super_admin') || roles.includes('ads_admin'); }

  /** One admin press counts as both reviews (approved by JED on 2026-12-29). Everyone else does one review. */
  private passes(roles: string[], firstReview: boolean): Stage[] {
    if (this.isAdmin(roles)) return firstReview ? ['primary', 'manager'] : ['manager'];
    if (firstReview) return roles.includes('ads_reviewer') ? ['primary'] : [];
    return roles.includes('ads_manager') ? ['manager'] : [];
  }

  /** The ads this review decides. A first review leaves out ads that already passed one. */
  private ads(work: Work[], passes: Stage[]) {
    return work.filter(item => item.type === 'creative' && (passes.includes('manager') || !passes.length || item.stage === 'reviewer')).map(item => item.id);
  }

  private async waiting(tx: ReviewTransaction, campaign: { id: string }, submissionId: string): Promise<Work[]> {
    const { rows } = await tx.execute<{ target_type: Work['type']; target_id: string; stage: Work['stage'] }>(sql`SELECT target_type, target_id, w.stage
      FROM (${pendingModerationWork()}) w JOIN ads_campaigns c ON c.id = w.campaign_id
      WHERE w.campaign_id = ${campaign.id} AND w.submission_id = ${submissionId} AND c.moderation_status <> 'rejected' ORDER BY target_id`);
    return rows.map(row => ({ type: row.target_type, id: row.target_id, stage: row.stage }));
  }

  private async reviewedBy(tx: ReviewTransaction, work: Work[], actorId: string) {
    const { rows } = await tx.execute(sql`SELECT 1 FROM ads_creatives WHERE primary_reviewer_id = ${actorId} AND id::text IN (${sql.join(work.map(item => sql`${item.id}`), sql`,`)})
      UNION ALL SELECT 1 FROM ads_creative_stacks WHERE primary_reviewer_id = ${actorId} AND id::text IN (${sql.join(work.map(item => sql`${item.id}`), sql`,`)})
      UNION ALL SELECT 1 FROM ads_campaigns WHERE primary_reviewer_id = ${actorId} AND id::text IN (${sql.join(work.map(item => sql`${item.id}`), sql`,`)}) LIMIT 1`);
    return rows.length > 0;
  }

  /** An ad group or campaign with no ad left to show is rejected, with the reason its first ad was given. */
  private async noAdLeft(tx: ReviewTransaction, campaignId: string, stage: Stage, rejected: Map<string, ReviewReason>, stackId?: string): Promise<ReviewReason | undefined> {
    const ads = await tx.select({ id: adsCreatives.id, state: adsCreatives.reviewStatus, code: adsCreatives.rejectionReason, group: adsCreativeStacks.reviewStatus })
      .from(adsCreatives).leftJoin(adsCreativeStacks, eq(adsCreativeStacks.id, adsCreatives.adStackId))
      .where(and(eq(adsCreatives.campaignId, campaignId), eq(adsCreatives.status, 'active'), stackId ? eq(adsCreatives.adStackId, stackId) : undefined))
      .orderBy(adsCreatives.id);
    const passed = stage === 'primary' ? ['pending_manager_approval', 'approved'] : ['approved'];
    if (ads.some(ad => passed.includes(ad.state as string) && (stackId || ad.group !== 'rejected'))) return undefined;
    const first = ads.map(ad => rejected.get(ad.id)).find(Boolean);
    if (first) return { reasonCode: first.reasonCode, advertiserNote: first.advertiserNote };
    const earlier = ads.find(ad => ad.code && knownReviewReason(ad.code))?.code;
    return { reasonCode: earlier ?? 'LOW_QUALITY' };
  }

  private async finish(tx: ReviewTransaction, campaignId: string, actorId: string, params: SubmissionReview, hash: string) {
    const [campaign] = await tx.select({ status: adsCampaigns.status, moderationStatus: adsCampaigns.moderationStatus }).from(adsCampaigns).where(eq(adsCampaigns.id, campaignId)).limit(1);
    const left = await this.waiting(tx, { id: campaignId }, params.submissionId);
    const result = {
      campaignId, submissionId: params.submissionId, requestId: params.requestId, status: campaign.status as string, moderationStatus: campaign.moderationStatus as string,
      outcome: campaign.moderationStatus === 'rejected' ? 'rejected' as const : left.length ? 'waiting_for_second_review' as const : 'finished' as const,
      approvedAds: params.approvedAdIds.length, rejectedAds: params.rejectedAds.length,
    };
    await tx.insert(adsCampaignMutations).values({ campaignId, actorId, requestId: params.requestId, action: 'submission_review', fingerprint: hash, result });
    return result;
  }

  private adContent(ad: any) {
    return { id: ad.id as string, adStackId: (ad.adStackId ?? null) as string | null, adType: String(ad.adType ?? ''), headline: ad.headline ?? null, bodyText: ad.bodyText ?? null, ctaText: ad.ctaText ?? null,
      destinationUrl: String(ad.destinationUrl ?? ''), imageUrl: ad.imageUrl ?? null, videoUrl: ad.videoUrl ?? null,
      politicalAnswer: (ad.politicalAnswer ?? null) as boolean | null, politicalLabel: (ad.politicalLabel ?? null) as 'political' | 'not_political' | null };
  }
}

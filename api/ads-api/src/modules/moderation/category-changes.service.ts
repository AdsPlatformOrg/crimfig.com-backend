import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adsCampaignCategoryChanges as changes, adsCampaignMutations, adsCampaigns } from '@crimfig/database/schema';
import { CampaignWorkflow, controlRequired, currentApproval, fingerprint, type MutationControl } from '../campaigns/campaign-workflow';
import { currentCategoryStatuses, withdrawCategoryChange } from '../campaigns/category-change';
import { DATABASE_TOKEN } from '../database/database.module';
import { AdsStaffGrants } from '../security/ads-staff-grants';
import { knownReviewReason, reviewOptions } from './review-policy';

export interface CategoryReview extends MutationControl {
  stage: 'primary' | 'manager';
  decision: 'approved' | 'rejected';
  reasonCode?: string;
  advertiserNote?: string;
}

const live = (campaign: any) => currentApproval(campaign) && ['active', 'paused'].includes(campaign.status);

@Injectable()
export class CategoryChangesService {
  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly staffGrants: AdsStaffGrants,
  ) {}

  private get workflow() { return new CampaignWorkflow(this.db); }

  /** The owner's view leaves out who reviewed it. */
  private ownerView(row?: typeof changes.$inferSelect) {
    return row ? { id: row.id, campaignId: row.campaignId, fromCategory: row.fromCategory, toCategory: row.toCategory, status: row.status,
      reason: reviewOptions().reasons.find(reason => reason.code === row.reasonCode)?.label ?? null, advertiserNote: row.advertiserNote, createdAt: row.createdAt } : null;
  }

  async forOwner(campaignId: string, owner: string) {
    const [campaign] = await this.db.select({ id: adsCampaigns.id }).from(adsCampaigns)
      .where(and(eq(adsCampaigns.id, campaignId), eq(adsCampaigns.advertiserId, owner))).limit(1);
    if (!campaign) throw new NotFoundException('Campaign not found.');
    const [row] = await this.db.select().from(changes)
      .where(and(eq(changes.campaignId, campaignId), inArray(changes.status, [...currentCategoryStatuses]))).limit(1);
    return { change: this.ownerView(row) };
  }

  async request(campaignId: string, owner: string, category: string, control: MutationControl) {
    const toCategory = category.trim();
    if (!toCategory || toCategory.length > 80) throw new BadRequestException('Choose a category.');
    return this.workflow.mutate(campaignId, owner, 'category_change_request', control, { category: toCategory }, async (tx, campaign) => {
      if (!live(campaign)) throw new ConflictException('Only an approved campaign can ask for a new category. Edit the campaign instead.');
      if ((campaign.category ?? '').trim().toLowerCase() === toCategory.toLowerCase()) throw new BadRequestException('Your campaign already uses this category.');
      await withdrawCategoryChange(tx, campaignId);
      const [row] = await tx.insert(changes).values({ campaignId, fromCategory: campaign.category, toCategory, requestedBy: owner }).returning();
      return { change: this.ownerView(row) };
    }, true);
  }

  async withdraw(campaignId: string, owner: string, control: MutationControl) {
    return this.workflow.mutate(campaignId, owner, 'category_change_withdraw', control, {}, async tx => {
      if (!(await withdrawCategoryChange(tx, campaignId)).length) throw new ConflictException('This request was already decided. Reload the campaign.');
      return { change: null };
    }, true);
  }

  async queue() {
    const rows = await this.db.select({ change: changes, campaign: adsCampaigns }).from(changes)
      .innerJoin(adsCampaigns, eq(adsCampaigns.id, changes.campaignId))
      .where(and(inArray(changes.status, ['pending', 'pending_manager_approval']), eq(adsCampaigns.moderationStatus, 'approved'),
        inArray(adsCampaigns.status, ['active', 'paused'])))
      .orderBy(asc(changes.createdAt)).limit(100);
    return { reasons: reviewOptions().reasons, items: rows.filter(row => live(row.campaign)).map(({ change, campaign }) => ({
      id: change.id, campaignId: campaign.id, campaignTitle: campaign.title, contentRevision: campaign.contentRevision,
      currentCategory: campaign.category, toCategory: change.toCategory, status: change.status, createdAt: change.createdAt,
    })) };
  }

  /** Two people decide, as for every other review. Until the second approval the campaign keeps its category. */
  async review(id: string, actorId: string, params: CategoryReview) {
    controlRequired(params);
    if (params.reasonCode && !knownReviewReason(params.reasonCode)) throw new BadRequestException('Choose a listed reason.');
    if (params.decision === 'rejected' && !params.reasonCode && !params.advertiserNote?.trim()) throw new BadRequestException('Give a reason for the advertiser.');
    const [found] = await this.db.select({ campaignId: changes.campaignId }).from(changes).where(eq(changes.id, id)).limit(1);
    if (!found) throw new NotFoundException('Category request not found.');
    const hash = fingerprint({ action: 'category_change_review', id, ...params });
    return this.db.transaction(async tx => {
      const campaign = await this.workflow.lock(tx, found.campaignId);
      const roles = await this.staffGrants.rolesFor(actorId, tx);
      const admin = roles.includes('ads_admin') || roles.includes('super_admin');
      if (!admin && !roles.includes(params.stage === 'primary' ? 'ads_reviewer' : 'ads_manager')) throw new ForbiddenException('Your Ads staff role cannot perform this review.');
      if (campaign.advertiserId === actorId) throw new ForbiddenException('Owners cannot review their own campaigns.');
      const [prior] = await tx.select().from(adsCampaignMutations).where(and(eq(adsCampaignMutations.campaignId, campaign.id),
        eq(adsCampaignMutations.actorId, actorId), eq(adsCampaignMutations.requestId, params.requestId))).limit(1);
      if (prior) {
        if (prior.purgedAt || prior.fingerprint !== hash) throw new ConflictException('This request changed. Reload before trying again.');
        return prior.result;
      }
      const [change] = await tx.select().from(changes).where(eq(changes.id, id)).limit(1);
      if (!live(campaign) || campaign.contentRevision !== params.expectedRevision ||
          change?.status !== (params.stage === 'primary' ? 'pending' : 'pending_manager_approval')) {
        throw new ConflictException('This request changed. Reload before reviewing.');
      }
      if (params.stage === 'manager' && change.primaryReviewerId === actorId && !admin) throw new ForbiddenException('A different manager must perform Review 2.');
      const approved = params.decision === 'approved', now = new Date();
      const before = await this.workflow.snapshot(tx, campaign);
      const [updated] = await tx.update(changes).set({
        status: !approved ? 'rejected' : params.stage === 'primary' ? 'pending_manager_approval' : 'approved',
        ...(params.stage === 'primary' ? { primaryReviewerId: actorId, primaryReviewedAt: now } : { managerReviewerId: actorId, managerReviewedAt: now }),
        reasonCode: approved ? null : params.reasonCode ?? null, advertiserNote: approved ? null : params.advertiserNote?.trim() || null, updatedAt: now,
      }).where(eq(changes.id, id)).returning();
      let after = before;
      if (updated.status === 'approved') {
        // The campaign's save time stays the same, so settings its owner has open can still be saved.
        const [saved] = await tx.update(adsCampaigns).set({ category: updated.toCategory }).where(eq(adsCampaigns.id, campaign.id)).returning();
        after = await this.workflow.snapshot(tx, saved);
      }
      await this.workflow.audit(tx, before, after, actorId, `category_${params.stage}_${params.decision}`, params.requestId, ['category']);
      const result = { id, campaignId: campaign.id, status: updated.status, toCategory: updated.toCategory };
      await tx.insert(adsCampaignMutations).values({ campaignId: campaign.id, actorId, requestId: params.requestId, action: 'category_change_review', fingerprint: hash, result });
      return result;
    });
  }
}

import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { CrimfigAuthGuard } from '@crimfig/shared';
import { AdsAccessGuard } from '../security/ads-access.guard';
import { changeTrustScore, restoreTrustScore, TRUST_SCORE } from './trust-score';
import { AdsRoles } from '../security/ads-staff-grants';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new BadRequestException(`${name} is not valid`);
  return value;
}
/** The access guards put the signed-in user's ID in `sub`. */
function signedInUser(req: any): string {
  const id = req.user?.sub;
  if (typeof id !== 'string' || !id) throw new ForbiddenException('Sign in again to continue');
  return id;
}
const trimmed = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 1000) : '');

@Controller()
@UseGuards(CrimfigAuthGuard)
export class TrafficQualityController {
  constructor(@Inject('DATABASE_CONNECTION') private readonly db: any) {}

  @Get('admin/ads/traffic-quality/publishers')
  @UseGuards(AdsAccessGuard)
  @AdsRoles('ads_admin', 'super_admin', 'ads_finance')
  async listPublishers() {
    const result = await this.db.execute(
      sql`SELECT a.id, a.promoter_id, a.website_id, a.window_start, a.window_end,
              a.visitor_count, a.distinct_ip_count, a.click_count, a.click_to_visit_ratio,
              a.high_signals, a.supporting_signals, a.model_version, a.enforcement_mode,
              a.disposition, a.would_quarantine_if_enforced, a.created_at
       FROM ads_publisher_traffic_assessments a
       ORDER BY a.created_at DESC
       LIMIT 100`,
    );
    return { status: 'success', data: result.rows ?? result };
  }

  /** Groups of clicks a person must approve or reject, oldest first. */
  @Get('admin/ads/traffic-quality/holds')
  @UseGuards(AdsAccessGuard)
  @AdsRoles('ads_admin', 'super_admin', 'ads_finance')
  async listHolds() {
    const result = await this.db.execute(sql`
      SELECT c.id, c.promoter_id, c.website_id, w.domain, c.event_count, c.created_at,
        a.visitor_count, a.click_count, a.click_to_visit_ratio, a.high_signals, a.supporting_signals,
        (SELECT count(*)::int FROM ads_click_hold_events h JOIN ads_settlement_claims sc ON sc.interaction_id = h.event_id
          WHERE h.cohort_id = c.id) AS billed_count
      FROM ads_click_quarantine_cohorts c
      JOIN ads_publisher_traffic_assessments a ON a.id = c.assessment_id
      JOIN ads_promoter_websites w ON w.id = c.website_id
      WHERE c.status = 'pending_review' ORDER BY c.created_at, c.id LIMIT 100`);
    return { status: 'success', data: rowsOf(result) };
  }

  /** Finds a promoter from what a support ticket contains: email, website or account ID. */
  @Get('admin/ads/traffic-quality/accounts')
  @UseGuards(AdsAccessGuard)
  @AdsRoles('ads_admin', 'super_admin', 'ads_finance')
  async findAccounts(@Query('search') search?: string) {
    const text = trimmed(search).slice(0, 200).toLowerCase();
    if (text.length < 3) throw new BadRequestException('Enter at least 3 characters');
    const result = await this.db.execute(sql`
      SELECT p.id, p.display_name, u.email, p.is_suspended, p.trust_score,
        (SELECT coalesce(json_agg(w.domain ORDER BY w.domain), '[]') FROM ads_promoter_websites w WHERE w.promoter_id = p.id) AS domains
      FROM ads_promoters p JOIN users u ON u.id = p.user_id
      WHERE p.id::text = ${text} OR p.user_id::text = ${text} OR strpos(lower(u.email), ${text}) > 0
        OR EXISTS (SELECT 1 FROM ads_promoter_websites w WHERE w.promoter_id = p.id AND strpos(lower(w.domain), ${text}) > 0)
      ORDER BY u.email, p.id LIMIT 20`);
    return { status: 'success', data: rowsOf(result) };
  }

  /** Everything staff need to answer a ticket about one account. Promoters never receive this. */
  @Get('admin/ads/traffic-quality/publishers/:promoterId')
  @UseGuards(AdsAccessGuard)
  @AdsRoles('ads_admin', 'super_admin', 'ads_finance')
  async getPublisherDetail(@Param('promoterId') promoterId: string) {
    requireId(promoterId, 'promoterId');
    const read = async (query: any) => rowsOf(await this.db.execute(query));
    const [account] = await read(sql`SELECT p.id, p.display_name, u.email, p.trust_score, p.is_suspended, p.suspension_reason, p.created_at
      FROM ads_promoters p JOIN users u ON u.id = p.user_id WHERE p.id = ${promoterId}::uuid`);
    if (!account) throw new NotFoundException('Publisher not found');
    const [websites, clicks, reasons, cohorts, scoreHistory, assessments] = await Promise.all([
      read(sql`SELECT id, domain, trust_score, policy_status FROM ads_promoter_websites WHERE promoter_id = ${promoterId}::uuid ORDER BY domain`),
      read(sql`SELECT count(*)::int AS total, (count(*) FILTER (WHERE is_valid))::int AS accepted, (count(*) FILTER (WHERE NOT is_valid))::int AS rejected
        FROM ads_interactions WHERE promoter_id = ${promoterId}::uuid AND type = 'click' AND created_at >= now() - interval '30 days'`),
      read(sql`SELECT coalesce(i.invalid_reason, 'UNKNOWN') AS reason, w.domain, count(*)::int AS clicks, max(i.created_at) AS last_at
        FROM ads_interactions i LEFT JOIN ads_promoter_websites w ON w.id = i.website_id
        WHERE i.promoter_id = ${promoterId}::uuid AND i.type = 'click' AND NOT i.is_valid AND i.created_at >= now() - interval '30 days'
        GROUP BY 1, 2 ORDER BY 3 DESC, 1 LIMIT 100`),
      read(sql`SELECT c.*, w.domain, r.email AS reviewer_email, a.high_signals, a.supporting_signals, a.visitor_count, a.click_count
        FROM ads_click_quarantine_cohorts c JOIN ads_publisher_traffic_assessments a ON a.id = c.assessment_id
        LEFT JOIN ads_promoter_websites w ON w.id = c.website_id LEFT JOIN users r ON r.id = c.resolved_by
        WHERE c.promoter_id = ${promoterId}::uuid ORDER BY c.created_at DESC LIMIT 50`),
      read(sql`SELECT h.entity_type, w.domain, h.from_state, h.to_state, h.reason, h.created_at, r.email AS actor_email
        FROM ads_supply_state_history h LEFT JOIN ads_promoter_websites w ON w.id = h.entity_id LEFT JOIN users r ON r.id = h.actor_id
        WHERE h.dimension = 'trust_score' AND (h.entity_id = ${promoterId}::uuid OR w.promoter_id = ${promoterId}::uuid)
        ORDER BY h.created_at DESC LIMIT 100`),
      read(sql`SELECT * FROM ads_publisher_traffic_assessments WHERE promoter_id = ${promoterId}::uuid ORDER BY created_at DESC LIMIT 50`),
    ]);
    return { status: 'success', data: { account, websites, clicksLast30Days: clicks[0], rejectedByReason: reasons, cohorts, scoreHistory, assessments } };
  }

  @Post('admin/ads/traffic-quality/quarantine/:cohortId/resolve')
  @UseGuards(AdsAccessGuard)
  @AdsRoles('ads_admin', 'super_admin')
  async resolveQuarantine(
    @Param('cohortId') cohortId: string,
    @Body() body: { decision?: 'approved' | 'rejected'; note?: string },
    @Req() req: any,
  ) {
    const decision = body?.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new BadRequestException('Decision must be approved or rejected');
    }
    requireId(cohortId, 'cohortId');
    const note = trimmed(body.note);
    if (decision === 'rejected' && note.length < 10) {
      throw new BadRequestException('Explain the rejection in at least 10 characters');
    }
    const reviewerId = signedInUser(req);
    const resolved = await this.db.transaction((tx: any) => this.decide(tx, cohortId, decision, note, reviewerId));
    return { status: 'success', data: resolved };
  }

  /** Records a decision once. The 5-minute job then bills approved clicks or cancels rejected ones. */
  private async decide(tx: any, cohortId: string, decision: 'approved' | 'rejected', note: string, reviewerId: string) {
    await tx.execute(sql`set local lock_timeout='5s'`);
    await tx.execute(sql`set local statement_timeout='8s'`);
    const [cohort] = rowsOf(await tx.execute(sql`SELECT * FROM ads_click_quarantine_cohorts
      WHERE id = ${cohortId}::uuid AND status = 'pending_review' FOR UPDATE`));
    if (!cohort) throw new NotFoundException('Pending quarantine cohort not found');
    await this.refuseOwnReview(tx, cohort, reviewerId);
    const [updated] = rowsOf(await tx.execute(sql`UPDATE ads_click_quarantine_cohorts
      SET status = ${decision}, resolved_by = ${reviewerId}::uuid, resolution_note = ${note}, resolved_at = now()
      WHERE id = ${cohortId}::uuid RETURNING *`));
    if (decision === 'rejected') {
      const change = { requestId: cohortId, actorId: reviewerId, reason: 'Held clicks rejected after review' };
      await changeTrustScore(tx, { ...change, entity: 'website', id: cohort.website_id, delta: TRUST_SCORE.rejectedWebsite });
      await changeTrustScore(tx, { ...change, entity: 'promoter', id: cohort.promoter_id, delta: TRUST_SCORE.rejectedPromoter });
    }
    return updated;
  }

  private async refuseOwnReview(tx: any, cohort: any, reviewerId: string) {
    const [interest] = rowsOf(await tx.execute(sql`SELECT
      EXISTS (SELECT 1 FROM ads_promoters p WHERE p.id = ${cohort.promoter_id}::uuid AND p.user_id = ${reviewerId}::uuid)
      OR EXISTS (SELECT 1 FROM ads_click_hold_events h JOIN ads_interactions i ON i.id = h.event_id
        JOIN ads_serves s ON s.id = i.serve_id JOIN ads_campaigns c ON c.id = s.campaign_id
        WHERE h.cohort_id = ${cohort.id}::uuid AND c.advertiser_id = ${reviewerId}::uuid) AS own`));
    if (interest?.own) throw new ForbiddenException('You cannot review clicks on your own website or campaign');
  }

  /**
   * Corrects a mistaken rejection, for example after a Help & Support ticket. It gives back the lost score once.
   * The clicks stay unpaid, because the advertiser's reserved money was already released.
   */
  @Post('admin/ads/traffic-quality/quarantine/:cohortId/restore-score')
  @UseGuards(AdsAccessGuard)
  @AdsRoles('ads_admin', 'super_admin')
  async restoreScore(@Param('cohortId') cohortId: string, @Body() body: { note?: string }, @Req() req: any) {
    requireId(cohortId, 'cohortId');
    const note = trimmed(body?.note);
    if (note.length < 10) throw new BadRequestException('Explain the correction in at least 10 characters');
    const reviewerId = signedInUser(req);
    await this.db.transaction(async (tx: any) => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);
      const [cohort] = rowsOf(await tx.execute(sql`SELECT * FROM ads_click_quarantine_cohorts
        WHERE id = ${cohortId}::uuid AND status = 'rejected' FOR UPDATE`));
      if (!cohort) throw new NotFoundException('Rejected review not found');
      await this.refuseOwnReview(tx, cohort, reviewerId);
      const marker = `Correction of review ${cohortId}: `;
      const [done] = rowsOf(await tx.execute(sql`SELECT 1 FROM ads_supply_state_history
        WHERE dimension = 'trust_score' AND entity_id = ${cohort.website_id}::uuid AND starts_with(reason, ${marker}) LIMIT 1`));
      if (done) throw new ConflictException('This score was already restored');
      await restoreTrustScore(tx, cohortId, randomUUID(), reviewerId, marker + note);
    });
    return { status: 'success' };
  }
}

import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';

type Transaction = Parameters<Parameters<NodePgDatabase<typeof s>['transaction']>[0]>[0];
const REVIEW_REASONS: Record<string, string> = {
  'Settlement generation is under rejection review': 'being_rejected',
  'Publisher is not eligible for clearance': 'promoter_suspended',
  'Publisher account is not active': 'account_not_active',
  'A website these earnings came from is suspended': 'website_suspended',
  'Some of these clicks are held for traffic review': 'clicks_held',
  'Claimed activity requires fraud reconciliation': 'invalid_clicks',
};
@Injectable()
export class AdClearanceService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof s>) {}
  /** The "Withdrawal approvals" permission, read from the database every time. A removed permission stops at once. */
  async authorize(actor: string, tx: any) {
    if (typeof actor !== 'string' || !(await s.readPlatformRoles(tx, actor, 'auth_finance', true)).includes('super_admin')) throw new ForbiddenException('The Withdrawal approvals permission is required');
  }
  private async context(tx: any, itemId: string, actor: string | null) {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`set local statement_timeout = '8s'`);
    if (actor) await this.authorize(actor, tx);
    const [lookup] = await tx.select().from(s.adsPromoterSettlementItems).where(eq(s.adsPromoterSettlementItems.id, itemId));
    if (!lookup) throw new NotFoundException('Settlement item not found');
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`set local statement_timeout = '8s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ads-escrow:${lookup.campaignId}`},0))`);
    const [item] = await tx.select().from(s.adsPromoterSettlementItems).where(eq(s.adsPromoterSettlementItems.id, itemId)).for('update');
    const [receipt] = await tx.select().from(s.billingTransactions).where(eq(s.billingTransactions.id, item.billingTransactionId!)).for('update');
    let meta: any;
    try { meta = JSON.parse(receipt?.metadata || '{}'); } catch { throw new ConflictException('Settlement receipt invalid'); }
    const [campaign] = await tx.select().from(s.adsCampaigns).where(eq(s.adsCampaigns.id, item.campaignId)).for('share');
    const [promoter] = await tx.select().from(s.adsPromoters).where(eq(s.adsPromoters.id, item.promoterId)).for('share');
    if (!receipt || !campaign || !promoter || receipt.provider !== 'internal' || receipt.type !== 'ads_earning' ||
      meta.version !== 3 || meta.kind !== 'funded_ad_earning' || meta.itemId !== item.id || meta.batchId !== item.batchId ||
      meta.campaignId !== item.campaignId || meta.promoterId !== item.promoterId || receipt.userId !== promoter.userId ||
      receipt.amountUsdCents !== item.earnedUsdCents || receipt.grossAmountUsdCents !== item.billedUsdCents ||
      !Number.isSafeInteger(item.earnedUsdCents) || item.earnedUsdCents < 0 || item.earnedUsdCents > 2147483647 ||
      receipt.idempotencyKey !== `ads-earning:v3:${item.id}`) throw new ConflictException('Settlement proof requires reconciliation');
    if (actor && [promoter.userId, campaign.advertiserId].includes(actor)) throw new ForbiddenException('Financial beneficiaries cannot review their settlement');
    if (!item.holdExpiresAt || item.holdExpiresAt > new Date()) throw new ConflictException('The 72-hour clearance hold has not expired');
    return { item, receipt, meta, promoter, campaign };
  }

  async prepare(actor: string, itemId: string, evidenceId: string) {
    actor = typeof actor === 'string' ? actor.toLowerCase() : '';
    itemId = itemId.toLowerCase();
    if (typeof evidenceId !== 'string' || !evidenceId.trim() || evidenceId.length > 200) throw new BadRequestException('A fraud-review evidence reference is required');
    return this.db.transaction(async tx => {
      const { item, receipt } = await this.context(tx, itemId, actor);
      if (item.clearanceStatus !== 'pending' || receipt.status !== 'pending') throw new ConflictException('Settlement is not awaiting clearance');
      const [draft] = await tx.insert(s.billingProviderEvents).values({ provider: 'paystack', reference: `internal.ad.clearance:${itemId}`,
        eventType: 'internal.ad.clearance', rawPayload: { version: 3, itemId, evidenceId: evidenceId.trim(), preparedBy: actor,
          preparedAt: new Date().toISOString(), amountUsdCents: item.earnedUsdCents, billedUsdCents: item.billedUsdCents }, processed: false }).onConflictDoNothing().returning();
      if (!draft) throw new ConflictException('An immutable clearance review already exists');
      return { draftId: draft.id, itemId, status: 'pending_review' };
    });
  }

  async read(actor: string, itemId: string) {
    actor = typeof actor === 'string' ? actor.toLowerCase() : '';
    itemId = itemId.toLowerCase();
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await this.authorize(actor, tx);
      const [item] = await tx.select().from(s.adsPromoterSettlementItems).where(eq(s.adsPromoterSettlementItems.id, itemId));
      if (!item) throw new NotFoundException('Settlement item not found');
      const [draft] = await tx.select().from(s.billingProviderEvents).where(and(
        eq(s.billingProviderEvents.provider, 'paystack'), eq(s.billingProviderEvents.reference, `internal.ad.clearance:${itemId}`)));
      return { itemId, batchId: item.batchId, earnedUsdCents: item.earnedUsdCents, billedUsdCents: item.billedUsdCents,
        clearanceStatus: item.clearanceStatus, holdExpiresAt: item.holdExpiresAt,
        review: draft ? { draftId: draft.id, processed: draft.processed, evidence: draft.rawPayload } : null };
    });
  }

  async approve(actor: string, itemId: string, draftId: string) {
    actor = typeof actor === 'string' ? actor.toLowerCase() : '';
    itemId = itemId.toLowerCase();
    return this.db.transaction(async tx => {
      const context = await this.context(tx, itemId, actor), { item, receipt, meta, promoter, campaign } = context;
      await this.assertNoRejection(tx, meta.escrowId, promoter.id);
      const [draft] = await tx.select().from(s.billingProviderEvents).where(and(eq(s.billingProviderEvents.id, draftId),
        eq(s.billingProviderEvents.provider, 'paystack'), eq(s.billingProviderEvents.reference, `internal.ad.clearance:${itemId}`))).for('update');
      const proof = draft?.rawPayload as any;
      if (!draft || proof?.version !== 3 || proof.itemId !== itemId || proof.amountUsdCents !== item.earnedUsdCents ||
        proof.billedUsdCents !== item.billedUsdCents || !proof.evidenceId || proof.preparedBy === actor) throw new ForbiddenException('Independent matching clearance review required');
      await this.authorize(proof.preparedBy, tx);
      if ([promoter.userId, campaign.advertiserId].includes(proof.preparedBy)) throw new ForbiddenException('Financial beneficiaries cannot review their settlement');
      if (draft.processed && item.clearanceStatus === 'cleared' && receipt.status === 'completed') return { itemId, status: 'cleared', replayed: true };
      if (draft.processed || item.clearanceStatus !== 'pending' || receipt.status !== 'pending') throw new ConflictException('Clearance state requires reconciliation');
      return this.credit(tx, context, { draftId: draft.id, preparedBy: proof.preparedBy, reviewedBy: actor, evidenceId: proof.evidenceId });
    });
  }

  private async assertNoRejection(tx: any, escrowId: string, promoterId: string) {
    const [rejection] = await tx.select().from(s.billingProviderEvents).where(and(
      eq(s.billingProviderEvents.provider, 'paystack'), eq(s.billingProviderEvents.eventType, 'internal.ad.rejection'),
      sql`${s.billingProviderEvents.errorMessage} is distinct from 'review_dismissed'`,
      sql`${s.billingProviderEvents.reference} like ${'internal.ad.rejection:' + escrowId + ':' + promoterId + ':%'}`));
    if (rejection) throw new ConflictException('Settlement generation is under rejection review');
  }
  /** Settlement refuses a suspended website. One suspended during the 72 hours must not be paid without a person looking. */
  private async assertNoSuspendedWebsite(tx: any, escrowId: string, promoterId: string) {
    const suspended: any = await tx.execute(sql`SELECT 1 FROM ads_settlement_claims c JOIN ads_interactions e ON e.id=c.interaction_id JOIN ads_serves v ON v.id=c.serve_id
      LEFT JOIN ads_placements p ON p.id=v.placement_id JOIN ads_promoter_websites w ON w.id IN (e.website_id,v.website_id,p.website_id)
      WHERE c.escrow_id=${escrowId}::uuid AND c.promoter_id=${promoterId}::uuid AND w.is_suspended LIMIT 1`);
    if ((suspended.rows ?? suspended).length) throw new ConflictException('A website these earnings came from is suspended');
  }
  /** Every fraud check runs here, for people and for the automatic release alike. Then the earning is paid into the wallet once. */
  private async credit(tx: Transaction, { item, receipt, meta, promoter }: Awaited<ReturnType<AdClearanceService['context']>>, proof: { draftId: string; preparedBy: string; reviewedBy: string; evidenceId: string }) {
      const itemId = item.id;
      if (!promoter.isActive || promoter.isSuspended) throw new ConflictException('Publisher is not eligible for clearance');
      const [beneficiary] = await tx.select({ status: s.users.status }).from(s.users).where(eq(s.users.id, promoter.userId)).for('share');
      if (beneficiary?.status !== 'ACTIVE') throw new ConflictException('Publisher account is not active');
      const [batch] = await tx.select().from(s.adsSettlementBatches).where(eq(s.adsSettlementBatches.id, item.batchId));
      const [spend] = await tx.select().from(s.billingTransactions).where(eq(s.billingTransactions.reference, `ads-spend-v3-${item.batchId}`));
      if (batch?.status !== 'completed' || spend?.status !== 'completed' || spend.type !== 'ads_spend' || spend.amountUsdCents !== batch.totalDebitedUsdCents) {
        throw new ConflictException('Funded batch receipt required');
      }
      // Review covers all preceding claimed events for this publisher/escrow, including carried fractions.
      const claims = await tx.select({ event: s.adsInteractions }).from(s.adsSettlementClaims)
        .innerJoin(s.adsInteractions, eq(s.adsInteractions.id, s.adsSettlementClaims.interactionId))
        .where(and(eq(s.adsSettlementClaims.escrowId, meta.escrowId), eq(s.adsSettlementClaims.promoterId, promoter.id),
          // Keep PostgreSQL microsecond precision; a JS Date truncates this boundary.
          lte(s.adsSettlementClaims.createdAt, sql`(select created_at from ads_promoter_settlement_items where id = ${item.id})`)))
        .for('share', { of: s.adsInteractions });
      if (!claims.length || claims.some(({ event }) => event.verificationVersion !== 2)) {
        throw new ConflictException('Claimed activity requires fraud reconciliation');
      }
      // A held click pauses payout. After a rejection, the formal rejection must be recorded first.
      const held = claims.filter(({ event }) => event.isValid).map(({ event }) => event.id);
      if (held.length) {
        const [waiting] = await tx.select({ id: s.adsClickHoldEvents.eventId }).from(s.adsClickHoldEvents)
          .innerJoin(s.adsClickQuarantineCohorts, eq(s.adsClickQuarantineCohorts.id, s.adsClickHoldEvents.cohortId))
          .where(and(inArray(s.adsClickHoldEvents.eventId, held), ne(s.adsClickQuarantineCohorts.status, 'approved'))).limit(1);
        if (waiting) throw new ConflictException('Some of these clicks are held for traffic review');
      }
      if (claims.some(({ event }) => !event.isValid && event.id === meta.settlementClaimId)) {
        throw new ConflictException('Claimed activity requires fraud reconciliation');
      }
      const priorInvalidIds = claims
        .filter(({ event }) => !event.isValid && event.id !== meta.settlementClaimId)
        .map(({ event }) => event.id);
      if (priorInvalidIds.length) {
        const reconciledRows = await tx
          .select({
            eventId: sql<string>`(${s.billingProviderEvents.rawPayload}->>'eventId')`,
            rebateCents: sql<number>`coalesce((${s.billingProviderEvents.rawPayload}->>'rebateUsdCents')::int, 0)`,
            assessmentId: sql<string>`(${s.billingProviderEvents.rawPayload}->>'assessmentId')`,
          })
          .from(s.billingProviderEvents)
          .where(
            and(
              eq(s.billingProviderEvents.provider, 'paystack'),
              eq(s.billingProviderEvents.eventType, 'internal.ad.rejection'),
              eq(s.billingProviderEvents.processed, true),
              sql`${s.billingProviderEvents.reference} like ${'internal.ad.event_rejection:' + meta.escrowId + ':' + promoter.id + ':%'}`,
              inArray(sql`(${s.billingProviderEvents.rawPayload}->>'eventId')`, priorInvalidIds),
            ),
          )
          .orderBy(sql`${s.billingProviderEvents.createdAt} asc`, sql`${s.billingProviderEvents.id} asc`);
        const reconciledByEvent = new Map(reconciledRows.map((row) => [row.eventId, row]));
        for (const priorId of priorInvalidIds) {
          const proofRow = reconciledByEvent.get(priorId);
          if (!proofRow) throw new ConflictException('Claimed activity requires fraud reconciliation');
          if ((proofRow.rebateCents ?? 0) > 0) {
            const [creditTx] = await tx
              .select({ id: s.billingTransactions.id })
              .from(s.billingTransactions)
              .where(
                and(
                  eq(s.billingTransactions.type, 'internal_credit'),
                  eq(s.billingTransactions.status, 'completed'),
                  eq(s.billingTransactions.idempotencyKey, `ads-rejection:v1:event:${priorId}:${proofRow.assessmentId}`),
                ),
              )
              .limit(1);
            if (!creditTx) throw new ConflictException('Claimed activity requires fraud reconciliation');
          }
        }
      }
      await tx.insert(s.billingWallets).values({ userId: promoter.userId }).onConflictDoNothing({ target: s.billingWallets.userId });
      const [wallet] = await tx.select().from(s.billingWallets).where(eq(s.billingWallets.userId, promoter.userId)).for('update');
      const balance = wallet.balanceUsdCents + item.earnedUsdCents;
      if (!Number.isSafeInteger(balance) || wallet.balanceUsdCents < 0 || balance > 2147483647) throw new ConflictException('Publisher wallet limit exceeded');
      const now = new Date();
      let finalBalance = balance, availableEarnings = item.earnedUsdCents;
      const offsets: { penaltyId: string; amountUsdCents: number }[] = [];
      const penalties = await tx.select().from(s.adsPromoterPenalties).where(and(
        eq(s.adsPromoterPenalties.promoterId, promoter.id),
        inArray(s.adsPromoterPenalties.reasonCode, ['funded_claim_chain_rejected', 'invalidated_click_event']),
        sql`${s.adsPromoterPenalties.status} in ('outstanding','partially_recovered')`))
        .orderBy(asc(s.adsPromoterPenalties.createdAt), asc(s.adsPromoterPenalties.id)).for('update');
      for (const penalty of penalties) {
        if (!availableEarnings) break;
        const [rejection] = await tx.select().from(s.billingProviderEvents).where(and(
          eq(s.billingProviderEvents.id, penalty.id), eq(s.billingProviderEvents.provider, 'paystack'),
          eq(s.billingProviderEvents.eventType, 'internal.ad.rejection'), eq(s.billingProviderEvents.processed, true)));
        const evidence = rejection?.rawPayload as any;
        const debt = evidence?.snapshot?.items?.filter((row: any) => row.released).reduce((sum: number, row: any) => sum + row.earned, 0);
        if (!evidence || evidence.version !== 1 || evidence.promoterId !== promoter.id || !evidence.evidenceId ||
          debt !== penalty.penaltyAmountUsdCents || !Number.isSafeInteger(debt) || debt < 0 ||
          !Number.isSafeInteger(penalty.recoveredAmountUsdCents) || penalty.recoveredAmountUsdCents < 0 || penalty.recoveredAmountUsdCents > debt) {
          throw new ConflictException('Recovery debt requires reconciliation');
        }
        const amount = Math.min(availableEarnings, debt - penalty.recoveredAmountUsdCents);
        if (!amount) throw new ConflictException('Recovery status requires reconciliation');
        const recovered = penalty.recoveredAmountUsdCents + amount;
        await tx.insert(s.billingTransactions).values({ userId: promoter.userId, provider: 'internal', type: 'internal_debit', status: 'completed',
          amountUsdCents: amount, balanceBeforeUsdCents: finalBalance, balanceAfterUsdCents: finalBalance - amount,
          reference: `ads-recovery-v1-${penalty.id}-${item.id}`, idempotencyKey: `ads-recovery:v1:${penalty.id}:${item.id}`,
          metadata: JSON.stringify({ version: 1, kind: 'funded_ad_recovery', penaltyId: penalty.id, itemId: item.id, promoterId: promoter.id }) });
        await tx.update(s.adsPromoterPenalties).set({ recoveredAmountUsdCents: recovered,
          status: recovered === debt ? 'fully_recovered' : 'partially_recovered', updatedAt: now }).where(eq(s.adsPromoterPenalties.id, penalty.id));
        if (recovered === debt) {
          const recoveredIds = evidence.snapshot.items.filter((row: any) => row.released && typeof row.id === 'string').map((row: any) => row.id);
          if (recoveredIds.length) await tx.update(s.adsPromoterSettlementItems).set({ clearanceStatus: 'clawed_back' })
            .where(and(inArray(s.adsPromoterSettlementItems.id, recoveredIds), eq(s.adsPromoterSettlementItems.clearanceStatus, 'recovery_pending')));
        }
        availableEarnings -= amount; finalBalance -= amount; offsets.push({ penaltyId: penalty.id, amountUsdCents: amount });
      }
      await tx.update(s.billingWallets).set({ balanceUsdCents: finalBalance, version: sql`${s.billingWallets.version} + 1`, updatedAt: now }).where(eq(s.billingWallets.id, wallet.id));
      await tx.update(s.billingTransactions).set({ status: 'completed', balanceBeforeUsdCents: wallet.balanceUsdCents, balanceAfterUsdCents: balance,
        metadata: JSON.stringify({ ...meta, clearance: { draftId: proof.draftId, preparedBy: proof.preparedBy, reviewedBy: proof.reviewedBy, evidenceId: proof.evidenceId,
          clearedAt: now.toISOString(), recoveryOffsets: offsets, availableEarningsUsdCents: availableEarnings } }), updatedAt: now })
        .where(eq(s.billingTransactions.id, receipt.id));
      await tx.update(s.adsPromoterSettlementItems).set({ status: 'credited', clearanceStatus: 'cleared', clearedAt: now }).where(eq(s.adsPromoterSettlementItems.id, itemId));
      await tx.update(s.adsSettlementBatches).set({ totalCreditedUsdCents: sql`${s.adsSettlementBatches.totalCreditedUsdCents} + ${item.earnedUsdCents}` }).where(eq(s.adsSettlementBatches.id, item.batchId));
      await tx.update(s.billingProviderEvents).set({ processed: true, processedAt: now }).where(eq(s.billingProviderEvents.id, proof.draftId));
      return { itemId, status: 'cleared', replayed: false };
  }

  /** Releases an earning that passes every check after its 72-hour hold. One that does not pass waits for people, with the reason. */
  async releaseAutomatically(itemId: string): Promise<'cleared' | 'needs_review' | 'skipped'> {
    try {
      return await this.db.transaction(async tx => {
        const context = await this.context(tx, itemId, null), { item, receipt } = context;
        if (item.clearanceStatus !== 'pending' || receipt.status !== 'pending') return 'skipped' as const;
        const reference = `internal.ad.clearance:${itemId}`, evidenceId = 'automatic-fraud-checks', actor = 'automatic';
        const [draft] = await tx.insert(s.billingProviderEvents).values({ provider: 'paystack', reference, eventType: 'internal.ad.clearance', processed: false,
          rawPayload: { version: 3, itemId, evidenceId, preparedBy: actor, preparedAt: new Date().toISOString(), amountUsdCents: item.earnedUsdCents, billedUsdCents: item.billedUsdCents } }).onConflictDoNothing().returning();
        // People already started to review this one, so they finish it.
        if (!draft) return 'skipped' as const;
        await this.assertNoRejection(tx, context.meta.escrowId, context.promoter.id);
        await this.assertNoSuspendedWebsite(tx, context.meta.escrowId, context.promoter.id);
        await this.credit(tx, context, { draftId: draft.id, preparedBy: actor, reviewedBy: actor, evidenceId });
        return 'cleared' as const;
      });
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const reason = REVIEW_REASONS[error.message] ?? 'records_do_not_match', reference = `internal.ad.auto_check:${itemId}`;
      await this.db.insert(s.billingProviderEvents).values({ provider: 'paystack', reference, eventType: 'internal.ad.auto_check', processed: false, rawPayload: { version: 1, itemId, checkedAt: new Date().toISOString() }, errorMessage: reason })
        .onConflictDoUpdate({ target: [s.billingProviderEvents.provider, s.billingProviderEvents.reference], set: { errorMessage: reason, rawPayload: { version: 1, itemId, checkedAt: new Date().toISOString() } } });
      return 'needs_review';
    }
  }
  /** Held earnings past 72 hours that nobody has started to review. Failed ones are checked again after 30 minutes. */
  async dueForRelease(limit = 50): Promise<string[]> {
    const result: any = await this.db.execute(sql`SELECT i.id FROM ads_promoter_settlement_items i JOIN billing_transactions t ON t.id=i.billing_transaction_id
      LEFT JOIN billing_provider_events c ON c.reference='internal.ad.auto_check:'||i.id::text
      WHERE i.clearance_status='pending' AND t.status='pending' AND i.hold_expires_at<=clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM billing_provider_events d WHERE d.reference='internal.ad.clearance:'||i.id::text)
      AND (c.id IS NULL OR (c.raw_payload->>'checkedAt')::timestamptz<clock_timestamp()-interval '30 minutes')
      ORDER BY (c.raw_payload->>'checkedAt')::timestamptz NULLS FIRST,i.hold_expires_at LIMIT ${limit}`);
    return (result.rows ?? result).map((row: any) => row.id);
  }
  /** Earnings that failed a check, for people with the permission. */
  async needsReview(actor: string) {
    await this.authorize(actor, this.db);
    const result: any = await this.db.execute(sql`SELECT i.id,i.earned_usd_cents,i.billed_usd_cents,i.hold_expires_at,i.campaign_id,i.promoter_id,c.error_message AS reason,
        ca.title AS campaign,u.email AS promoter_email,COALESCE(NULLIF(TRIM(p.full_name),''),NULLIF(TRIM(p.display_name),'')) AS promoter_name,
        advertiser_recognition_metadata(t.metadata)->>'escrowId' AS escrow_id,${actor}::uuid IN (pr.user_id,ca.advertiser_id) AS yours,
        r.id AS review_id,r.raw_payload->>'preparedBy' AS prepared_by,r.raw_payload->>'evidenceId' AS review_reason
      FROM billing_provider_events c JOIN ads_promoter_settlement_items i ON c.reference='internal.ad.auto_check:'||i.id::text
      JOIN billing_transactions t ON t.id=i.billing_transaction_id JOIN ads_campaigns ca ON ca.id=i.campaign_id JOIN ads_promoters pr ON pr.id=i.promoter_id
      JOIN users u ON u.id=pr.user_id LEFT JOIN individual_profiles p ON p.user_id=u.id
      LEFT JOIN LATERAL (SELECT * FROM billing_provider_events d WHERE d.event_type='internal.ad.rejection' AND NOT d.processed
        AND d.reference LIKE 'internal.ad.rejection:'||(advertiser_recognition_metadata(t.metadata)->>'escrowId')||':'||i.promoter_id::text||':%' ORDER BY d.created_at DESC LIMIT 1) r ON true
      WHERE c.event_type='internal.ad.auto_check' AND i.clearance_status='pending' AND t.status='pending' ORDER BY i.hold_expires_at LIMIT 201`);
    const rows = result.rows ?? result;
    return { more: rows.length > 200, items: rows.slice(0, 200).map((r: any) => ({ itemId: r.id, escrowId: r.escrow_id, promoterId: r.promoter_id, promoter: r.promoter_name ?? r.promoter_email, promoterEmail: r.promoter_email,
      campaign: r.campaign, earnedUsdCents: Number(r.earned_usd_cents), billedUsdCents: Number(r.billed_usd_cents), holdExpiresAt: new Date(r.hold_expires_at).toISOString(), reason: r.reason, yours: r.yours === true,
      rejection: r.review_id ? { draftId: r.review_id, reason: r.review_reason, preparedByYou: r.prepared_by === actor.toLowerCase() } : null })) };
  }
}

import { sql } from 'drizzle-orm';
import { DELETION_POLICY as policy } from './deletion-policy';

const rows = (r: any): any[] => r.rows ?? r;
export type BlockerCode = 'wallet_money' | 'small_balance' | 'wallet_debt' | 'open_deposit' | 'open_withdrawal' | 'card_return' | 'withdrawal_hold' | 'campaign_running' | 'campaign_money'
  | 'unsettled_ads' | 'publisher_earnings' | 'open_dispute' | 'traffic_review' | 'legal_hold' | 'penalty' | 'reward_payout' | 'subscription' | 'staff_role' | 'admin_computer' | 'sole_owner';
export interface Blocker { code: BlockerCode; count?: number; amountUsdCents?: number }

const exists = async (tx: any, table: string) => Boolean(rows(await tx.execute(sql`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS yes`))[0].yes);

/** Everything that must be finished before an account can close. Read again at every decision. */
export async function readBlockers(tx: any, userId: string, smallBalanceAgreed: boolean): Promise<Blocker[]> {
  const found: Blocker[] = [], id = sql`${userId}::uuid`;
  const [row] = rows(await tx.execute(sql`WITH mine AS (SELECT id FROM ads_campaigns WHERE advertiser_id=${id}), publisher AS (SELECT id FROM ads_promoters WHERE user_id=${id})
    SELECT
      (SELECT balance_usd_cents FROM billing_wallets WHERE user_id=${id})::integer AS balance,
      (SELECT locked_usd_cents FROM billing_wallets WHERE user_id=${id})::integer AS locked,
      (SELECT count(*) FROM billing_transactions WHERE user_id=${id} AND type='wallet_fund' AND status='pending' AND created_at>clock_timestamp()-${policy.openDepositMs}::bigint*interval '1 millisecond')::integer AS deposits,
      (SELECT count(*) FROM billing_withdrawal_requests WHERE user_id=${id} AND status IN ('pending','processing'))::integer
        +(SELECT count(*) FROM billing_transactions t WHERE t.user_id=${id} AND t.type='wallet_withdraw' AND t.status='pending'
          AND NOT EXISTS(SELECT 1 FROM billing_withdrawal_requests w WHERE w.transaction_id=t.id AND w.status IN ('pending','processing')))::integer AS withdrawals,
      (SELECT count(*) FROM ads_campaigns WHERE advertiser_id=${id} AND status IN ('active','paused','under_review','pending_manager_approval'))::integer AS campaigns,
      (SELECT COALESCE(sum(GREATEST(allocated_usd_cents-consumed_usd_cents-refunded_usd_cents,0)),0) FROM ads_campaign_escrows WHERE user_id=${id} AND (status='active' OR release_pending))::integer AS escrow,
      (SELECT count(*) FROM ads_campaign_escrows WHERE user_id=${id} AND release_pending)::integer AS releasing,
      (SELECT count(*) FROM ads_opportunity_reservations r WHERE NOT r.is_simulated AND r.settled_at IS NULL AND (r.state='CLAIMED' OR (r.state IN ('HELD','ISSUED') AND r.expires_at>clock_timestamp()))
        AND (r.campaign_id IN (SELECT id FROM mine) OR r.promoter_id IN (SELECT id FROM publisher)))::integer AS unsettled,
      (SELECT COALESCE(sum(earned_usd_cents),0) FROM ads_promoter_settlement_items WHERE promoter_id IN (SELECT id FROM publisher) AND (clearance_status IN ('pending','recovery_pending') OR status='pending'))::integer AS earnings,
      (SELECT count(*) FROM ads_promoter_settlement_items WHERE promoter_id IN (SELECT id FROM publisher) AND (clearance_status IN ('pending','recovery_pending') OR status='pending'))::integer AS earning_items,
      (SELECT count(*) FROM ads_disputes WHERE opened_by=${id} AND status IN ('open','under_review'))::integer AS disputes,
      (SELECT count(*) FROM ads_click_quarantine_cohorts WHERE promoter_id IN (SELECT id FROM publisher) AND status='pending_review')::integer AS reviews,
      (SELECT count(*) FROM ads_retention_holds WHERE active AND campaign_id IN (SELECT id FROM mine))::integer AS holds,
      (SELECT COALESCE(sum(penalty_amount_usd_cents-recovered_amount_usd_cents),0) FROM ads_promoter_penalties WHERE promoter_id IN (SELECT id FROM publisher) AND status IN ('outstanding','partially_recovered'))::integer AS penalties,
      (SELECT count(*) FROM rewards_redemptions WHERE user_id=${id} AND status IN ('requested','reserved','review_required','processing'))::integer AS redemptions,
      (SELECT count(*) FROM billing_subscriptions WHERE user_id=${id} AND status IN ('active','past_due','trialing'))::integer AS subscriptions,
      (SELECT count(*) FROM platform_user_role_grants WHERE user_id=${id} AND state='active' AND (expires_at IS NULL OR expires_at>clock_timestamp()))::integer AS roles,
      (SELECT count(*) FROM approval_computer_requests WHERE user_id=${id} AND state IN ('waiting','approved','registered','removing'))::integer AS computers,
      (SELECT count(*) FROM organization_members m JOIN organizations o ON o.id=m.organization_id AND o.status<>'DELETED' WHERE m.user_id=${id} AND m.role='OWNER' AND m.status='ACTIVE'
        AND NOT EXISTS(SELECT 1 FROM organization_members x WHERE x.organization_id=m.organization_id AND x.user_id<>m.user_id AND x.role='OWNER' AND x.status='ACTIVE')
        AND EXISTS(SELECT 1 FROM organization_members x WHERE x.organization_id=m.organization_id AND x.user_id<>m.user_id AND x.status='ACTIVE'))::integer AS owned`));
  const add = (code: BlockerCode, count: number, amountUsdCents?: number) => { if (count || amountUsdCents) found.push({ code, ...(count ? { count } : {}), ...(amountUsdCents ? { amountUsdCents } : {}) }); };
  const balance = Number(row.balance ?? 0), locked = Number(row.locked ?? 0);
  if (balance < 0) add('wallet_debt', 0, -balance);
  else if (locked > 0 || balance >= policy.smallBalanceUsdCents) add('wallet_money', 0, balance + locked);
  else if (balance > 0 && !smallBalanceAgreed) add('small_balance', 0, balance);
  add('open_deposit', row.deposits); add('open_withdrawal', row.withdrawals);
  add('campaign_running', row.campaigns); add('campaign_money', row.releasing, row.escrow);
  add('unsettled_ads', row.unsettled); add('publisher_earnings', row.earning_items, row.earnings);
  add('open_dispute', row.disputes); add('traffic_review', row.reviews); add('legal_hold', row.holds); add('penalty', 0, Math.max(row.penalties, 0));
  add('reward_payout', row.redemptions); add('subscription', row.subscriptions); add('staff_role', row.roles); add('admin_computer', row.computers); add('sole_owner', row.owned);
  // PLAN-0200 adds these two tables. They are checked as soon as they exist, whichever change is released first.
  if (await exists(tx, 'billing_card_returns')) add('card_return', rows(await tx.execute(sql`SELECT count(*)::integer AS n FROM billing_card_returns WHERE user_id=${id} AND status IN ('waiting','sending')`))[0].n);
  if (await exists(tx, 'billing_withdrawal_holds')) add('withdrawal_hold', rows(await tx.execute(sql`SELECT count(*)::integer AS n FROM billing_withdrawal_holds WHERE user_id=${id} AND lifted_at IS NULL`))[0].n);
  return found;
}

/** What the admin sees before deciding. Counts only, never the content. */
export async function readPreview(tx: any, userId: string) {
  const id = sql`${userId}::uuid`;
  const [row] = rows(await tx.execute(sql`WITH mine AS (SELECT id FROM ads_campaigns WHERE advertiser_id=${id}), publisher AS (SELECT id FROM ads_promoters WHERE user_id=${id})
    SELECT (SELECT count(*) FROM individual_profiles WHERE user_id=${id})::integer AS profile,
      (SELECT count(*) FROM refresh_tokens WHERE user_id=${id})::integer AS sessions,
      (SELECT count(*) FROM billing_saved_cards WHERE user_id=${id})::integer AS cards,
      (SELECT count(*) FROM billing_bank_accounts b WHERE b.user_id=${id} AND NOT EXISTS(SELECT 1 FROM billing_withdrawal_requests w WHERE w.bank_account_id=b.id))::integer AS "unusedBanks",
      (SELECT count(*) FROM support_tickets WHERE user_id=${id} AND category<>'billing')::integer AS tickets,
      (SELECT count(*) FROM mine)::integer AS campaigns,
      (SELECT count(*) FROM ads_creatives WHERE campaign_id IN (SELECT id FROM mine))::integer AS ads,
      (SELECT count(*) FROM ads_promoter_websites WHERE promoter_id IN (SELECT id FROM publisher))::integer
        +(SELECT count(*) FROM ads_promoter_apps WHERE promoter_id IN (SELECT id FROM publisher))::integer AS websites,
      (SELECT count(*) FROM billing_transactions WHERE user_id=${id})::integer AS payments,
      (SELECT count(*) FROM billing_bank_accounts b WHERE b.user_id=${id} AND EXISTS(SELECT 1 FROM billing_withdrawal_requests w WHERE w.bank_account_id=b.id))::integer AS "paidBanks",
      (SELECT count(*) FROM support_tickets WHERE user_id=${id} AND category='billing')::integer AS "billingTickets",
      (SELECT count(*) FROM rewards_points_ledger WHERE user_id=${id})::integer AS rewards`));
  const { payments, paidBanks, billingTickets, rewards, ...deleted } = row;
  return { deleted, kept: { payments, paidBanks, billingTickets, rewards, lockedRecord: (await movedMoney(tx, userId)) ? 1 : 0 } };
}

/** Real money in or out. Only these accounts keep a name, email and country in the locked record. */
export async function movedMoney(tx: any, userId: string): Promise<boolean> {
  return Boolean(rows(await tx.execute(sql`SELECT EXISTS(SELECT 1 FROM billing_transactions WHERE user_id=${userId}::uuid AND status IN ('completed','reversed','refunded')
    AND type IN ('wallet_fund','wallet_withdraw','subscription_charge','subscription_renewal','one_time_payment')) AS yes`))[0].yes);
}

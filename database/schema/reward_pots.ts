import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, bigint, integer, boolean, timestamp, primaryKey, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';
import { adsPromoterSettlementItems } from './ads_settlement_batches';
import { isAnyPlatformAdmin, readPlatformAccounts } from './platform_access';

/** PLAN-0234 phase 2. In the order refills fill them: bonus ads, points, $cfig, general reserve. */
export const REWARD_POTS = ['promotional_ad_reserve', 'rewards_fund_available', 'cfig_conversion_reserve', 'platform_operating_reserve'] as const;
export type RewardPot = (typeof REWARD_POTS)[number];
/** A publisher earns 55% of the ad credit spent on their site. One cent of credit can cost this many millionths of a dollar. */
const CREDIT_COST_MICROUSD = 5_500;
/** A place in the waiting list is kept this long after the person is told they can claim. */
export const CLAIM_PLACE_DAYS = 30;

const at = (name: string) => timestamp(name, { withTimezone: true });
export const rewardPots = pgTable('reward_pots', {
  pot: text('pot').primaryKey(), fillOrder: integer('fill_order').notNull(), targetCents: bigint('target_cents', { mode: 'number' }).notNull(),
  refillsPaused: boolean('refills_paused').notNull(), dailyLimitCents: bigint('daily_limit_cents', { mode: 'number' }), monthlyLimitCents: bigint('monthly_limit_cents', { mode: 'number' }),
  updatedAt: at('updated_at').notNull().defaultNow(),
});
export const rewardRefillState = pgTable('reward_refill_state', {
  id: boolean('id').primaryKey().default(true), sharePercent: integer('share_percent').notNull().default(25), allPaused: boolean('all_paused').notNull().default(false),
  carryMicrousd: bigint('carry_microusd', { mode: 'number' }).notNull().default(0), owedMicrousd: bigint('owed_microusd', { mode: 'number' }).notNull().default(0),
  startedAt: at('started_at').notNull().defaultNow(),
});
export const rewardRefillItems = pgTable('reward_refill_items', {
  settlementItemId: uuid('settlement_item_id').notNull().references(() => adsPromoterSettlementItems.id, { onDelete: 'restrict' }), kind: text('kind').notNull(),
  advertiserId: uuid('advertiser_id').notNull().references(() => users.id, { onDelete: 'restrict' }), crimfigShareCents: integer('crimfig_share_cents').notNull(),
  rewardMoneyCents: integer('reward_money_cents').notNull().default(0), amountMicrousd: bigint('amount_microusd', { mode: 'number' }).notNull(), createdAt: at('created_at').notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.settlementItemId, t.kind] }), index('reward_refill_items_advertiser_idx').on(t.advertiserId)]);
export const rewardPotMovements = pgTable('reward_pot_movements', {
  id: uuid('id').primaryKey().defaultRandom(), kind: text('kind').notNull(), fromPot: text('from_pot').references(() => rewardPots.pot), toPot: text('to_pot').references(() => rewardPots.pot),
  amountCents: bigint('amount_cents', { mode: 'number' }).notNull(), claimRequestId: uuid('claim_request_id'), createdAt: at('created_at').notNull().defaultNow(),
}, t => [index('reward_pot_movements_created_idx').on(t.createdAt)]);
export const rewardRefillPauses = pgTable('reward_refill_pauses', {
  requestId: uuid('request_id').primaryKey(), pot: text('pot').references(() => rewardPots.pot), paused: boolean('paused').notNull(), reason: text('reason').notNull(),
  actorId: uuid('actor_id').notNull().references(() => users.id, { onDelete: 'restrict' }), createdAt: at('created_at').notNull().defaultNow(),
});
export const rewardClaimWaits = pgTable('reward_claim_waits', {
  id: uuid('id').primaryKey().defaultRandom(), advertiserId: uuid('advertiser_id').notNull().references(() => users.id, { onDelete: 'restrict' }), milestoneId: text('milestone_id').notNull(),
  costCents: integer('cost_cents').notNull(), state: text('state').notNull().default('waiting'), askedAt: at('asked_at').notNull().defaultNow(), readyAt: at('ready_at'),
}, t => [uniqueIndex('reward_claim_waits_open_uq').on(t.advertiserId, t.milestoneId).where(sql`${t.state} = 'waiting'`), index('reward_claim_waits_order_idx').on(t.askedAt, t.id).where(sql`${t.state} = 'waiting'`)]);

type Tx = { execute: (query: any) => Promise<any> };
const rows = (result: any): any[] => result?.rows ?? result ?? [];
const cents = (value: unknown) => {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number)) throw new Error('A reward pot holds an amount that cannot be read');
  return number;
};
/** Every change to a pot holds these, always in this order and before any account lock. */
export async function lockRewardPots(tx: Tx) {
  for (const key of ['bonus-promo-reserve', 'platform-reserves-transfer', 'rewards-fund:USD']) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Money in the bonus ads pot that is already promised: unused claimed credit, views being checked, parts of a cent owed to publishers, and ads being shown now. */
export async function promisedBonusCents(tx: Tx): Promise<number> {
  const [row] = rows(await tx.execute(sql`SELECT ceil((
      coalesce((SELECT sum(remaining_credit_cents + reserved_credit_cents) FROM advertiser_bonus_credits), 0)::numeric * ${CREDIT_COST_MICROUSD}::int
      + coalesce((SELECT sum(promoter_earnings_microusd) FROM bonus_promo_impressions WHERE clearance_status = 'pending'), 0)::numeric
      + coalesce((SELECT sum(carry_microusd) FROM bonus_promo_promoter_carries), 0)::numeric
      + coalesce((SELECT count(*) * 275 FROM ads_serves s WHERE s.inventory_class = 'bonus_promo' AND s.served_at >= now() - interval '15 minutes'
          AND NOT EXISTS (SELECT 1 FROM bonus_promo_impressions b WHERE b.serve_id = s.id)), 0)::numeric
    ) / 10000)::bigint AS promised_cents`));
  return cents(row?.promised_cents);
}

export interface PotMoney { total: number; promised: number; keptForSafety: number; left: number }
/** What each pot holds. "Left" is the only money that can be given, moved out or used for a new claim. */
export async function readRewardPots(tx: Tx): Promise<Record<RewardPot, PotMoney>> {
  const [promo] = rows(await tx.execute(sql`SELECT remaining_promo_budget_cents AS total, reserved_liability_cents AS owed FROM advertiser_promo_budget ORDER BY updated_at DESC LIMIT 1`));
  const [fund] = rows(await tx.execute(sql`SELECT cash_balance_usd_cents AS total, available_usd_cents AS available, reserve_floor_usd_cents AS floor FROM rewards_fund WHERE currency = 'USD'`));
  const [cfig] = rows(await tx.execute(sql`SELECT available_cents AS available, reserved_cents AS reserved FROM cfig_conversion_reserve WHERE currency = 'USD'`));
  const [general] = rows(await tx.execute(sql`SELECT available_cents AS available FROM platform_operating_reserve WHERE currency = 'USD'`));
  const promised = Math.max(await promisedBonusCents(tx), cents(promo?.owed));
  const fundTotal = cents(fund?.total), fundAvailable = cents(fund?.available), floor = cents(fund?.floor);
  const only = (total: number): PotMoney => ({ total, promised: 0, keptForSafety: 0, left: total });
  return {
    promotional_ad_reserve: { total: cents(promo?.total), promised, keptForSafety: 0, left: Math.max(0, cents(promo?.total) - promised) },
    rewards_fund_available: { total: fundTotal, promised: fundTotal - fundAvailable, keptForSafety: Math.min(floor, fundAvailable), left: Math.max(0, fundAvailable - floor) },
    cfig_conversion_reserve: { total: cents(cfig?.available) + cents(cfig?.reserved), promised: cents(cfig?.reserved), keptForSafety: 0, left: cents(cfig?.available) },
    platform_operating_reserve: only(cents(general?.available)),
  };
}

/** What publishers earned, or people used, from a pot in the last days. Pots that are not in use yet show 0. */
export async function rewardPotUse(tx: Tx, pot: RewardPot, days: number): Promise<number> {
  if (pot === 'promotional_ad_reserve') {
    const [row] = rows(await tx.execute(sql`SELECT ceil(coalesce(sum(promoter_earnings_microusd), 0)::numeric / 10000)::bigint AS used FROM bonus_promo_impressions
      WHERE clearance_status <> 'invalidated' AND created_at >= now() - make_interval(days => ${days}::int)`));
    return cents(row?.used);
  }
  if (pot === 'rewards_fund_available') {
    const [row] = rows(await tx.execute(sql`SELECT coalesce(sum(amount_cents), 0)::bigint AS used FROM rewards_fund_ledger WHERE type = 'spend' AND created_at >= now() - make_interval(days => ${days}::int)`));
    return cents(row?.used);
  }
  return 0;
}
/** The bonus ads pot also keeps what is promised and 60 days of normal use, when that is more than its target. */
export async function fullAtCents(tx: Tx, pot: RewardPot, targetCents: number, money: PotMoney) {
  return pot === 'promotional_ad_reserve' ? Math.max(targetCents, money.promised + await rewardPotUse(tx, pot, 60)) : targetCents;
}

/** Adds to a pot, or takes from it when `amount` is negative. Nobody can take more than is left. Call with the pots locked. */
export async function changeRewardPot(tx: Tx, pot: RewardPot, amount: number, why: { ref: string; text: string; refill?: boolean }) {
  if (!Number.isSafeInteger(amount) || amount === 0) throw new Error('A pot changes by whole cents');
  if (amount < 0 && (await readRewardPots(tx))[pot].left < -amount) throw new Error('This pot does not have enough left');
  if (pot === 'platform_operating_reserve') await tx.execute(sql`INSERT INTO platform_operating_reserve AS r (currency, available_cents) VALUES ('USD', ${Math.max(0, amount)})
    ON CONFLICT (currency) DO UPDATE SET available_cents = r.available_cents + ${amount}, updated_at = now()`);
  else if (pot === 'cfig_conversion_reserve') await tx.execute(sql`INSERT INTO cfig_conversion_reserve AS r (currency, available_cents) VALUES ('USD', ${Math.max(0, amount)})
    ON CONFLICT (currency) DO UPDATE SET available_cents = r.available_cents + ${amount}, updated_at = now()`);
  else if (pot === 'promotional_ad_reserve') {
    const changed = rows(await tx.execute(sql`UPDATE advertiser_promo_budget SET total_allocated_cents = total_allocated_cents + ${amount}, remaining_promo_budget_cents = remaining_promo_budget_cents + ${amount}, updated_at = now()
      WHERE id = (SELECT id FROM advertiser_promo_budget ORDER BY updated_at DESC LIMIT 1) RETURNING id`));
    if (!changed.length) await tx.execute(sql`INSERT INTO advertiser_promo_budget (total_allocated_cents, remaining_promo_budget_cents) VALUES (${amount}, ${amount})`);
  } else {
    const [fund] = rows(await tx.execute(sql`UPDATE rewards_fund SET cash_balance_usd_cents = cash_balance_usd_cents + ${amount}, available_usd_cents = available_usd_cents + ${amount}, version = version + 1, updated_at = now()
      WHERE currency = 'USD' RETURNING id, cash_balance_usd_cents, available_usd_cents, allocated_usd_cents, funded_pending_usd_cents`));
    // The points pot is opened by an administrator first, because it has a safety amount.
    if (!fund) throw new Error('The points pot is not open');
    await tx.execute(sql`INSERT INTO rewards_fund_ledger (fund_id, type, amount_cents, from_bucket, to_bucket, cash_balance_after_cents, available_after_cents, allocated_after_cents, funded_pending_after_cents, source_ref, description)
      VALUES (${fund.id}::uuid, ${why.refill ? 'sweep_in' : amount > 0 ? 'adjust_in' : 'adjust_out'}::rewards_fund_ledger_type, ${Math.abs(amount)}, ${amount > 0 ? 'external' : 'available'}, ${amount > 0 ? 'available' : 'external'},
        ${fund.cash_balance_usd_cents}::bigint, ${fund.available_usd_cents}::bigint, ${fund.allocated_usd_cents}::bigint, ${fund.funded_pending_usd_cents}::bigint, ${why.ref}, ${why.text})`);
  }
}

/** What new claims may still cost under the limits two administrators agreed. Infinity when there is no limit. */
export async function claimLimitLeft(tx: Tx): Promise<number> {
  const [row] = rows(await tx.execute(sql`SELECT p.daily_limit_cents AS daily, p.monthly_limit_cents AS monthly,
      coalesce(sum(c.credit_cents) FILTER (WHERE c.claimed_at >= now() - interval '1 day'), 0) * ${CREDIT_COST_MICROUSD}::int / 10000.0 AS day_cost,
      coalesce(sum(c.credit_cents) FILTER (WHERE c.claimed_at >= now() - interval '30 days'), 0) * ${CREDIT_COST_MICROUSD}::int / 10000.0 AS month_cost
    FROM reward_pots p LEFT JOIN advertiser_bonus_credits c ON c.claimed_at >= now() - interval '30 days'
    WHERE p.pot = 'promotional_ad_reserve' GROUP BY p.pot`));
  if (!row) return 0;
  const left = (limit: unknown, used: unknown) => limit === null ? Infinity : Math.max(0, Math.floor(Number(limit) - Number(used)));
  return Math.min(left(row.daily, row.day_cost), left(row.monthly, row.month_cost));
}
/** What people who asked earlier will need. Their money cannot go to someone who asked later. */
export async function promisedToEarlierClaims(tx: Tx, advertiserId: string, milestoneId: string): Promise<number> {
  const [row] = rows(await tx.execute(sql`WITH own AS (SELECT asked_at, id FROM reward_claim_waits WHERE state = 'waiting' AND advertiser_id = ${advertiserId}::uuid AND milestone_id = ${milestoneId})
    SELECT coalesce(sum(w.cost_cents), 0)::bigint AS ahead FROM reward_claim_waits w WHERE w.state = 'waiting'
      AND NOT (w.advertiser_id = ${advertiserId}::uuid AND w.milestone_id = ${milestoneId})
      AND NOT EXISTS (SELECT 1 FROM own WHERE (own.asked_at, own.id) < (w.asked_at, w.id))`));
  return cents(row?.ahead);
}

/** Platform Admins with the Ads Finance or the Withdrawal approvals permission. They approve changes and pause refills. */
export async function rewardApproverIds(tx: Tx): Promise<string[]> {
  const finance = await readPlatformAccounts(tx, 'ads_finance', 'ads'), canOpenPage = new Set([...await readPlatformAccounts(tx, 'super_admin', 'ads'), ...finance]), approvers: string[] = [];
  for (const id of new Set([...await readPlatformAccounts(tx, 'super_admin', 'auth_finance'), ...finance])) if (canOpenPage.has(id) && await isAnyPlatformAdmin(tx, id)) approvers.push(id);
  return approvers;
}

import { createHash } from 'node:crypto';

/** PLAN-0191. Reviewed in source control. Environment variables cannot change these limits. */
export const MONEY_ACTION_POLICY = Object.freeze({
  /** Most money in one reserve transfer or seed entry: $500. */
  perActionUsdCents: 50_000,
  /** Most money in any 24 hours across all reserve transfers and seed entries, for all administrators together: $1,000. */
  perDayUsdCents: 100_000,
  confirmationMinutes: 5,
});

const POOLS = ['platform_operating_reserve', 'promotional_ad_reserve', 'rewards_fund_available', 'cfig_conversion_reserve'];
const text = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.trim().length >= min && value.length <= max;
const cents = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export const MONEY_ACTION_KINDS = ['reserve_transfer', 'seed_commitment', 'operating_proceeds', 'switch_on', 'rate_set', 'rate_approve', 'reward_change_ask', 'reward_change_approve', 'reward_refills'] as const;
export type MoneyActionKind = (typeof MONEY_ACTION_KINDS)[number];
export type MoneyActionDetails = Record<string, unknown>;

/** PLAN-0234. What two administrators can change. Anything else, such as a cost typed by a browser, is refused. */
export type RewardChange =
  | { type: 'add_money'; pot: string; amountCents: number }
  | { type: 'move_money'; from: string; to: string; amountCents: number }
  | { type: 'pot_target'; pot: string; targetCents: number }
  | { type: 'refill_share'; percent: number }
  | { type: 'claim_limits'; dailyCents: number | null; monthlyCents: number | null };
const MOST_TARGET_CENTS = 10_000_000;
const limit = (value: unknown) => value === null || (cents(value) && value <= MOST_TARGET_CENTS);
/** The exact parts of a valid change, or null. A change with any extra field is not valid. */
export function rewardChangeParts(value: unknown): unknown[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>, has = (...keys: string[]) => Object.keys(c).sort().join() === ['type', ...keys].sort().join(), pot = (key: unknown) => POOLS.includes(key as string);
  const amount = cents(c.amountCents) && c.amountCents <= MONEY_ACTION_POLICY.perActionUsdCents;
  if (c.type === 'add_money' && has('pot', 'amountCents') && pot(c.pot) && amount) return [c.type, c.pot, c.amountCents];
  if (c.type === 'move_money' && has('from', 'to', 'amountCents') && pot(c.from) && pot(c.to) && c.from !== c.to && amount) return [c.type, c.from, c.to, c.amountCents];
  if (c.type === 'pot_target' && has('pot', 'targetCents') && pot(c.pot) && Number.isSafeInteger(c.targetCents) && (c.targetCents as number) >= 0 && (c.targetCents as number) <= MOST_TARGET_CENTS) return [c.type, c.pot, c.targetCents];
  if (c.type === 'refill_share' && has('percent') && Number.isSafeInteger(c.percent) && (c.percent as number) >= 0 && (c.percent as number) <= 100) return [c.type, c.percent];
  if (c.type === 'claim_limits' && has('dailyCents', 'monthlyCents') && limit(c.dailyCents) && limit(c.monthlyCents) && (c.dailyCents === null || c.monthlyCents === null || (c.dailyCents as number) <= (c.monthlyCents as number))) return [c.type, c.dailyCents, c.monthlyCents];
  return null;
}

/**
 * Fingerprint of exactly what the administrator confirms. The Auth API saves it with the code check and the Ads or
 * Billing API compares it before anything changes, so both must build it here. Returns null when the details are not valid.
 */
export function moneyActionDigest(kind: MoneyActionKind, details: MoneyActionDetails | null | undefined): string | null {
  const d = details ?? {};
  let parts: unknown[] | null = null;
  if (kind === 'reserve_transfer' && POOLS.includes(d.fromReserve as string) && POOLS.includes(d.toReserve as string)
    && d.fromReserve !== d.toReserve && cents(d.amountCents) && text(d.reason, 3, 500))
    parts = [d.fromReserve, d.toReserve, d.amountCents, d.reason.trim()];
  if (kind === 'seed_commitment' && POOLS.includes(d.targetPool as string) && cents(d.amountCents)
    && text(d.commitmentRef, 3, 128) && text(d.reason, 3, 500))
    parts = [d.targetPool, d.amountCents, d.commitmentRef.trim(), d.reason.trim()];
  if (kind === 'operating_proceeds' && cents(d.amountCents) && text(d.sourceRef, 3, 128) && text(d.reason, 3, 500))
    parts = [d.amountCents, d.sourceRef.trim(), d.reason.trim()];
  if (kind === 'switch_on' && text(d.key, 1, 100) && text(d.reason, 3, 500)) parts = [d.key, d.reason.trim()];
  // PLAN-0200. The market rate in naira for $1, and the rate it replaces.
  if (kind === 'rate_set' && typeof d.rate === 'string' && /^[1-9]\d{1,5}(\.\d{1,2})?$/.test(d.rate) && (d.replaces === null || text(d.replaces, 36, 36)) && typeof d.largeChange === 'boolean')
    parts = [d.rate, d.replaces, d.largeChange];
  if (kind === 'rate_approve' && text(d.proposalId, 36, 36) && typeof d.rate === 'string' && /^[1-9]\d{1,5}\.\d{2}$/.test(d.rate)) parts = [d.proposalId, d.rate];
  // PLAN-0234. A change to the reward pots, its approval with the numbers the approver saw, and pausing refills.
  if (kind === 'reward_change_ask' && text(d.reason, 3, 500)) { const change = rewardChangeParts(d.change); parts = change && [change, d.reason.trim()]; }
  if (kind === 'reward_change_approve' && text(d.changeId, 36, 36) && typeof d.numbers === 'string' && /^[a-f0-9]{64}$/.test(d.numbers)) parts = [d.changeId, d.numbers];
  if (kind === 'reward_refills' && (d.pot === 'all' || POOLS.includes(d.pot as string)) && typeof d.paused === 'boolean' && text(d.reason, 3, 500)) parts = [d.pot, d.paused, d.reason.trim()];
  return parts && createHash('sha256').update(JSON.stringify(['money-action-v1', kind, ...parts])).digest('hex');
}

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

export const MONEY_ACTION_KINDS = ['reserve_transfer', 'seed_commitment', 'operating_proceeds', 'switch_on'] as const;
export type MoneyActionKind = (typeof MONEY_ACTION_KINDS)[number];
export type MoneyActionDetails = Record<string, unknown>;

/**
 * Fingerprint of exactly what the administrator confirms. The Auth API saves it with the code check and the Ads API
 * compares it before any money moves, so both must build it here. Returns null when the details are not valid.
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
  return parts && createHash('sha256').update(JSON.stringify(['money-action-v1', kind, ...parts])).digest('hex');
}

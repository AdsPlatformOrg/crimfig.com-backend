import { pgTable, uuid, numeric, jsonb, timestamp, pgEnum, index, text } from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * billing_exchange_rates
 *
 * Stores every fetched exchange rate snapshot.
 * Immutable — rows are only inserted, never updated.
 *
 * Every billing_transactions row references the exact rate row
 * used at the moment of a funding/withdrawal operation.
 *
 * `monierate` rows (PLAN-0200) price every payment and withdrawal. usd_to_ngn is the
 * midpoint, buy_rate is for payments to us and sell_rate is for withdrawals. A row with
 * refused_reason is not used for payments.
 * `manual` rows were set by a Platform Admin when there was no automatic rate. The newest good row of
 * these two sources counts. After 5 days without a new one, new payments and withdrawals wait.
 * `exchangerate_api` rows are the official rate, kept for comparison only.
 * Other source values are historical.
 */
export const exchangeRateSourceEnum = pgEnum('exchange_rate_source', [
  'frankfurter',
  'exchangerate_api',
  'stale_fallback',
  'monierate',
  'manual',
]);

export const billingExchangeRates = pgTable(
  'billing_exchange_rates',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    // 1 USD = usdToNgn NGN  (stored as text/numeric to preserve precision)
    usdToNgn: numeric('usd_to_ngn', { precision: 18, scale: 6 }).notNull(),

    source: exchangeRateSourceEnum('source').notNull(),

    // Set on monierate and manual rows only.
    buyRate: numeric('buy_rate', { precision: 18, scale: 6 }),
    sellRate: numeric('sell_rate', { precision: 18, scale: 6 }),
    officialRate: numeric('official_rate', { precision: 18, scale: 6 }),
    providerUpdatedAt: timestamp('provider_updated_at', { withTimezone: true }),
    refusedReason: text('refused_reason'),
    // The administrator who accepted a sudden change, or who set a manual rate. A refused row itself stays as it was.
    acceptedBy: uuid('accepted_by').references(() => users.id),
    // The administrator who asked for this rate by hand. Null for an automatic check.
    requestedBy: uuid('requested_by').references(() => users.id),

    // Raw API responses stored for full audit trail
    rawMainResponse: jsonb('raw_main_response'),
    rawFallbackResponse: jsonb('raw_fallback_response'),

    // When this rate was actually fetched from the API (or stale DB time)
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('billing_exchange_rates_fetched_at_idx').on(t.fetchedAt),
    index('billing_exchange_rates_source_fetched_idx').on(t.source, t.fetchedAt.desc()),
  ],
);

/** The last request to a paid rate provider. One row for each source. */
export const billingRateChecks = pgTable('billing_rate_checks', {
  source: text('source').primaryKey(),
  attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull(),
  outcome: text('outcome').notNull(),
});

export type BillingExchangeRate = typeof billingExchangeRates.$inferSelect;
export type NewBillingExchangeRate = typeof billingExchangeRates.$inferInsert;

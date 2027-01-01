import { sql } from 'drizzle-orm';
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { billingTransactions } from './billing_transactions';
import { users } from './users';

/** PLAN-0200. A Paystack dispute stops the account's withdrawals until staff lift it with a reason. */
export const billingWithdrawalHolds = pgTable('billing_withdrawal_holds', {
  id: uuid('id').primaryKey().defaultRandom(), userId: uuid('user_id').notNull().references(() => users.id),
  disputeId: text('dispute_id').notNull().unique(), reference: text('reference').notNull(),
  disputeStatus: text('dispute_status').notNull(), resolution: text('resolution'),
  placedAt: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  liftedAt: timestamp('lifted_at', { withTimezone: true }), liftedBy: uuid('lifted_by').references(() => users.id), liftReason: text('lift_reason'),
}, t => [index('billing_withdrawal_holds_open_idx').on(t.userId).where(sql`${t.liftedAt} is null`)]);

/** PLAN-0200. Unspent money from an international card goes back to that card only, after an administrator approves. */
export const billingCardReturns = pgTable('billing_card_returns', {
  id: uuid('id').primaryKey(), userId: uuid('user_id').notNull().references(() => users.id),
  depositId: uuid('deposit_id').notNull().references(() => billingTransactions.id),
  transactionId: uuid('transaction_id').notNull().unique().references(() => billingTransactions.id),
  depositReference: text('deposit_reference').notNull(), amountUsdCents: integer('amount_usd_cents').notNull(),
  amountNgnKobo: integer('amount_ngn_kobo').notNull(), feeNgnKobo: integer('fee_ngn_kobo').notNull(),
  status: text('status').notNull().default('waiting').$type<'waiting' | 'sending' | 'completed' | 'failed' | 'cancelled' | 'refused'>(),
  decidedBy: uuid('decided_by').references(() => users.id), decidedAt: timestamp('decided_at', { withTimezone: true }),
  refuseReason: text('refuse_reason'), providerRefundId: text('provider_refund_id').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('billing_card_returns_one_open_idx').on(t.depositId).where(sql`${t.status} in ('waiting', 'sending')`), index('billing_card_returns_user_idx').on(t.userId)]);

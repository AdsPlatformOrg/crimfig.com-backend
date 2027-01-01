import { boolean, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users';

const at = (name: string) => timestamp(name, { withTimezone: true });
const person = (name: string) => uuid(name).references(() => users.id, { onDelete: 'restrict' });
/** PLAN-0173. One open case for each account. The account row itself is never deleted. */
export const accountDeletionCases = pgTable('account_deletion_cases', {
  id: uuid('id').primaryKey().defaultRandom(), userId: person('user_id').notNull(), source: text('source').notNull(),
  ticketId: uuid('ticket_id'), addedBy: person('added_by'), state: text('state').notNull().default('waiting_for_owner'),
  ownership: text('ownership'), ownerConfirmedAt: at('owner_confirmed_at'), smallBalanceAgreed: boolean('small_balance_agreed').notNull().default(false),
  receivedAt: at('received_at').notNull().defaultNow(), dueAt: at('due_at').notNull(), remindedAt: at('reminded_at'),
  firstAdmin: person('first_admin'), firstDecidedAt: at('first_decided_at'), secondAdmin: person('second_admin'), secondDecidedAt: at('second_decided_at'),
  refusedBy: person('refused_by'), reason: text('reason'), finishedAt: at('finished_at'),
  createdAt: at('created_at').notNull().defaultNow(), updatedAt: at('updated_at').notNull().defaultNow(),
});
/** What is left to do for one case. Each service takes its own steps; an admin ticks the outside ones. */
export const accountDeletionSteps = pgTable('account_deletion_steps', {
  caseId: uuid('case_id').notNull().references(() => accountDeletionCases.id, { onDelete: 'restrict' }), step: text('step').notNull(),
  service: text('service').notNull(), state: text('state').notNull().default('waiting'), attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: at('next_attempt_at').notNull().defaultNow(), leaseToken: uuid('lease_token'), lastErrorCode: text('last_error_code'),
  doneBy: person('done_by'), doneAt: at('done_at'),
}, t => [primaryKey({ columns: [t.caseId, t.step] })]);
/** Kept only for accounts that moved real money, until `keepUntil`. */
export const closedAccountRecords = pgTable('closed_account_records', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'restrict' }),
  caseId: uuid('case_id').notNull().unique().references(() => accountDeletionCases.id, { onDelete: 'restrict' }),
  fullName: text('full_name'), email: text('email').notNull(), country: text('country'), owedUsdCents: integer('owed_usd_cents').notNull().default(0),
  closedAt: at('closed_at').notNull().defaultNow(), keepUntil: at('keep_until').notNull(),
});
export const closedAccountRecordViews = pgTable('closed_account_record_views', {
  id: uuid('id').primaryKey().defaultRandom(), userId: person('user_id').notNull(), viewedBy: person('viewed_by').notNull(),
  reason: text('reason').notNull(), viewedAt: at('viewed_at').notNull().defaultNow(),
});

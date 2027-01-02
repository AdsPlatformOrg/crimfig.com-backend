import { pgTable, uuid, text, boolean, integer, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

/** PLAN-0233. One row for each person who answered. No row means no. Auth copies changes to Mailchimp. */
export const emailNewsChoices = pgTable('email_news_choices', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  wants: boolean('wants').notNull(), changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  syncNeeded: boolean('sync_needed').notNull().default(false), inMailchimp: boolean('in_mailchimp').notNull().default(false),
  attempts: integer('attempts').notNull().default(0), nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  leaseToken: uuid('lease_token'), lastErrorCode: text('last_error_code'),
});
/** Every change, with the words the person saw. This is the proof that they agreed. */
export const emailNewsHistory = pgTable('email_news_history', {
  id: uuid('id').primaryKey().defaultRandom(), userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  wants: boolean('wants').notNull(), source: text('source').notNull(), words: text('words').notNull(),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
});

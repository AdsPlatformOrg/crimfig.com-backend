import { boolean, pgTable, uuid, text, jsonb, timestamp, integer } from 'drizzle-orm/pg-core';
import { users } from './users';

const at = (name: string) => timestamp(name, { withTimezone: true });
/** PLAN-0194. Auth records requests and decisions. The Ads API schedule registers what was approved. */
export const approvalComputerRequests = pgTable('approval_computer_requests', {
  id: uuid('id').primaryKey(), userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  keyId: text('key_id').notNull(), publicKey: text('public_key').notNull(), state: text('state').notNull().default('waiting'),
  requestedAt: at('requested_at').notNull().defaultNow(), expiresAt: at('expires_at').notNull(), wrongEndings: integer('wrong_endings').notNull().default(0),
  decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }), decidedAt: at('decided_at'), approval: jsonb('approval'),
  usableFrom: at('usable_from'), removedBy: uuid('removed_by').references(() => users.id, { onDelete: 'restrict' }), removal: jsonb('removal'),
  updatedAt: at('updated_at').notNull().defaultNow(),
});
/** When the registration job last finished. One row. */
export const approvalComputerJob = pgTable('approval_computer_job', { id: boolean('id').primaryKey().default(true), seenAt: at('seen_at').notNull() });

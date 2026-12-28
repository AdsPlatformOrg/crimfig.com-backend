import { pgTable, uuid, text, timestamp, bigint } from 'drizzle-orm/pg-core';
import { users } from './users';

/** Failed authenticator, backup-code and password checks, used only to limit guessing. */
export const mfaAttempts = pgTable('auth_mfa_attempts', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  failedAt: timestamp('failed_at', { withTimezone: true }).notNull().defaultNow(),
});
/** A person who lost their authenticator asks for a reset; a different Platform Admin decides. */
export const mfaResets = pgTable('auth_mfa_resets', {
  id: uuid('id').primaryKey().defaultRandom(), userId: uuid('user_id').notNull().references(() => users.id),
  state: text('state').notNull().default('pending'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  decidedBy: uuid('decided_by').references(() => users.id), decidedAt: timestamp('decided_at', { withTimezone: true }), reason: text('reason'),
});

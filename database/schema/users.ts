import { pgTable, uuid, varchar, text, boolean, timestamp, pgEnum, integer, index } from 'drizzle-orm/pg-core';

export const userStatusEnum = pgEnum('user_status', ['ACTIVE', 'SUSPENDED', 'PENDING_VERIFICATION', 'DELETED']);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  phone: varchar('phone', { length: 30 }).unique(),
  passwordHash: text('password_hash'), // nullable for OAuth-only accounts
  status: userStatusEnum('status').notNull().default('PENDING_VERIFICATION'),
  isEmailVerified: boolean('is_email_verified').notNull().default(false),
  isPhoneVerified: boolean('is_phone_verified').notNull().default(false),
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  preferredLocale: varchar('preferred_locale', { length: 10 }).notNull().default('en'),
  avatarPresetId: varchar('avatar_preset_id', { length: 50 }),
  avatarVersion: integer('avatar_version').notNull().default(1),
  avatarUpdatedAt: timestamp('avatar_updated_at', { withTimezone: true }),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('users_created_at_idx').on(t.createdAt)]);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

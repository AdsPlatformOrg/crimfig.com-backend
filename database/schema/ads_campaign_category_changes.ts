import { index, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { adsCampaigns } from './ads_campaigns';
import { users } from './users';

/** A live campaign keeps its category until staff approve the new one. */
export const adsCampaignCategoryChanges = pgTable('ads_campaign_category_changes', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').notNull().references(() => adsCampaigns.id, { onDelete: 'cascade' }),
  fromCategory: varchar('from_category', { length: 80 }),
  toCategory: varchar('to_category', { length: 80 }).notNull(),
  status: varchar('status', { length: 32 }).$type<'pending' | 'pending_manager_approval' | 'approved' | 'rejected' | 'withdrawn'>().notNull().default('pending'),
  requestedBy: uuid('requested_by').notNull().references(() => users.id),
  primaryReviewerId: uuid('primary_reviewer_id').references(() => users.id, { onDelete: 'set null' }),
  primaryReviewedAt: timestamp('primary_reviewed_at', { withTimezone: true }),
  managerReviewerId: uuid('manager_reviewer_id').references(() => users.id, { onDelete: 'set null' }),
  managerReviewedAt: timestamp('manager_reviewed_at', { withTimezone: true }),
  reasonCode: varchar('reason_code', { length: 50 }),
  advertiserNote: text('advertiser_note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('ads_campaign_category_changes_one_current_uq').on(table.campaignId)
    .where(sql`${table.status} IN ('pending', 'pending_manager_approval', 'rejected')`),
  index('ads_campaign_category_changes_queue_idx').on(table.status, table.createdAt),
]);

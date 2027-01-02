import { pgTable, uuid, date, timestamp, unique, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';
import { adsPromoters } from './ads_promoters';
import { adsCreatives } from './ads_creatives';

/** PLAN-0237. An open report keeps one ad off the publisher's sites until staff label it. */
export const politicalAdReports = pgTable('political_ad_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  creativeId: uuid('creative_id').notNull().references(() => adsCreatives.id, { onDelete: 'cascade' }),
  promoterId: uuid('promoter_id').notNull().references(() => adsPromoters.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
}, t => [
  unique('political_ad_reports_creative_id_promoter_id_key').on(t.creativeId, t.promoterId),
  index('political_ad_reports_open_idx').on(t.promoterId, t.creativeId).where(sql`${t.closedAt} IS NULL`),
]);

/** One notice for each publisher. Its email is the outbox row `political-notice:<user id>`. */
export const politicalAdsNotices = pgTable('political_ads_notices', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  startsOn: date('starts_on').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});

import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, text, integer, boolean, doublePrecision, jsonb, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';
import { adsPromoters, adsPromoterWebsites } from './ads_promoters';
import { adsInteractions } from './ads_interactions';

/** PLAN-0111 / PLAN-0190: one traffic report row per website and hourly window. */
export const adsPublisherTrafficAssessments = pgTable('ads_publisher_traffic_assessments', {
  id: uuid('id').primaryKey().defaultRandom(),
  promoterId: uuid('promoter_id').notNull().references(() => adsPromoters.id, { onDelete: 'cascade' }),
  websiteId: uuid('website_id').notNull().references(() => adsPromoterWebsites.id, { onDelete: 'cascade' }),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  windowEnd: timestamp('window_end', { withTimezone: true }).notNull(),
  visitorCount: integer('visitor_count').notNull().default(0),
  distinctIpCount: integer('distinct_ip_count').notNull().default(0),
  clickCount: integer('click_count').notNull().default(0),
  clickToVisitRatio: doublePrecision('click_to_visit_ratio').notNull().default(0),
  highSignals: jsonb('high_signals').notNull().default(sql`'[]'::jsonb`),
  supportingSignals: jsonb('supporting_signals').notNull().default(sql`'[]'::jsonb`),
  modelVersion: varchar('model_version', { length: 32 }).notNull().default('ptq-v1'),
  enforcementMode: varchar('enforcement_mode', { length: 24 }).notNull().default('report_only'),
  disposition: varchar('disposition', { length: 24 }).notNull().default('eligible'),
  wouldQuarantineIfEnforced: boolean('would_quarantine_if_enforced').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('ads_pub_traffic_assess_promoter_idx').on(t.promoterId, t.createdAt)]);

/** A group of clicks waiting for a person: 'pending_review' | 'approved' | 'rejected'. */
export const adsClickQuarantineCohorts = pgTable('ads_click_quarantine_cohorts', {
  id: uuid('id').primaryKey().defaultRandom(),
  assessmentId: uuid('assessment_id').notNull().references(() => adsPublisherTrafficAssessments.id, { onDelete: 'cascade' }),
  promoterId: uuid('promoter_id').notNull().references(() => adsPromoters.id, { onDelete: 'cascade' }),
  websiteId: uuid('website_id').notNull().references(() => adsPromoterWebsites.id, { onDelete: 'cascade' }),
  status: varchar('status', { length: 24 }).notNull().default('pending_review'),
  eventCount: integer('event_count').notNull().default(0),
  resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
  resolutionNote: text('resolution_note'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('ads_click_quarantine_one_open_uq').on(t.websiteId).where(sql`${t.status} = 'pending_review'`)]);

/** Clicks belonging to a review group. A click can be held once, so an approved click is never held again. */
export const adsClickHoldEvents = pgTable('ads_click_hold_events', {
  eventId: uuid('event_id').primaryKey().references(() => adsInteractions.id, { onDelete: 'restrict' }),
  cohortId: uuid('cohort_id').notNull().references(() => adsClickQuarantineCohorts.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('ads_click_hold_events_cohort_idx').on(t.cohortId)]);

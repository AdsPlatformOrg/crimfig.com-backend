import { pgTable, uuid, varchar, text, integer, bigint, boolean, timestamp, pgEnum, index, primaryKey } from 'drizzle-orm/pg-core';
import { adsPromoters, adsPromoterWebsites } from './ads_promoters';
import { adsMediaAssets } from './ads_serves_and_assets';

/**
 * adstation_slot_type
 *
 * Distinct inventory types:
 *   consideration -> Dedicated 100% to CrimFig network ads (Mandatory for AdStation access). NEVER serves direct deals.
 *   direct        -> Website owner's direct client ads (100% revenue to site owner; 0% CrimFig commission).
 *   network       -> Extra monetized website ad slots on the domain (55% publisher / 30% CF / 15% dynamic pool).
 *   hybrid        -> Network slot whose owner turned AdStation on: sponsor and Network ads share it (PLAN-0182).
 */
export const adstationSlotTypeEnum = pgEnum('adstation_slot_type', [
  'consideration',
  'direct',
  'network',
  'hybrid',
]);

export const adstationDirectCampaignStatusEnum = pgEnum('adstation_direct_campaign_status', [
  'draft',
  'active',
  'paused',
  'completed',
  'archived',
]);

/**
 * adstation_slots
 *
 * Configured ad units on verified promoter websites for AdStation direct & consideration delivery.
 */
export const adstationSlots = pgTable(
  'adstation_slots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    websiteId: uuid('website_id')
      .notNull()
      .references(() => adsPromoterWebsites.id, { onDelete: 'cascade' }),
    promoterId: uuid('promoter_id')
      .notNull()
      .references(() => adsPromoters.id, { onDelete: 'cascade' }),

    name: varchar('name', { length: 150 }).notNull(),
    slotType: adstationSlotTypeEnum('slot_type').notNull().default('direct'),
    format: varchar('format', { length: 50 }).notNull().default('banner'), // banner, card, video, interstitial

    // Consideration Slot Verification & Exclusivity (PLAN-0018 Section 2.1)
    isConsiderationSlot: boolean('is_consideration_slot').notNull().default(false),
    isConsiderationVerified: boolean('is_consideration_verified').notNull().default(false),
    considerationLastCheckedAt: timestamp('consideration_last_checked_at', { withTimezone: true }),

    // Slot-level delivery preference override (null uses website.deliveryPreference)
    slotDeliveryPreference: varchar('slot_delivery_preference', { length: 20 }),
    // PLAN-0237: null follows the website.
    politicalAdsEnabled: boolean('political_ads_enabled'),

    // HTML / Embed identifier
    slotTagId: varchar('slot_tag_id', { length: 64 }).notNull().unique(),

    // PLAN-0047: Canonical slot lifecycle, dimensions & installation diagnostics
    // 'draft' | 'installation_pending' | 'testing' | 'active' | 'paused' | 'suspended' | 'disabled'
    lifecycleStatus: varchar('lifecycle_status', { length: 32 }).notNull().default('installation_pending'),
    width: integer('width'),
    height: integer('height'),
    responsive: boolean('responsive').notNull().default(true),
    allowedAdTypes: text('allowed_ad_types'), // JSON array of allowed ad types/formats
    // 'unchecked' | 'verified' | 'failed' | 'missing'
    installationStatus: varchar('installation_status', { length: 24 }).notNull().default('unchecked'),
    installationCheckedAt: timestamp('installation_checked_at', { withTimezone: true }),
    installationDiagnostic: text('installation_diagnostic'),
    policyRevision: integer('policy_revision').notNull().default(1),

    // PLAN-0115: Direct Ad Slot manual review & revision-bound LIVE gating
    // 'not_submitted' | 'pending_review' | 'approved' | 'rejected'
    manualReviewStatus: varchar('manual_review_status', { length: 24 }).notNull().default('not_submitted'),
    approvedRevision: integer('approved_revision'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewedBy: uuid('reviewed_by'),
    reviewReason: text('review_reason'),

    // PLAN-0067: Nine Approved Presets & Sizing Policy
    // 'auto_any_approved' | 'fixed' | 'allowed_set'
    presetPolicy: varchar('preset_policy', { length: 32 }).notNull().default('auto_any_approved'),
    allowedPresetIds: text('allowed_preset_ids'), // JSON array of preset ids e.g. ["medium_rectangle"]
    presetPolicyVersion: integer('preset_policy_version').notNull().default(1),

    isActive: boolean('is_active').notNull().default(true),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('adstation_slots_website_id_idx').on(t.websiteId),
    index('adstation_slots_promoter_id_idx').on(t.promoterId),
    index('adstation_slots_slot_type_idx').on(t.slotType),
    index('adstation_slots_tag_id_idx').on(t.slotTagId),
  ],
);

/**
 * adstation_direct_campaigns
 *
 * Direct advertiser arrangements managed by website owners.
 * 100% of revenue goes to the website owner; 0% CrimFig platform cut.
 * Completely isolated from CrimFig network billing and dynamic pool.
 */
export const adstationDirectCampaigns = pgTable(
  'adstation_direct_campaigns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    promoterId: uuid('promoter_id')
      .notNull()
      .references(() => adsPromoters.id, { onDelete: 'cascade' }),
    websiteId: uuid('website_id')
      .notNull()
      .references(() => adsPromoterWebsites.id, { onDelete: 'cascade' }),
    slotId: uuid('slot_id')
      .references(() => adstationSlots.id),

    clientName: varchar('client_name', { length: 150 }).notNull(),
    campaignTitle: varchar('campaign_title', { length: 255 }).notNull(),
    destinationUrl: text('destination_url').notNull(),
    headline: text('headline'),
    imageUrl: text('image_url'),
    videoUrl: text('video_url'),
    mediaAssetId: uuid('media_asset_id').references(() => adsMediaAssets.id),
    adFormat: varchar('ad_format', { length: 32 }),
    width: integer('width'),
    height: integer('height'),
    presetId: varchar('preset_id', { length: 64 }),
    // PLAN-0237: the publisher's answer. Null means not answered.
    politicalAnswer: boolean('political_answer'),

    // Goal and target constraints
    targetImpressions: bigint('target_impressions', { mode: 'number' }).notNull().default(0),
    deliveredImpressions: bigint('delivered_impressions', { mode: 'number' }).notNull().default(0),
    deliveredClicks: bigint('delivered_clicks', { mode: 'number' }).notNull().default(0),

    // Status
    status: adstationDirectCampaignStatusEnum('status').notNull().default('active'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp('ends_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('adstation_direct_campaigns_promoter_id_idx').on(t.promoterId),
    index('adstation_direct_campaigns_website_id_idx').on(t.websiteId),
    index('adstation_direct_campaigns_slot_id_idx').on(t.slotId),
    index('adstation_direct_campaigns_status_idx').on(t.status),
  ],
);

/** Every slot chosen for a deal that runs in more than one. The deal's own slotId is always one of them. */
export const adstationDirectCampaignSlots = pgTable('adstation_direct_campaign_slots', {
  directCampaignId: uuid('direct_campaign_id').notNull().references(() => adstationDirectCampaigns.id, { onDelete: 'cascade' }),
  slotId: uuid('slot_id').notNull().references(() => adstationSlots.id, { onDelete: 'cascade' }),
}, t => [
  primaryKey({ columns: [t.directCampaignId, t.slotId] }),
  index('adstation_direct_campaign_slots_slot_id_idx').on(t.slotId),
]);

export const adstationTermsAcceptances = pgTable('adstation_terms_acceptances', {
  promoterId: uuid('promoter_id').notNull().references(() => adsPromoters.id, { onDelete: 'cascade' }),
  termsVersion: varchar('terms_version', { length: 32 }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.promoterId, t.termsVersion] }),
]);

/**
 * adstation_ad_events
 *
 * Immutable, deduplicated event beacons for AdStation direct deals.
 * Enforces zero financial billing leakage and idempotency key uniqueness.
 */
export const adstationAdEvents = pgTable(
  'adstation_ad_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    directCampaignId: uuid('direct_campaign_id')
      .notNull()
      .references(() => adstationDirectCampaigns.id, { onDelete: 'cascade' }),
    slotId: uuid('slot_id')
      .references(() => adstationSlots.id, { onDelete: 'set null' }),
    websiteId: uuid('website_id')
      .notNull()
      .references(() => adsPromoterWebsites.id, { onDelete: 'cascade' }),

    eventType: varchar('event_type', { length: 32 }).notNull(), // impression, viewable_impression, click, hover
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),

    isViewable: boolean('is_viewable').notNull().default(false),
    viewDurationMs: bigint('view_duration_ms', { mode: 'number' }).notNull().default(0),

    ipHash: varchar('ip_hash', { length: 64 }),
    userAgent: text('user_agent'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('adstation_ad_events_campaign_idx').on(t.directCampaignId),
    index('adstation_ad_events_slot_idx').on(t.slotId),
    index('adstation_ad_events_website_idx').on(t.websiteId),
    index('adstation_ad_events_type_idx').on(t.eventType),
    index('adstation_ad_events_created_idx').on(t.createdAt),
  ],
);

export type AdstationSlot = typeof adstationSlots.$inferSelect;
export type NewAdstationSlot = typeof adstationSlots.$inferInsert;
export type AdstationDirectCampaign = typeof adstationDirectCampaigns.$inferSelect;
export type NewAdstationDirectCampaign = typeof adstationDirectCampaigns.$inferInsert;
export type AdstationAdEvent = typeof adstationAdEvents.$inferSelect;
export type NewAdstationAdEvent = typeof adstationAdEvents.$inferInsert;

import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, text, boolean, integer, timestamp, pgEnum, index, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { adsCampaigns, adFormatEnum } from './ads_campaigns';
import { adsCreativeStacks } from './ads_creative_stacks';
import { users } from './users';

/**
 * ads_creatives
 *
 * Creative assets attached to a campaign.
 * One campaign can have multiple creatives (A/B testing, different formats).
 *
 * destination_url: Where the user lands when they click the ad.
 * image_url: CDN URL of the ad image/video asset.
 *
 * Delivery selects individual creatives through ads_placements and ads_serves.
 * There is no standalone public creative endpoint.
 */
export const creativeStatusEnum = pgEnum('ads_creative_status', [
  'active',
  'paused',
  'archived',
]);

export const assetReviewStatusEnum = pgEnum('ads_asset_review_status', [
  'pending',
  'pending_manager_approval',
  'approved',
  'rejected',
]);

export const creativeMediaFormatEnum = pgEnum('ads_creative_media_format', [
  'image',
  'gif',
  'video',
]);

/**
 * Explicit ad content type. This is deliberately separate from `adFormat`
 * (placement/render format) and `mediaFormat` (encoded asset kind).
 */
export const creativeAdTypeEnum = pgEnum('ads_creative_ad_type', [
  'text',
  'image',
  'video',
]);

export const adsCreatives = pgTable(
  'ads_creatives',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id').notNull().references(() => adsCampaigns.id, { onDelete: 'cascade' }),
    adStackId: uuid('ad_stack_id').notNull().references(() => adsCreativeStacks.id, { onDelete: 'restrict' }),
    adType: creativeAdTypeEnum('ad_type').notNull().default('text'),

    // Ad copy. Image/video ads may carry their message in the artwork, so these
    // are optional; text ads are required by service validation to have a headline.
    headline: varchar('headline', { length: 100 }),
    bodyText: text('body_text'),
    ctaText: varchar('cta_text', { length: 50 }),

    // Asset URLs and format (Images, GIFs, Videos)
    mediaFormat: creativeMediaFormatEnum('media_format').notNull().default('image'),
    adFormat: adFormatEnum('ad_format').notNull().default('card'),
    mediaAssetId: uuid('media_asset_id'),
    sizePolicy: varchar('size_policy',{length:16}).notNull().default('legacy'),
    allowedPresetIds: text('allowed_preset_ids'),
    imageUrl: text('image_url'),
    videoUrl: text('video_url'),
    posterUrl: text('poster_url'),

    width: integer('width'),
    height: integer('height'),

    // Where clicking the ad goes
    destinationUrl: text('destination_url').notNull(),

    // Operational and Asset-Level Moderation Status
    status: creativeStatusEnum('status').notNull().default('active'),
    reviewStatus: assetReviewStatusEnum('review_status').notNull().default('pending'),
    rejectionReason: text('rejection_reason'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    // PLAN-0237: the advertiser's answer and the label staff gave. Null means not answered and not checked.
    politicalAnswer: boolean('political_answer'),
    politicalLabel: text('political_label').$type<'political' | 'not_political'>(),

    // PLAN-0198: the running ad this one will replace. Set only while the replacement is waiting or was rejected.
    replacesCreativeId: uuid('replaces_creative_id').references((): AnyPgColumn => adsCreatives.id, { onDelete: 'set null' }),
    // When an approved replacement took over. Billing still pays for what this ad had already served.
    supersededAt: timestamp('superseded_at', { withTimezone: true }),

    // Dual review tracking
    primaryReviewerId: uuid('primary_reviewer_id').references(() => users.id, { onDelete: 'set null' }),
    primaryReviewedAt: timestamp('primary_reviewed_at', { withTimezone: true }),
    managerReviewerId: uuid('manager_reviewer_id').references(() => users.id, { onDelete: 'set null' }),
    managerReviewedAt: timestamp('manager_reviewed_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ads_creatives_campaign_id_idx').on(t.campaignId),
    index('ads_creatives_stack_id_idx').on(t.adStackId),
    index('ads_creatives_status_idx').on(t.status),
    index('ads_creatives_review_status_idx').on(t.reviewStatus),
    uniqueIndex('ads_creatives_one_replacement_uq').on(t.replacesCreativeId)
      .where(sql`${t.replacesCreativeId} IS NOT NULL AND ${t.status} <> 'archived'`),
  ],
);

export type AdsCreative = typeof adsCreatives.$inferSelect;
export type NewAdsCreative = typeof adsCreatives.$inferInsert;

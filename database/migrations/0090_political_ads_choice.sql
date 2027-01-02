-- PLAN-0237 Release A: publishers choose whether political ads show, and every ad can say whether it is political.
-- New columns and tables only. Every website starts with political ads on, and no existing ad is labelled here.
ALTER TABLE ads_promoter_websites ADD COLUMN IF NOT EXISTS political_ads_enabled boolean NOT NULL DEFAULT true;
--> statement-breakpoint
-- Empty means the slot follows its website.
ALTER TABLE adstation_slots ADD COLUMN IF NOT EXISTS political_ads_enabled boolean;
--> statement-breakpoint
-- The advertiser's answer, and the label staff gave. Empty means not answered and not checked.
ALTER TABLE ads_creatives ADD COLUMN IF NOT EXISTS political_answer boolean;
--> statement-breakpoint
ALTER TABLE ads_creatives ADD COLUMN IF NOT EXISTS political_label text
  CONSTRAINT ads_creatives_political_label_check CHECK (political_label IN ('political', 'not_political'));
--> statement-breakpoint
-- The publisher's own answer for a sponsor ad.
ALTER TABLE adstation_direct_campaigns ADD COLUMN IF NOT EXISTS political_answer boolean;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS political_ad_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creative_id uuid NOT NULL REFERENCES ads_creatives(id) ON DELETE CASCADE,
  promoter_id uuid NOT NULL REFERENCES ads_promoters(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Set when staff label the ad. An open report keeps the ad off that publisher's sites.
  closed_at timestamptz,
  UNIQUE (creative_id, promoter_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS political_ad_reports_open_idx ON political_ad_reports(promoter_id, creative_id) WHERE closed_at IS NULL;
--> statement-breakpoint
-- One notice for each publisher. Its email is the outbox row 'political-notice:<user id>'.
CREATE TABLE IF NOT EXISTS political_ads_notices (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  starts_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- When the publisher opened or closed the banner.
  closed_at timestamptz
);

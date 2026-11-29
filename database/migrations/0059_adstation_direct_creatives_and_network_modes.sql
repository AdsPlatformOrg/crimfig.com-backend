ALTER TABLE adstation_direct_campaigns
  ADD COLUMN media_asset_id uuid REFERENCES ads_media_assets(id),
  ADD COLUMN ad_format varchar(32),
  ADD COLUMN width integer,
  ADD COLUMN height integer,
  ADD COLUMN preset_id varchar(64);
--> statement-breakpoint
ALTER TABLE ads_promoter_websites
  ALTER COLUMN delivery_preference SET DEFAULT 'low';
--> statement-breakpoint
CREATE TABLE adstation_terms_acceptances (
  promoter_id uuid NOT NULL REFERENCES ads_promoters(id) ON DELETE CASCADE,
  terms_version varchar(32) NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (promoter_id, terms_version)
);

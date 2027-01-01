-- Ad links carry the cf_click ID only for campaigns with conversion tracking turned on.
ALTER TABLE "ads_campaigns" ADD COLUMN IF NOT EXISTS "conversion_tracking_enabled" boolean NOT NULL DEFAULT false;

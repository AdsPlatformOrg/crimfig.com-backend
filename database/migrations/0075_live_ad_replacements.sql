-- PLAN-0198: a replacement waits for review while the ad it replaces keeps running.
-- Set only while a replacement is waiting or was rejected. Approval clears it.
ALTER TABLE "ads_creatives" ADD COLUMN IF NOT EXISTS "replaces_creative_id" uuid REFERENCES "ads_creatives"("id") ON DELETE SET NULL;
-- When an approved replacement took over. Billing still pays for what this ad had already served.
ALTER TABLE "ads_creatives" ADD COLUMN IF NOT EXISTS "superseded_at" timestamp with time zone;
-- One waiting replacement per ad.
CREATE UNIQUE INDEX IF NOT EXISTS "ads_creatives_one_replacement_uq"
  ON "ads_creatives" ("replaces_creative_id") WHERE "replaces_creative_id" IS NOT NULL AND "status" <> 'archived';

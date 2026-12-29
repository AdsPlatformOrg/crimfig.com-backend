-- PLAN-0198: a live campaign keeps its category until staff approve the new one.
CREATE TABLE IF NOT EXISTS "ads_campaign_category_changes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "ads_campaigns"("id") ON DELETE CASCADE,
  "from_category" varchar(80),
  "to_category" varchar(80) NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'pending'
    CHECK ("status" IN ('pending', 'pending_manager_approval', 'approved', 'rejected', 'withdrawn')),
  "requested_by" uuid NOT NULL REFERENCES "users"("id"),
  "primary_reviewer_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "primary_reviewed_at" timestamp with time zone,
  "manager_reviewer_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "manager_reviewed_at" timestamp with time zone,
  "reason_code" varchar(50),
  "advertiser_note" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
-- One request per campaign is waiting or shown as rejected. Approved and withdrawn requests stay as history.
CREATE UNIQUE INDEX IF NOT EXISTS "ads_campaign_category_changes_one_current_uq"
  ON "ads_campaign_category_changes" ("campaign_id") WHERE "status" IN ('pending', 'pending_manager_approval', 'rejected');
CREATE INDEX IF NOT EXISTS "ads_campaign_category_changes_queue_idx"
  ON "ads_campaign_category_changes" ("status", "created_at");

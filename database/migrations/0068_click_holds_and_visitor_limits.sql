-- PLAN-0190: database-backed visitor limits, held clicks and one-time trust score changes.

CREATE TABLE IF NOT EXISTS "ads_click_hold_events" (
  "event_id" uuid PRIMARY KEY NOT NULL REFERENCES "ads_interactions"("id") ON DELETE RESTRICT,
  "cohort_id" uuid NOT NULL REFERENCES "ads_click_quarantine_cohorts"("id") ON DELETE RESTRICT,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "ads_click_hold_events_cohort_idx" ON "ads_click_hold_events" ("cohort_id");

-- One open review per website; later suspicious clicks join it.
CREATE UNIQUE INDEX IF NOT EXISTS "ads_click_quarantine_one_open_uq"
  ON "ads_click_quarantine_cohorts" ("website_id") WHERE "status" = 'pending_review';

-- The same decision can change a trust score only once.
CREATE UNIQUE INDEX IF NOT EXISTS "ads_trust_score_change_once_uq"
  ON "ads_supply_state_history" ("request_id", "entity_type", "entity_id")
  WHERE "dimension" = 'trust_score' AND "request_id" IS NOT NULL;

-- Per-visitor, per-website limits read this index on every view and click.
CREATE INDEX IF NOT EXISTS "ads_interactions_visitor_limit_idx"
  ON "ads_interactions" ("keyed_ip_hash", "website_id", "type", "created_at") WHERE "is_valid";
CREATE INDEX IF NOT EXISTS "ads_interactions_website_time_idx"
  ON "ads_interactions" ("website_id", "created_at");

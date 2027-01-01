-- Staging and local tables for mobile app ads (PLAN-0221). Never a normal migration, so production has none.
CREATE SCHEMA IF NOT EXISTS mobile_ads_staging;
CREATE TABLE IF NOT EXISTS mobile_ads_staging.environment_mark (
  only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one),
  kind text NOT NULL CHECK (kind IN ('local', 'staging'))
);
CREATE TABLE IF NOT EXISTS mobile_ads_staging.testers (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now()
);

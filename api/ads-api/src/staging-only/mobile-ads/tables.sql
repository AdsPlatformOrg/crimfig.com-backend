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
-- Phase 2a: test ads only. Nothing here is linked to campaigns, budgets, earnings or Billing.
CREATE TABLE IF NOT EXISTS mobile_ads_staging.apps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  package_name text NOT NULL UNIQUE CHECK (package_name ~ '^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$'),
  signing_key_sha256 text NOT NULL CHECK (signing_key_sha256 ~ '^[0-9a-f]{64}$'),
  paused boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mobile_ads_staging.slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id uuid NOT NULL REFERENCES mobile_ads_staging.apps(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE CHECK (code ~ '^app_[a-z0-9]{16}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  paused boolean NOT NULL DEFAULT false
);
-- One row for each test ad sent to an app. It holds no address, advertising ID or privacy choice.
CREATE TABLE IF NOT EXISTS mobile_ads_staging.test_ads (
  id uuid PRIMARY KEY,
  slot_id uuid NOT NULL REFERENCES mobile_ads_staging.slots(id) ON DELETE CASCADE,
  visit_id uuid NOT NULL,
  kit_version text NOT NULL,
  served_at timestamptz NOT NULL DEFAULT now(),
  viewed_at timestamptz,
  tapped_at timestamptz,
  CHECK (tapped_at IS NULL OR viewed_at IS NOT NULL)
);

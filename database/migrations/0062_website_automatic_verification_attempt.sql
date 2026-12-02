ALTER TABLE ads_promoter_websites
  ADD COLUMN IF NOT EXISTS last_automatic_verification_attempt_at timestamptz;

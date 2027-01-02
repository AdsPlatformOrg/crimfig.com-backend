-- PLAN-0233: each person's choice about CrimFig news by email, and a history that shows when and how they chose.
-- Adds empty tables only. Nobody is signed up by this change.
CREATE TABLE IF NOT EXISTS email_news_choices (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  wants boolean NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sync_needed boolean NOT NULL DEFAULT false,
  -- True from just before the first request, so a request that timed out is still cleaned up later.
  in_mailchimp boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  last_error_code text CHECK (length(last_error_code) <= 64)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS email_news_choices_due_idx ON email_news_choices (next_attempt_at) WHERE sync_needed;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS email_news_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wants boolean NOT NULL,
  source text NOT NULL CHECK (source IN ('signup', 'settings', 'mailchimp')),
  words text NOT NULL CHECK (length(words) <= 300),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS email_news_history_user_idx ON email_news_history (user_id, changed_at);

-- PLAN-0173: requests to delete an account, the steps that carry one out, and the locked payment record that stays.
-- Adds empty tables only. Nothing is deleted and no account changes here.
CREATE TABLE IF NOT EXISTS account_deletion_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source text NOT NULL CHECK (source IN ('profile', 'ticket', 'email')),
  ticket_id uuid,
  added_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'waiting_for_owner'
    CHECK (state IN ('waiting_for_owner', 'to_review', 'approved_once', 'deleting', 'done', 'refused', 'cancelled')),
  ownership text CHECK (ownership IN ('password', 'email_link')),
  owner_confirmed_at timestamptz,
  small_balance_agreed boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  due_at timestamptz NOT NULL,
  reminded_at timestamptz,
  first_admin uuid REFERENCES users(id) ON DELETE RESTRICT,
  first_decided_at timestamptz,
  second_admin uuid REFERENCES users(id) ON DELETE RESTRICT,
  second_decided_at timestamptz,
  refused_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  reason text CHECK (length(reason) BETWEEN 3 AND 500),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (due_at > received_at),
  CHECK ((ownership IS NULL) = (owner_confirmed_at IS NULL)),
  CHECK (state NOT IN ('to_review', 'approved_once', 'deleting', 'done') OR ownership IS NOT NULL),
  CHECK (state NOT IN ('approved_once', 'deleting', 'done') OR (first_admin IS NOT NULL AND first_admin <> user_id)),
  CHECK (state NOT IN ('deleting', 'done') OR (second_admin IS NOT NULL AND second_admin <> user_id AND second_admin <> first_admin)),
  CHECK (state <> 'refused' OR (refused_by IS NOT NULL AND refused_by <> user_id AND reason IS NOT NULL)),
  CHECK ((state IN ('done', 'refused', 'cancelled')) = (finished_at IS NOT NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS account_deletion_cases_open_idx ON account_deletion_cases (user_id) WHERE state IN ('waiting_for_owner', 'to_review', 'approved_once', 'deleting');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS account_deletion_cases_due_idx ON account_deletion_cases (state, due_at);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS account_deletion_steps (
  case_id uuid NOT NULL REFERENCES account_deletion_cases(id) ON DELETE RESTRICT,
  step text NOT NULL CHECK (step ~ '^[a-z_]{3,40}$'),
  service text NOT NULL CHECK (service IN ('auth', 'billing', 'ads', 'outside')),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'done')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  last_error_code text CHECK (length(last_error_code) <= 64),
  done_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  done_at timestamptz,
  PRIMARY KEY (case_id, step),
  CHECK ((state = 'done') = (done_at IS NOT NULL))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS account_deletion_steps_due_idx ON account_deletion_steps (service, next_attempt_at) WHERE state = 'waiting';--> statement-breakpoint
-- Only for accounts that moved real money, so a payment can still be matched to a person.
CREATE TABLE IF NOT EXISTS closed_account_records (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  case_id uuid NOT NULL UNIQUE REFERENCES account_deletion_cases(id) ON DELETE RESTRICT,
  full_name text,
  email text NOT NULL,
  country text,
  owed_usd_cents integer NOT NULL DEFAULT 0 CHECK (owed_usd_cents >= 0),
  closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  keep_until timestamptz NOT NULL,
  CHECK (keep_until > closed_at)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS closed_account_record_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  viewed_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  viewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS closed_account_record_views_user_idx ON closed_account_record_views (user_id, viewed_at);--> statement-breakpoint
-- The account, the date it arrived and the deadline never change, and a finished case stays finished.
CREATE OR REPLACE FUNCTION protect_account_deletion_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'An account deletion case cannot be removed'; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.source IS DISTINCT FROM OLD.source
    OR NEW.added_by IS DISTINCT FROM OLD.added_by OR NEW.received_at IS DISTINCT FROM OLD.received_at OR NEW.due_at IS DISTINCT FROM OLD.due_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.ownership IS NOT NULL AND NEW.ownership IS DISTINCT FROM OLD.ownership)
    OR (OLD.second_admin IS NOT NULL AND (NEW.second_admin IS DISTINCT FROM OLD.second_admin OR NEW.first_admin IS DISTINCT FROM OLD.first_admin))
  THEN RAISE EXCEPTION 'An account deletion case cannot change'; END IF;
  IF OLD.state IN ('done', 'refused', 'cancelled') THEN RAISE EXCEPTION 'This case is finished'; END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'waiting_for_owner' AND NEW.state IN ('to_review', 'refused', 'cancelled'))
    OR (OLD.state = 'to_review' AND NEW.state IN ('approved_once', 'refused', 'cancelled'))
    OR (OLD.state = 'approved_once' AND NEW.state IN ('deleting', 'refused', 'cancelled'))
    OR (OLD.state = 'deleting' AND NEW.state = 'done')) THEN RAISE EXCEPTION 'This case cannot move that way'; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS account_deletion_cases_protected ON account_deletion_cases;--> statement-breakpoint
CREATE TRIGGER account_deletion_cases_protected BEFORE UPDATE OR DELETE ON account_deletion_cases FOR EACH ROW EXECUTE FUNCTION protect_account_deletion_case();--> statement-breakpoint
-- The locked record is written once. It can be removed only after its end date.
CREATE OR REPLACE FUNCTION protect_closed_account_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.keep_until <= clock_timestamp() THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'A closed account record cannot change';
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS closed_account_records_protected ON closed_account_records;--> statement-breakpoint
CREATE TRIGGER closed_account_records_protected BEFORE UPDATE OR DELETE ON closed_account_records FOR EACH ROW EXECUTE FUNCTION protect_closed_account_record();--> statement-breakpoint
CREATE OR REPLACE FUNCTION protect_closed_account_record_view() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'The viewing history cannot change'; END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS closed_account_record_views_protected ON closed_account_record_views;--> statement-breakpoint
CREATE TRIGGER closed_account_record_views_protected BEFORE UPDATE OR DELETE ON closed_account_record_views FOR EACH ROW EXECUTE FUNCTION protect_closed_account_record_view();

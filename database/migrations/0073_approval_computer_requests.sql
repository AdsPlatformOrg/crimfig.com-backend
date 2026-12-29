-- PLAN-0194: requests to register a computer that can approve withdrawals. No authenticator code is ever stored.
CREATE TABLE IF NOT EXISTS approval_computer_requests (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  key_id text NOT NULL CHECK (key_id ~ '^device-[a-f0-9]{32}$'),
  public_key text NOT NULL CHECK (length(public_key) BETWEEN 1 AND 200),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'approved', 'registered', 'refused', 'cancelled', 'expired', 'failed', 'removing', 'removed')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  wrong_endings integer NOT NULL DEFAULT 0 CHECK (wrong_endings BETWEEN 0 AND 5),
  decided_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  approval jsonb,
  usable_from timestamptz,
  removed_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  removal jsonb,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (state <> 'approved' OR (approval IS NOT NULL AND decided_by IS NOT NULL AND decided_by <> user_id)),
  CHECK (state <> 'removing' OR (removal IS NOT NULL AND removed_by IS NOT NULL))
);
-- One open request per admin, and one record per key. A removed key can never be used again.
CREATE UNIQUE INDEX IF NOT EXISTS approval_computer_requests_open_idx ON approval_computer_requests (user_id) WHERE state IN ('waiting', 'approved');
CREATE UNIQUE INDEX IF NOT EXISTS approval_computer_requests_key_idx ON approval_computer_requests (key_id) WHERE state NOT IN ('refused', 'cancelled', 'expired', 'failed');
CREATE INDEX IF NOT EXISTS approval_computer_requests_state_idx ON approval_computer_requests (state, requested_at);

-- When the registration job last finished. Without it, an approval would be accepted and then never carried out.
CREATE TABLE IF NOT EXISTS approval_computer_job (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  seen_at timestamptz NOT NULL
);

-- What was asked never changes, and a finished request stays finished.
CREATE OR REPLACE FUNCTION protect_approval_computer_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'An approval computer request cannot be deleted'; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.key_id IS DISTINCT FROM OLD.key_id
    OR NEW.public_key IS DISTINCT FROM OLD.public_key OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
    OR (OLD.approval IS NOT NULL AND NEW.approval IS DISTINCT FROM OLD.approval) THEN RAISE EXCEPTION 'An approval computer request cannot change'; END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'waiting' AND NEW.state IN ('approved', 'refused', 'cancelled', 'expired'))
    OR (OLD.state = 'approved' AND NEW.state IN ('registered', 'failed'))
    OR (OLD.state = 'registered' AND NEW.state IN ('removing', 'removed'))
    OR (OLD.state = 'removing' AND NEW.state = 'removed')) THEN RAISE EXCEPTION 'This request was already decided'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS approval_computer_requests_protected ON approval_computer_requests;
CREATE TRIGGER approval_computer_requests_protected BEFORE UPDATE OR DELETE ON approval_computer_requests
  FOR EACH ROW EXECUTE FUNCTION protect_approval_computer_request();

-- PLAN-0191: an administrator's authenticator check for one exact money action. The code itself is never stored.
CREATE TABLE IF NOT EXISTS admin_action_confirmations (
  request_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('reserve_transfer', 'seed_commitment', 'operating_proceeds', 'switch_on')),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS admin_action_confirmations_user_idx ON admin_action_confirmations (user_id, created_at);

-- A used confirmation is a permanent record.
CREATE OR REPLACE FUNCTION protect_used_action_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.used_at IS NOT NULL THEN RAISE EXCEPTION 'A used confirmation cannot change'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS admin_action_confirmations_used ON admin_action_confirmations;
CREATE TRIGGER admin_action_confirmations_used BEFORE UPDATE OR DELETE ON admin_action_confirmations
  FOR EACH ROW EXECUTE FUNCTION protect_used_action_confirmation();

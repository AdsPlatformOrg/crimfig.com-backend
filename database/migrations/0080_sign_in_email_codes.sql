-- PLAN-0208: emailed sign-in codes for staff. Additive. Apply before the matching Auth release.
-- Only a keyed hash is stored, never the code. A code belongs to one sign-in attempt.
CREATE TABLE IF NOT EXISTS auth_sign_in_email_codes (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  challenge_id uuid NOT NULL,
  code_hash text NOT NULL CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  superseded_at timestamptz,
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS auth_sign_in_email_codes_user_idx ON auth_sign_in_email_codes (user_id, created_at);
-- An attempt has at most one code that can still be used.
CREATE UNIQUE INDEX IF NOT EXISTS auth_sign_in_email_codes_open_idx ON auth_sign_in_email_codes (challenge_id)
  WHERE superseded_at IS NULL AND consumed_at IS NULL;

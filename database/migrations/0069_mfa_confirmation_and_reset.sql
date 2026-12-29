-- PLAN-0187: additive. Apply before the matching Auth release.
-- Existing devices keep confirmed_at NULL, so they can sign in but cannot approve money until set up again.
ALTER TABLE mfa_devices ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS mfa_devices_one_active_totp ON mfa_devices(user_id)
 WHERE type='TOTP' AND is_verified AND revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS auth_mfa_attempts (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 failed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_mfa_attempts_user_idx ON auth_mfa_attempts(user_id,failed_at);
CREATE TABLE IF NOT EXISTS auth_mfa_resets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected')),
 requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
 decided_by uuid REFERENCES users(id), decided_at timestamptz, reason text,
 CHECK(decided_by IS DISTINCT FROM user_id),
 CHECK((state='pending' AND decided_by IS NULL AND decided_at IS NULL) OR
  (state<>'pending' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND length(btrim(reason)) BETWEEN 3 AND 500))
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_mfa_resets_one_pending ON auth_mfa_resets(user_id) WHERE state='pending';
-- Written only by the operator setup command with its own database login. Auth and Billing must not have write access.
CREATE TABLE IF NOT EXISTS auth_financial_identity_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), person_id text NOT NULL,
 action text NOT NULL CHECK(action IN ('activated','deactivated')), operator text NOT NULL, verified_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), CHECK(lower(btrim(operator)) <> lower(btrim(verified_by)))
);
CREATE OR REPLACE FUNCTION protect_financial_identity_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Financial identity history is append-only'; END $$;
DROP TRIGGER IF EXISTS financial_identity_audit_append_only ON auth_financial_identity_audit;
CREATE TRIGGER financial_identity_audit_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON auth_financial_identity_audit
 FOR EACH STATEMENT EXECUTE FUNCTION protect_financial_identity_audit();

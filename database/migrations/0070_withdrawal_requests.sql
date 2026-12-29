-- PLAN-0188: additive. Apply before the matching Auth, Billing and gateway releases.
-- 1. Emailed withdrawal codes. Only a keyed hash is stored.
ALTER TABLE auth_financial_challenges ADD COLUMN IF NOT EXISTS code_hash text CHECK(code_hash ~ '^[a-f0-9]{64}$');
ALTER TABLE auth_financial_challenges ADD COLUMN IF NOT EXISTS superseded_at timestamptz;
CREATE OR REPLACE FUNCTION protect_financial_challenge_code() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.code_hash IS DISTINCT FROM OLD.code_hash OR (OLD.superseded_at IS NOT NULL AND
  (NEW.superseded_at IS DISTINCT FROM OLD.superseded_at OR NEW.proof IS DISTINCT FROM OLD.proof)) THEN RAISE EXCEPTION 'Withdrawal code is immutable'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS financial_challenge_code_immutable ON auth_financial_challenges;
CREATE TRIGGER financial_challenge_code_immutable BEFORE UPDATE ON auth_financial_challenges FOR EACH ROW EXECUTE FUNCTION protect_financial_challenge_code();

-- 2. Payout identities. Security changes start a 48-hour wait that ends by itself. Only staff set active=false.
CREATE TABLE IF NOT EXISTS auth_security_changes (user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, changed_at timestamptz NOT NULL);
CREATE OR REPLACE FUNCTION hold_financial_identity_after_auth_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
 IF NEW.password_hash IS DISTINCT FROM OLD.password_hash OR NEW.mfa_enabled IS DISTINCT FROM OLD.mfa_enabled OR NEW.email IS DISTINCT FROM OLD.email
 OR (NEW.status IS DISTINCT FROM OLD.status AND OLD.status::text <> 'PENDING_VERIFICATION') THEN
   INSERT INTO public.auth_security_changes(user_id,changed_at) VALUES(NEW.id,now()) ON CONFLICT(user_id) DO UPDATE SET changed_at=EXCLUDED.changed_at;
   UPDATE public.auth_financial_identities SET recovery_cleared_at=GREATEST(recovery_cleared_at,now()+interval '48 hours') WHERE user_id=NEW.id;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hold_financial_identity ON users;
CREATE TRIGGER hold_financial_identity AFTER UPDATE OF password_hash,mfa_enabled,status,email ON users
 FOR EACH ROW EXECUTE FUNCTION hold_financial_identity_after_auth_change();
-- Every bank account a person has used, kept after it is removed, so an admin cannot approve a payout to their own bank account.
CREATE TABLE IF NOT EXISTS auth_financial_destinations (
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, destination_key text NOT NULL CHECK(destination_key ~ '^[a-f0-9]{64}$'),
 first_used_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,destination_key)
);
CREATE INDEX IF NOT EXISTS auth_financial_destinations_key_idx ON auth_financial_destinations(destination_key);
CREATE OR REPLACE FUNCTION financial_destination_key(bank_code text, account_number text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
 SELECT encode(sha256(convert_to('["NGN","'||bank_code||'","'||account_number||'"]','UTF8')),'hex') $$;
CREATE OR REPLACE FUNCTION record_financial_destination() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
 IF NEW.is_verified AND NEW.recipient_code IS NOT NULL THEN
   INSERT INTO public.auth_financial_destinations(user_id,destination_key) VALUES(NEW.user_id,public.financial_destination_key(NEW.bank_code,NEW.account_number)) ON CONFLICT DO NOTHING;
   INSERT INTO public.auth_financial_identities(user_id,person_id,active,recovery_cleared_at)
    VALUES(NEW.user_id,'account:'||NEW.user_id,true,GREATEST(now(),(SELECT changed_at+interval '48 hours' FROM public.auth_security_changes WHERE user_id=NEW.user_id))) ON CONFLICT(user_id) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS record_financial_destination ON billing_bank_accounts;
CREATE TRIGGER record_financial_destination AFTER INSERT OR UPDATE ON billing_bank_accounts FOR EACH ROW EXECUTE FUNCTION record_financial_destination();
REVOKE ALL ON FUNCTION record_financial_destination() FROM PUBLIC;
REVOKE ALL ON FUNCTION hold_financial_identity_after_auth_change() FROM PUBLIC;
INSERT INTO auth_financial_destinations(user_id,destination_key) SELECT user_id,financial_destination_key(bank_code,account_number)
 FROM billing_bank_accounts WHERE is_verified AND recipient_code IS NOT NULL ON CONFLICT DO NOTHING;
-- Earlier security changes were not recorded, so accounts that already have a bank account start with the full wait.
INSERT INTO auth_financial_identities(user_id,person_id,active,recovery_cleared_at) SELECT DISTINCT user_id,'account:'||user_id,true,now()+interval '48 hours'
 FROM billing_bank_accounts WHERE is_verified AND recipient_code IS NOT NULL ON CONFLICT(user_id) DO NOTHING;

-- 3. Admin refusals. Staff only: the reason is never shown to the account owner.
CREATE TABLE IF NOT EXISTS billing_withdrawal_refusals (
 reference text PRIMARY KEY, refused_by uuid NOT NULL REFERENCES users(id), reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500),
 created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Security emails, saved with the change they describe. Auth sends and retries them.
CREATE TABLE IF NOT EXISTS security_email_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_key text NOT NULL UNIQUE, kind text NOT NULL,
 user_id uuid REFERENCES users(id) ON DELETE CASCADE, detail jsonb NOT NULL DEFAULT '{}',
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','failed')), attempts integer NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT now(), lease_token uuid, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
COMMENT ON COLUMN security_email_outbox.user_id IS 'Who receives it. NULL means the fixed security addresses.';
CREATE INDEX IF NOT EXISTS security_email_outbox_due_idx ON security_email_outbox(next_attempt_at) WHERE state IN ('queued','sending');

-- PLAN-0187 and PLAN-0188: additive. Apply ONLY to the separately administered authority database, after authority-schema.sql.
BEGIN;
-- Liveness of the separately run evidence and alert processes. The gateway can only read it.
CREATE TABLE financial_authority.service_heartbeats (
 service text PRIMARY KEY CHECK(service IN ('evidence','alerts')), observed_at timestamptz NOT NULL
);
-- Collects signatures for one action until its quorum is met. Entries expire with their signatures.
CREATE TABLE financial_authority.pending_admin_actions (
 request_id uuid NOT NULL, person_id text NOT NULL, action text NOT NULL, resource text NOT NULL,
 proof jsonb NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY(request_id,person_id)
);
ALTER TABLE financial_authority.allocations ADD COLUMN outcome text CHECK(outcome IN ('success','failed','reversed'));
ALTER TABLE financial_authority.allocations ADD COLUMN settled_at timestamptz;
ALTER TABLE financial_authority.allocations ADD CONSTRAINT allocation_settlement_complete
 CHECK ((outstanding AND outcome IS NULL AND settled_at IS NULL) OR (NOT outstanding AND outcome IS NOT NULL AND settled_at IS NOT NULL));
-- A settled amount never becomes outstanding again and its spending history cannot be rewritten.
CREATE FUNCTION financial_authority.protect_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.reference IS DISTINCT FROM OLD.reference OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
 OR NEW.destination_id IS DISTINCT FROM OLD.destination_id OR NEW.environment IS DISTINCT FROM OLD.environment
 OR NEW.amount_usd_cents IS DISTINCT FROM OLD.amount_usd_cents OR NEW.allocated_at IS DISTINCT FROM OLD.allocated_at
 OR NOT OLD.outstanding THEN RAISE EXCEPTION 'Withdrawal allocation is immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_allocation BEFORE UPDATE ON financial_authority.allocations FOR EACH ROW EXECUTE FUNCTION financial_authority.protect_allocation();
-- PLAN-0188: a request waits for an admin, so the exact naira amount is fixed only when it is sent.
ALTER TABLE financial_authority.intents ADD COLUMN confirmed_at timestamptz;
ALTER TABLE financial_authority.intents ADD COLUMN payout jsonb;
ALTER TABLE financial_authority.intents ADD COLUMN closed_attempt integer NOT NULL DEFAULT 0 CHECK(closed_attempt >= 0);
ALTER TABLE financial_authority.intents ADD CONSTRAINT intent_payout_when_sent CHECK((state='pending') = (payout IS NULL));
CREATE FUNCTION financial_authority.protect_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at OR NEW.owner_proof IS DISTINCT FROM OLD.owner_proof)
 THEN RAISE EXCEPTION 'Owner confirmation is immutable'; END IF;
 IF OLD.payout IS NOT NULL AND NEW.payout IS DISTINCT FROM OLD.payout THEN RAISE EXCEPTION 'Payout is immutable'; END IF;
 IF NEW.closed_attempt < OLD.closed_attempt OR (OLD.state <> 'pending' AND NEW.closed_attempt <> OLD.closed_attempt) THEN RAISE EXCEPTION 'Payout attempts cannot be reopened'; END IF;
 IF NEW.state <> 'pending' AND NEW.confirmed_at IS NULL THEN RAISE EXCEPTION 'Owner confirmation required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_request BEFORE UPDATE ON financial_authority.intents FOR EACH ROW EXECUTE FUNCTION financial_authority.protect_request();
-- Security emails, saved in the same transaction as the change they describe. The worker sends and retries them.
CREATE TABLE financial_authority.notices (
 id uuid PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('payouts_approved','withdrawals_frozen','withdrawals_unfrozen','device_registered','device_revoked')),
 audience text NOT NULL CHECK(audience IN ('actor','security')), actor_id text NOT NULL, detail jsonb NOT NULL DEFAULT '{}',
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','failed')), attempts integer NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(), lease_token uuid, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON financial_authority.notices(next_attempt_at) WHERE state IN ('queued','sending');
-- Provisioning history for reviewer devices.
CREATE TABLE financial_authority.device_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, key_id text NOT NULL, actor_id text NOT NULL, person_id text NOT NULL,
 action text NOT NULL CHECK(action IN ('registered','revoked')), operator text NOT NULL, verified_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), CHECK(operator <> verified_by)
);
CREATE TRIGGER append_only_device_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON financial_authority.device_audit
 FOR EACH STATEMENT EXECUTE FUNCTION financial_authority.reject_evidence_mutation();
REVOKE ALL ON ALL TABLES IN SCHEMA financial_authority FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA financial_authority FROM PUBLIC;
COMMIT;

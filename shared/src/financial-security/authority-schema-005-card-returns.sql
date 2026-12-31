-- PLAN-0200: additive. Apply ONLY to the separately administered authority database, after authority-schema-004-safe-sending.sql.
-- Apply it, then authority-grants.sql again, before the matching gateway release. Older releases ignore the new table.
BEGIN;
SET LOCAL lock_timeout='5s';
-- One row for each card return. The row is saved before Paystack is asked, so a lost answer can never cause a second refund.
CREATE TABLE financial_authority.card_returns (
 return_id uuid PRIMARY KEY, environment text NOT NULL CHECK(environment IN ('test','live')), deposit_reference text NOT NULL,
 amount_kobo integer NOT NULL CHECK(amount_kobo>0), owner_id text NOT NULL, approved_by text NOT NULL CHECK(approved_by<>owner_id),
 state text NOT NULL DEFAULT 'claimed' CHECK(state IN ('claimed','accepted','refused')), provider_refund_id text UNIQUE,
 claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((state='accepted')=(provider_refund_id IS NOT NULL))
);
-- Once Paystack's answer is known it cannot be changed, and no row can be removed to try again.
CREATE FUNCTION financial_authority.keep_card_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR OLD.state<>'claimed' OR NEW.state='claimed' OR (NEW.return_id,NEW.environment,NEW.deposit_reference,NEW.amount_kobo,NEW.owner_id,NEW.approved_by,NEW.claimed_at)
  IS DISTINCT FROM (OLD.return_id,OLD.environment,OLD.deposit_reference,OLD.amount_kobo,OLD.owner_id,OLD.approved_by,OLD.claimed_at)
 THEN RAISE EXCEPTION 'A card return record cannot be changed'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER keep_card_return BEFORE UPDATE OR DELETE ON financial_authority.card_returns FOR EACH ROW EXECUTE FUNCTION financial_authority.keep_card_return();
REVOKE ALL ON financial_authority.card_returns FROM PUBLIC;
REVOKE ALL ON FUNCTION financial_authority.keep_card_return() FROM PUBLIC;
COMMIT;

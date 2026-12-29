-- PLAN-0196: additive. Apply ONLY to the separately administered authority database, after authority-schema-003-computers.sql.
-- Apply it, then authority-grants.sql again, before the matching gateway and Ads API release. Older releases ignore the new columns.
BEGIN;
SET LOCAL lock_timeout='5s';
-- Since when the checks have run without a gap.
ALTER TABLE financial_authority.service_heartbeats ADD COLUMN healthy_since timestamptz;
-- Set only when Paystack clearly refused the transfer request.
ALTER TABLE financial_authority.intents ADD COLUMN refused_at timestamptz;
ALTER TABLE financial_authority.allocations DROP CONSTRAINT allocations_outcome_check;
ALTER TABLE financial_authority.allocations ADD CONSTRAINT allocations_outcome_check CHECK(outcome IN ('success','failed','reversed','not_sent'));
ALTER TABLE financial_authority.notices DROP CONSTRAINT notices_kind_check;
ALTER TABLE financial_authority.notices ADD CONSTRAINT notices_kind_check CHECK(kind IN ('payouts_approved','withdrawals_frozen','withdrawals_unfrozen',
 'device_registered','device_revoked','withdrawals_resumed','withdrawals_lift_requested','paystack_balance_low','payout_unconfirmed'));
CREATE INDEX ON financial_authority.notices(created_at);
CREATE INDEX ON financial_authority.incidents(created_at);
-- "Not sent" returns money, so the database itself requires a clear refusal at least 10 minutes old and no Paystack receipt.
CREATE FUNCTION financial_authority.require_refusal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.outcome='not_sent' AND NOT EXISTS(SELECT 1 FROM financial_authority.intents i WHERE i.reference=NEW.reference
  AND i.state='unknown' AND i.provider_receipt IS NULL AND i.refused_at<=clock_timestamp()-interval '10 minutes')
 THEN RAISE EXCEPTION 'A clear refusal at least 10 minutes old is required'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER require_refusal BEFORE UPDATE ON financial_authority.allocations FOR EACH ROW EXECUTE FUNCTION financial_authority.require_refusal();
REVOKE ALL ON FUNCTION financial_authority.require_refusal() FROM PUBLIC;
-- Ends outage stops after 5 healthy minutes. The checks' login can run this but cannot close any other incident.
-- A stop made by an administrator, or for money that left without an approval, stays until two people lift it.
CREATE FUNCTION financial_authority.close_recovered_outages(p_environment text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
DECLARE closed text[]; lifted integer;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('financial-authority-global-allocation',0));
 IF p_environment NOT IN ('test','live') OR NOT EXISTS(SELECT 1 FROM financial_authority.service_heartbeats WHERE service='evidence'
  AND observed_at>clock_timestamp()-interval '30 seconds' AND healthy_since<=clock_timestamp()-interval '5 minutes') THEN RETURN 0; END IF;
 WITH done AS (UPDATE financial_authority.incidents SET state='resolved' WHERE event->>'kind'='protection_outage'
  AND event->>'environment'=p_environment AND state NOT IN ('resolved','false_positive') RETURNING id)
 SELECT coalesce(array_agg(id),'{}') INTO closed FROM done;
 INSERT INTO financial_authority.audit(reference,event) SELECT unnest(closed),'outage_ended';
 UPDATE financial_authority.holds h SET active=false WHERE h.scope='environment:'||p_environment AND h.active
  AND EXISTS(SELECT 1 FROM financial_authority.incidents i WHERE i.id=h.reason AND i.event->>'kind'='protection_outage')
  AND NOT EXISTS(SELECT 1 FROM financial_authority.incidents i WHERE i.event->>'environment'=p_environment AND i.state NOT IN ('resolved','false_positive'));
 GET DIAGNOSTICS lifted=ROW_COUNT;
 IF lifted>0 THEN
  DELETE FROM financial_authority.pending_admin_actions WHERE action='unfreeze' AND resource='environment:'||p_environment;
  INSERT INTO financial_authority.audit(reference,event) VALUES('environment:'||p_environment,'outage_stop_lifted');
  INSERT INTO financial_authority.notices(id,kind,audience,actor_id,detail,created_at) VALUES(gen_random_uuid(),'withdrawals_resumed','security','system','{}',now());
 END IF;
 RETURN lifted;
END $$;
REVOKE ALL ON FUNCTION financial_authority.close_recovered_outages(text) FROM PUBLIC;
COMMIT;

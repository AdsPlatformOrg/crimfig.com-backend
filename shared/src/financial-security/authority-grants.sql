-- PLAN-0187: least-privilege roles for the authority database. Run as its administrator after every schema file, and again after each new one.
-- These are NOLOGIN groups. Give each service its own login that is a member of exactly one group.
BEGIN;
DO $$ DECLARE r text; BEGIN
 FOREACH r IN ARRAY ARRAY['crimfig_gateway','crimfig_worker','crimfig_provisioner'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN',r); END IF;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA financial_authority FROM %I',r);
  EXECUTE format('GRANT USAGE ON SCHEMA financial_authority TO %I',r);
 END LOOP; END $$;
-- Gateway: decides and executes. It can read evidence but never write it.
GRANT SELECT ON ALL TABLES IN SCHEMA financial_authority TO crimfig_gateway;
GRANT INSERT ON financial_authority.workload_nonces,financial_authority.intents,financial_authority.used_nonces,
 financial_authority.allocations,financial_authority.audit,financial_authority.holds,
 financial_authority.admin_action_receipts,financial_authority.pending_admin_actions TO crimfig_gateway;
GRANT INSERT ON financial_authority.notices TO crimfig_gateway;
GRANT UPDATE(owner_proof,confirmed_at,reviews,state,provider_receipt,payout,closed_attempt,refused_at) ON financial_authority.intents TO crimfig_gateway;
GRANT UPDATE(active,reason,created_at) ON financial_authority.holds TO crimfig_gateway;
GRANT UPDATE(state,acknowledged_by,acknowledged_at) ON financial_authority.incidents TO crimfig_gateway;
GRANT UPDATE(proof,expires_at),DELETE ON financial_authority.pending_admin_actions TO crimfig_gateway;
-- PLAN-0200. Only when authority-schema-005 has been applied.
DO $$ BEGIN IF to_regclass('financial_authority.card_returns') IS NOT NULL THEN
 GRANT INSERT,UPDATE(state,provider_refund_id,updated_at) ON financial_authority.card_returns TO crimfig_gateway;
END IF; END $$;
-- Worker: records facts, settles finished transfers and sends alerts and notices. It can never approve, claim or send money.
GRANT SELECT ON financial_authority.intents,financial_authority.assessments,financial_authority.platform_admins,financial_authority.admin_devices,
 financial_authority.runtime_readiness,financial_authority.service_heartbeats,financial_authority.allocations,
 financial_authority.holds,financial_authority.incidents,financial_authority.alert_deliveries,financial_authority.audit,financial_authority.notices TO crimfig_worker;
GRANT INSERT,UPDATE ON financial_authority.assessments,financial_authority.platform_admins,
 financial_authority.runtime_readiness,financial_authority.service_heartbeats TO crimfig_worker;
GRANT UPDATE(outstanding,outcome,settled_at) ON financial_authority.allocations TO crimfig_worker;
GRANT INSERT ON financial_authority.audit,financial_authority.incidents,financial_authority.alert_deliveries,financial_authority.holds TO crimfig_worker;
GRANT UPDATE ON financial_authority.alert_deliveries TO crimfig_worker;
GRANT UPDATE(last_escalated_at) ON financial_authority.incidents TO crimfig_worker;
GRANT UPDATE(active,reason,created_at) ON financial_authority.holds TO crimfig_worker;
GRANT INSERT ON financial_authority.notices TO crimfig_worker;
GRANT EXECUTE ON FUNCTION financial_authority.close_recovered_outages(text) TO crimfig_worker;
GRANT UPDATE(state,attempts,next_attempt_at,lease_token) ON financial_authority.notices TO crimfig_worker;
-- Provisioner: used by an operator to register or revoke reviewer devices. No running service uses it.
GRANT SELECT,INSERT ON financial_authority.admin_devices,financial_authority.device_audit TO crimfig_provisioner;
GRANT INSERT ON financial_authority.notices TO crimfig_provisioner;
GRANT UPDATE(active) ON financial_authority.admin_devices TO crimfig_provisioner;
COMMIT;

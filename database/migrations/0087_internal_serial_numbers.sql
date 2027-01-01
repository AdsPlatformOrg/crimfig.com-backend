-- PLAN-0226: an internal number on seven tables, so a database administrator can check them by eye.
-- The UUID stays the primary key. serial_no is never used in code, links or replies, and is left out of the Drizzle schema on purpose.
-- platform_role_audit is left out: its append-only trigger refuses the update that numbers existing rows.
-- It is an identity column, so a service that can add a row needs no extra permission for the number.
-- Give up quickly rather than hold up the live services. If either limit is reached, nothing is changed.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
DECLARE
  name text;
  highest bigint;
BEGIN
  -- Tables that point to others come first, the same order in which the services add rows.
  LOCK TABLE audit_logs, billing_withdrawal_requests, billing_transactions, support_tickets, ads_promoter_websites, ads_campaigns, users IN ACCESS EXCLUSIVE MODE;
  FOREACH name IN ARRAY ARRAY['audit_logs', 'billing_withdrawal_requests', 'billing_transactions', 'support_tickets', 'ads_promoter_websites', 'ads_campaigns', 'users'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN serial_no bigint', name);
    -- Oldest row first. Only serial_no is set: no trigger on these tables changes another value for it.
    EXECUTE format('UPDATE %1$I t SET serial_no = n.position
      FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS position FROM %1$I) n WHERE n.id = t.id', name);
    GET DIAGNOSTICS highest = ROW_COUNT;
    EXECUTE format('ALTER TABLE %I ALTER COLUMN serial_no SET NOT NULL', name);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN serial_no ADD GENERATED ALWAYS AS IDENTITY (START WITH %s)', name, highest + 1);
    EXECUTE format('ALTER TABLE %1$I ADD CONSTRAINT %2$I UNIQUE (serial_no)', name, name || '_serial_no_key');
    EXECUTE format('COMMENT ON COLUMN %I.serial_no IS %L', name, 'Internal number for checking rows by eye. Not an ID: never show it or use it in code. Gaps are normal.');
  END LOOP;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS users_created_at_idx ON users (created_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at);--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;

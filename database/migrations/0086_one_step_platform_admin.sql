-- PLAN-0224 phase 1: one request can hold several rows, and everyday Accounts pages get a role of their own.
-- Adds only a role and two empty columns. Nobody's access changes here.
INSERT INTO platform_roles(key,label,scopes) VALUES ('platform_admin','Platform Admin (Accounts pages)',ARRAY['auth']) ON CONFLICT (key) DO NOTHING;--> statement-breakpoint
ALTER TABLE platform_role_change_requests ADD COLUMN IF NOT EXISTS group_id uuid, ADD COLUMN IF NOT EXISTS choices text[];--> statement-breakpoint
ALTER TABLE platform_role_change_requests ADD CONSTRAINT platform_role_request_group_check CHECK ((group_id IS NULL) = (choices IS NULL));--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS platform_role_request_group_idx ON platform_role_change_requests(group_id,role_key,scope) WHERE group_id IS NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION protect_platform_role_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'Role request history cannot be removed'; END IF;
 IF OLD.state<>'pending' OR NEW.id<>OLD.id OR NEW.target_user_id<>OLD.target_user_id OR NEW.role_key<>OLD.role_key
  OR NEW.scope<>OLD.scope OR NEW.action<>OLD.action OR NEW.reason<>OLD.reason OR NEW.requested_by<>OLD.requested_by
  OR NEW.expected_version<>OLD.expected_version OR NEW.grant_expires_at IS DISTINCT FROM OLD.grant_expires_at
  OR NEW.created_at<>OLD.created_at OR NEW.expires_at<>OLD.expires_at
  OR NEW.group_id IS DISTINCT FROM OLD.group_id OR NEW.choices IS DISTINCT FROM OLD.choices
 THEN RAISE EXCEPTION 'Role approval proposal is immutable'; END IF;
 RETURN NEW;
END $$;

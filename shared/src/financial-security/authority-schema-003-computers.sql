-- PLAN-0194: additive. Apply ONLY to the separately administered authority database, after authority-schema-002-pilot.sql.
-- Apply before the matching gateway release. The older gateway ignores the new column.
BEGIN;
SET LOCAL lock_timeout='5s';
-- A new computer cannot approve or freeze for 48 hours. Computers registered before this change keep working.
ALTER TABLE financial_authority.admin_devices ADD COLUMN usable_from timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE financial_authority.admin_devices ALTER COLUMN usable_from SET DEFAULT clock_timestamp()+interval '48 hours';
-- The database sets the wait, so the login that registers computers cannot shorten it.
CREATE FUNCTION financial_authority.protect_admin_device() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.usable_from := GREATEST(COALESCE(NEW.usable_from,'-infinity'::timestamptz),clock_timestamp()+interval '48 hours');
  RETURN NEW;
 END IF;
 IF NEW.key_id IS DISTINCT FROM OLD.key_id OR NEW.actor_id IS DISTINCT FROM OLD.actor_id OR NEW.person_id IS DISTINCT FROM OLD.person_id
 OR NEW.public_key IS DISTINCT FROM OLD.public_key OR NEW.usable_from IS DISTINCT FROM OLD.usable_from OR (NEW.active AND NOT OLD.active)
 THEN RAISE EXCEPTION 'A registered computer can only be removed'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_admin_device BEFORE INSERT OR UPDATE ON financial_authority.admin_devices
 FOR EACH ROW EXECUTE FUNCTION financial_authority.protect_admin_device();
REVOKE ALL ON FUNCTION financial_authority.protect_admin_device() FROM PUBLIC;
COMMIT;

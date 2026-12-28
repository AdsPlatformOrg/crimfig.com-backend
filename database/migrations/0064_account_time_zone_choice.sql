-- PLAN-0186: null means "Automatic (this device)". Sign-up wrote this default for everyone and no screen could change it,
-- so no stored value is a user's choice. Apply before the time zone setting is released.
ALTER TABLE individual_profiles ALTER COLUMN timezone DROP DEFAULT;
UPDATE individual_profiles SET timezone = NULL WHERE timezone IS NOT NULL;

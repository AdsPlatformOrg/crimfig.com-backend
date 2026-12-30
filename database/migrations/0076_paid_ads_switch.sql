-- PLAN-0205: one switch for paid ads, read by Ads and Billing. It starts on (JED, 2026-12-29).
INSERT INTO "program_feature_switches" ("key", "enabled", "is_locked_off", "label", "description")
VALUES ('paid_ads', true, false, 'Paid ads', 'Show approved, funded campaigns and charge for them. When this is off, websites show house ads. Ads people have already seen are still charged.')
ON CONFLICT ("key") DO NOTHING;

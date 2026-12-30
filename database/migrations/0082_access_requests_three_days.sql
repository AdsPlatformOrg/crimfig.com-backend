-- PLAN-0195: a second Platform Admin has 3 days to review a new access request. Existing requests keep their end time.
ALTER TABLE platform_role_change_requests ALTER COLUMN expires_at SET DEFAULT now() + interval '3 days';

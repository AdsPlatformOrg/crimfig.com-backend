-- PLAN-0196: when each administrator last read the Security page.
CREATE TABLE IF NOT EXISTS admin_security_reads (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL
);

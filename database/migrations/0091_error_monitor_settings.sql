-- The one setting of the error monitor: send error emails, or not. Changed on the Error monitor page. Starts off.
CREATE TABLE IF NOT EXISTS error_monitor_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  emails_on boolean NOT NULL DEFAULT false,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
INSERT INTO error_monitor_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

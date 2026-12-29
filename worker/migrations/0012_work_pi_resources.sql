ALTER TABLE work_daily_usage ADD COLUMN pi_handoff_requests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_daily_usage ADD COLUMN pi_preview_requests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_daily_usage ADD COLUMN pi_relay_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_daily_usage ADD COLUMN pi_do_rows_est INTEGER NOT NULL DEFAULT 0;

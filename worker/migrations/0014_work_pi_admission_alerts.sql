-- Admission and its reservation commit together. Replays do not invoke this trigger.
-- Keep charges in sync with pi-budget.ts.
ALTER TABLE work_pi_jobs ADD COLUMN meter_admission INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER work_pi_reserve_admission AFTER INSERT ON work_pi_jobs
WHEN NEW.meter_admission = 1
BEGIN
  INSERT INTO work_daily_usage (day_utc, d1_writes_est, pi_do_rows_est, updated_at)
  VALUES (NEW.day_utc, 32, 512, NEW.expires_at - 86400000)
  ON CONFLICT(day_utc) DO UPDATE SET
    d1_writes_est = d1_writes_est + excluded.d1_writes_est,
    pi_do_rows_est = pi_do_rows_est + excluded.pi_do_rows_est,
    updated_at = MAX(updated_at, excluded.updated_at);
END;

CREATE TABLE work_operator_session (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session_id TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);

CREATE TABLE work_operator_alerts (
  day_utc TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  PRIMARY KEY (day_utc, alert_key)
) WITHOUT ROWID;

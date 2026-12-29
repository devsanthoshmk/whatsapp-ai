CREATE TABLE IF NOT EXISTS work_pi_history (
  job_id TEXT PRIMARY KEY,
  scope_hash TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS work_pi_history_window
  ON work_pi_history (scope_hash, received_at DESC, job_id DESC);
CREATE INDEX IF NOT EXISTS work_pi_history_expiry ON work_pi_history (expires_at);

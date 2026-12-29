CREATE TABLE IF NOT EXISTS work_pi_conversations (
  scope_hash TEXT NOT NULL,
  job_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_text TEXT NOT NULL,
  assistant_text TEXT NOT NULL,
  PRIMARY KEY (scope_hash, job_id)
);
CREATE INDEX IF NOT EXISTS work_pi_conversations_window
  ON work_pi_conversations (scope_hash, received_at DESC, job_id DESC);
CREATE INDEX IF NOT EXISTS work_pi_conversations_expiry ON work_pi_conversations (expires_at);

CREATE TABLE IF NOT EXISTS work_pi_public_usage (
  day_utc TEXT PRIMARY KEY,
  searches INTEGER NOT NULL DEFAULT 0,
  reads INTEGER NOT NULL DEFAULT 0,
  selectors INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

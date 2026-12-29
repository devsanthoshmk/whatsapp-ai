CREATE TABLE IF NOT EXISTS work_pi_previews (
  id TEXT PRIMARY KEY,
  scope_hash TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_pi_previews_scope ON work_pi_previews (scope_hash, starts_at);
CREATE INDEX IF NOT EXISTS work_pi_previews_expiry ON work_pi_previews (expires_at);

CREATE TABLE IF NOT EXISTS work_pi_jobs (
  id TEXT PRIMARY KEY,
  preview_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('bridge', 'synthetic')),
  day_utc TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'admitted'
    CHECK (state IN ('admitted', 'ready', 'replied', 'failed', 'reconcile')),
  purged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS work_pi_jobs_day ON work_pi_jobs (day_utc);
CREATE INDEX IF NOT EXISTS work_pi_jobs_preview ON work_pi_jobs (preview_id, expires_at);
CREATE INDEX IF NOT EXISTS work_pi_jobs_expiry ON work_pi_jobs (purged, expires_at);

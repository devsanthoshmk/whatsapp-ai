ALTER TABLE work_pi_jobs ADD COLUMN canary_fingerprint TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS work_pi_jobs_canary ON work_pi_jobs (canary_fingerprint)
  WHERE canary_fingerprint IS NOT NULL;

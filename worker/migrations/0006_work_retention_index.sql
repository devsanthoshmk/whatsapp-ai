-- Bounded retention: the hourly purge selects old jobs by creation time.
CREATE INDEX IF NOT EXISTS idx_work_jobs_created_at ON work_jobs(created_at);

CREATE TABLE work_pi_google_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  day_pacific TEXT NOT NULL,
  calls INTEGER NOT NULL,
  previous_at INTEGER NOT NULL,
  latest_at INTEGER NOT NULL
);

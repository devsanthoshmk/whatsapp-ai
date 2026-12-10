-- WhatsApp AI Phase 2: Assistant config, per-chat policy/mode, durable AI jobs,
-- compact V2 archive columns, and partial indexes for Phase 2 queries & retention cleanup.

CREATE TABLE IF NOT EXISTS assistant_config (
  id TEXT PRIMARY KEY CHECK(id='primary'),
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO assistant_config (id, revision, updated_at)
VALUES ('primary', 1, 0);

CREATE TABLE IF NOT EXISTS chat_ai_settings (
  chat_jid TEXT PRIMARY KEY,
  allow_state TEXT NOT NULL CHECK(allow_state IN ('inherit','allow','deny')) DEFAULT 'inherit',
  mode TEXT NOT NULL CHECK(mode IN ('auto','serious','fun')) DEFAULT 'auto',
  archive_since_ms INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  actor_jid TEXT NOT NULL,
  trigger_message_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('admitting','prepared','running','ready','failed','rejected')),
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  from_me INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  reserved_neurons INTEGER NOT NULL,
  prompt TEXT,
  attachment_meta_json TEXT,
  context_json TEXT,
  run_token TEXT,
  reply_text TEXT,
  error_code TEXT,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ai_jobs_day_kind_actor
  ON ai_jobs(day_utc, kind, actor_jid, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_day_kind_chat
  ON ai_jobs(day_utc, kind, chat_jid, created_at);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_expires_at
  ON ai_jobs(expires_at);

ALTER TABLE daily_usage ADD COLUMN archive_events INTEGER NOT NULL DEFAULT 0;

ALTER TABLE messages ADD COLUMN capture_v2 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN capture_v2 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE group_events ADD COLUMN capture_v2 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE group_events ADD COLUMN capture_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_group_events_capture_id
  ON group_events(capture_id) WHERE capture_id IS NOT NULL;

-- Partial indexes for Phase 2 chat-scoped queries and 30-day retention cleanup
CREATE INDEX IF NOT EXISTS idx_messages_v2_chat_time
  ON messages(chat_jid, timestamp_ms DESC) WHERE capture_v2 = 1;
CREATE INDEX IF NOT EXISTS idx_messages_v2_cleanup
  ON messages(created_at) WHERE capture_v2 = 1;

CREATE INDEX IF NOT EXISTS idx_calls_v2_chat_time
  ON calls(chat_jid, timestamp_ms DESC) WHERE capture_v2 = 1;
CREATE INDEX IF NOT EXISTS idx_calls_v2_cleanup
  ON calls(created_at) WHERE capture_v2 = 1;

CREATE INDEX IF NOT EXISTS idx_group_events_v2_jid_time
  ON group_events(group_jid, timestamp_ms DESC) WHERE capture_v2 = 1;
CREATE INDEX IF NOT EXISTS idx_group_events_v2_cleanup
  ON group_events(created_at) WHERE capture_v2 = 1;

-- Phase 3 work layer: durable job state, effect idempotency and daily usage.
-- Additive only. The previous whatsapp-ai-worker engine keeps its own tables and the
-- work layer never reads or writes them.

-- One row per accepted queue envelope. This is the envelope-level dedupe marker: a
-- redelivery of the same envelope ID must not create a second job. Non-upsert events are
-- recorded here and acknowledged without a job in this slice.
CREATE TABLE IF NOT EXISTS work_envelopes (
  envelope_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  item_count INTEGER NOT NULL,
  admission_state TEXT NOT NULL DEFAULT 'pending' CHECK (
    admission_state IN ('pending', 'complete')
  ),
  jobs_created INTEGER NOT NULL DEFAULT 0,
  duplicates INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  reject_code TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_work_envelopes_created_at
  ON work_envelopes(created_at);

-- One row per effect. The effect key is a SHA-256 over the session and the full WhatsApp
-- message key (remoteJid, fromMe, id, participant and LID aliases), so a new envelope that
-- re-emits the same message is still one job. Reply text and the reply idempotency key live
-- here so a redelivery can replay the stored outcome instead of calling the model again.
CREATE TABLE IF NOT EXISTS work_jobs (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  effect_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  sender_jid TEXT,
  from_me INTEGER NOT NULL DEFAULT 0,
  message_timestamp INTEGER,
  state TEXT NOT NULL CHECK (
    state IN ('admitted', 'running', 'ready', 'replied', 'failed', 'rejected', 'reconcile')
  ),
  run_token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  prompt_chars INTEGER,
  ai_input_tokens INTEGER,
  ai_output_tokens INTEGER,
  reserved_neurons INTEGER NOT NULL DEFAULT 0,
  used_neurons INTEGER NOT NULL DEFAULT 0,
  reply_text TEXT,
  reply_idempotency_key TEXT NOT NULL,
  reply_message_id TEXT,
  reply_state TEXT,
  reply_attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  day_utc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE (session_id, effect_key)
);

CREATE INDEX IF NOT EXISTS idx_work_jobs_envelope ON work_jobs(envelope_id, state);
CREATE INDEX IF NOT EXISTS idx_work_jobs_day_state ON work_jobs(day_utc, state);
-- Scheduled recovery scans ready rows by lease age and stale running rows.
CREATE INDEX IF NOT EXISTS idx_work_jobs_state_updated ON work_jobs(state, updated_at);

-- Self-imposed daily budget. Separate from the legacy engine's daily_usage table so a
-- rollback of either engine cannot corrupt the other's counters. ai_neurons_est counts the
-- conservative reservation made before each model call, not a token measurement.
CREATE TABLE IF NOT EXISTS work_daily_usage (
  day_utc TEXT PRIMARY KEY,
  jobs_created INTEGER NOT NULL DEFAULT 0,
  ai_calls INTEGER NOT NULL DEFAULT 0,
  ai_neurons_est INTEGER NOT NULL DEFAULT 0,
  replies_sent INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  d1_writes_est INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Small key/value row for bounded maintenance, currently the last retention purge. It is
-- separate from the usage counters so a purge never changes a budget total.
CREATE TABLE IF NOT EXISTS work_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

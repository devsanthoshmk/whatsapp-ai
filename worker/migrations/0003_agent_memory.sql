CREATE TABLE IF NOT EXISTS ai_conversations (
  chat_jid TEXT PRIMARY KEY,
  turns_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_conversations_expires_at
  ON ai_conversations (expires_at);

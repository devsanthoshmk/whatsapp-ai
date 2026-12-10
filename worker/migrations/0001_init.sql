-- WhatsApp AI Webhook & Conversation Store (D1 SQLite)
-- Phase 1: Store all incoming/outgoing Baileys events, chats, contacts, messages, calls, and group changes.

CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  chat_type TEXT NOT NULL DEFAULT 'unknown', -- dm | group | broadcast | status | newsletter | unknown
  name TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER,
  message_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chats_last_message ON chats(last_message_at DESC);

CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY,
  lid TEXT,
  phone TEXT,
  push_name TEXT,
  verified_name TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, -- "<chat_jid>:<message_id>"
  message_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  sender_jid TEXT,
  sender_name TEXT,
  from_me INTEGER NOT NULL DEFAULT 0, -- 0 or 1
  message_type TEXT NOT NULL DEFAULT 'unknown', -- text | image | video | audio | document | sticker | reaction | poll | protocol | unknown
  text_content TEXT,
  quoted_message_id TEXT,
  media_meta_json TEXT,
  status TEXT, -- pending | server_ack | delivery_ack | read | played | deleted | edited
  timestamp_ms INTEGER NOT NULL,
  raw_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_jid, timestamp_ms DESC);
CREATE INDEX IF NOT EXISTS idx_messages_msg_id ON messages(message_id);

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, -- "<call_id>:<status>"
  call_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  caller_jid TEXT NOT NULL,
  from_me INTEGER NOT NULL DEFAULT 0,
  is_video INTEGER NOT NULL DEFAULT 0,
  is_group INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, -- offer | ringing | timeout | reject | accept | terminate
  timestamp_ms INTEGER NOT NULL,
  raw_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calls_time ON calls(timestamp_ms DESC);

CREATE TABLE IF NOT EXISTS group_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL,
  action TEXT NOT NULL, -- upsert | update | participant_add | participant_remove | participant_promote | participant_demote | participant_modify
  actor_jid TEXT,
  participants_json TEXT,
  subject TEXT,
  timestamp_ms INTEGER NOT NULL,
  raw_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_events_jid_time ON group_events(group_jid, timestamp_ms DESC);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, -- deterministic event id for idempotency
  event_type TEXT NOT NULL, -- messages.upsert | messages.update | messages.delete | message-receipt.update | messages.reaction | call | groups.upsert | groups.update | group-participants.update | chats.upsert | chats.update | contacts.upsert | contacts.update | connection.update | presence.update
  chat_jid TEXT,
  actor_jid TEXT,
  message_id TEXT,
  from_me INTEGER,
  timestamp_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_type_time ON events(event_type, timestamp_ms DESC);
CREATE INDEX IF NOT EXISTS idx_events_chat_time ON events(chat_jid, timestamp_ms DESC);

CREATE TABLE IF NOT EXISTS connection_state (
  id TEXT PRIMARY KEY DEFAULT 'primary',
  status TEXT NOT NULL, -- connecting | open | close | qr | logged_out
  last_reason TEXT,
  self_jid TEXT,
  self_name TEXT,
  qr_updated_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_usage (
  day_utc TEXT PRIMARY KEY, -- YYYY-MM-DD
  webhook_requests INTEGER NOT NULL DEFAULT 0,
  events_ingested INTEGER NOT NULL DEFAULT 0,
  d1_writes_est INTEGER NOT NULL DEFAULT 0,
  ai_neurons_est INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- D1 is for AI settings, job state, usage, and temporary AI conversation
-- memory only. WhatsApp chat content lives on the bridge and is read live.
-- Clear the historical archive so no WhatsApp message, call, group event,
-- contact, or chat row remains in D1.
DELETE FROM messages;
DELETE FROM calls;
DELETE FROM group_events;
DELETE FROM events;
DELETE FROM chats;
DELETE FROM contacts;

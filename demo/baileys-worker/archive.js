export class Archive {
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      chat TEXT NOT NULL, id TEXT NOT NULL, timestamp INTEGER NOT NULL,
      fromMe INTEGER NOT NULL, text TEXT, PRIMARY KEY (chat, id)
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS message_time ON messages (chat, timestamp, id)');
  }

  save({ chats = [], contacts = [], messages = [] }) {
    this.storage.transactionSync(() => {
      for (const { id, name } of chats) {
        if (id) this.upsertName('chats', id, name);
      }
      for (const { id, name, notify, verifiedName } of contacts) {
        if (id) this.upsertName('contacts', id, name || verifiedName || notify);
      }
      for (const { key, messageTimestamp, message } of messages) {
        if (!key?.remoteJid || !key.id || !messageTimestamp || !message) continue;
        const text = message.conversation ?? message.extendedTextMessage?.text ?? null;
        this.sql.exec('INSERT OR IGNORE INTO messages VALUES (?, ?, ?, ?, ?)',
          key.remoteJid, key.id, Number(messageTimestamp), Number(Boolean(key.fromMe)), text);
        this.sql.exec("INSERT OR IGNORE INTO chats VALUES (?, '')", key.remoteJid);
      }
    });
  }

  upsertName(table, id, name) {
    this.sql.exec(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET
      name = CASE WHEN excluded.name = '' THEN name ELSE excluded.name END`, id, name ?? '');
  }

  search(table, query, limit, after) {
    return this.sql.exec(`SELECT id, name FROM ${table}
      WHERE id > ? AND (instr(lower(name), lower(?)) > 0 OR instr(id, ?) > 0 OR ? = '')
      ORDER BY id LIMIT ?`, after, query, query, query, limit).toArray();
  }

  messages(chat, before, beforeId, limit) {
    return this.sql.exec(`SELECT id, timestamp, fromMe, text FROM messages WHERE chat = ?
      AND (timestamp < ? OR (timestamp = ? AND id < ?))
      ORDER BY timestamp DESC, id DESC LIMIT ?`, chat, before, before, beforeId, limit).toArray();
  }
}

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { BufferJSON, initAuthCreds, jidNormalizedUser, proto } from '@whiskeysockets/baileys'

import type { AuthenticationState, SignalDataTypeMap, SignalKeyStore, WAMessage, WAMessageKey } from '@whiskeysockets/baileys'

export const encode = (value: unknown) => JSON.stringify(value, BufferJSON.replacer)

type Reservation =
  | { state: 'conflict' | 'unknown' | 'offline' | 'full' | 'new' }
  | { state: 'done'; body: string }

export function openStore(path: string, secret: Buffer) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA locking_mode = EXCLUSIVE;
    PRAGMA synchronous = FULL;
    PRAGMA secure_delete = ON;
    PRAGMA max_page_count = 32768;
    CREATE TABLE IF NOT EXISTS records (
      kind TEXT, id TEXT, value BLOB NOT NULL, PRIMARY KEY (kind, id)
    );
    CREATE TABLE IF NOT EXISTS recent (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, value BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS commands (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL, at INTEGER NOT NULL, value BLOB
    );
  `)
  const seal = (purpose: string, data: string) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', secret, iv)
    cipher.setAAD(Buffer.from(purpose))
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  }
  const unseal = (purpose: string, input: Uint8Array) => {
    const bytes = Buffer.from(input)
    const decipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(purpose))
    decipher.setAuthTag(bytes.subarray(12, 28))
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString()
  }
  const read = db.prepare('SELECT value FROM records WHERE kind = ? AND id = ?')
  const write = db.prepare('INSERT OR REPLACE INTO records VALUES (?, ?, ?)')
  const remove = db.prepare('DELETE FROM records WHERE kind = ? AND id = ?')
  const ids = db.prepare('SELECT id FROM records WHERE kind = ?')
  const label = (kind: string, id: string) => JSON.stringify([kind, id])
  const get = (kind: string, id: string) => {
    const row = read.get(kind, id)
    if (!(row?.value instanceof Uint8Array)) return undefined
    const value = JSON.parse(unseal(label(kind, id), row.value), BufferJSON.reviver)
    return kind === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value
  }
  const put = (kind: string, id: string, value: unknown) => write.run(kind, id, seal(label(kind, id), encode(value)))
  let creds: AuthenticationState['creds']
  let sessionId: string | undefined
  try {
    const keyCheck = get('bridge', 'key-check')
    const storedCreds = get('', 'credentials')
    sessionId = get('bridge', 'session')
    const subscriptions = get('bridge', 'subscriptions')
    if (keyCheck === undefined) {
      // Older databases may have only Signal keys or command receipts.
      if (!storedCreds && !sessionId && !subscriptions) {
        const record = db.prepare('SELECT kind, id FROM records LIMIT 1').get()
        const recent = db.prepare('SELECT id, value FROM recent LIMIT 1').get()
        const command = db.prepare('SELECT id, value FROM commands WHERE value IS NOT NULL LIMIT 1').get()
        if (typeof record?.kind === 'string' && typeof record.id === 'string') get(record.kind, record.id)
        else if (typeof recent?.id === 'string' && recent.value instanceof Uint8Array) unseal('recent:' + recent.id, recent.value)
        else if (typeof command?.id === 'string' && command.value instanceof Uint8Array) unseal('command:' + command.id, command.value)
        else if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox'").get()) {
          const event = db.prepare('SELECT id, value FROM outbox LIMIT 1').get()
          if (typeof event?.id === 'string' && event.value instanceof Uint8Array) unseal('event:' + event.id, event.value)
        }
      }
      put('bridge', 'key-check', true)
    }
    creds = storedCreds ?? initAuthCreds()
  } catch (cause) {
    db.close()
    throw new Error('Unable to open encrypted bridge state. Check STATE_KEY and the state directory.', { cause })
  }
  const recentRead = db.prepare('SELECT value FROM recent WHERE id = ?')
  const recentWrite = db.prepare('INSERT OR REPLACE INTO recent VALUES (?, ?, ?)')
  const recentTrim = db.prepare('DELETE FROM recent WHERE id IN (SELECT id FROM recent ORDER BY at DESC LIMIT -1 OFFSET 256)')
  const messageIds = (key: WAMessageKey) => new Set(
    [key.remoteJid, key.remoteJidAlt].filter((remote): remote is string => Boolean(remote)).flatMap(remote =>
      (key.fromMe ? [''] : [key.participant ?? '', key.participantAlt].filter(value => value != null))
        .map(participant => JSON.stringify([
          jidNormalizedUser(remote), key.id, Boolean(key.fromMe), jidNormalizedUser(participant ?? undefined),
        ]))),
  )


  const pruneCommands = db.prepare('DELETE FROM commands WHERE value IS NOT NULL AND at < ?')

  return {
    close: () => db.close(),
    removeLegacyOutbox() {
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox'").get()) return 0
      const removed = Number(db.prepare('SELECT COUNT(*) AS count FROM outbox').get()?.count)
      db.exec('DROP TABLE outbox')
      return removed
    },
    auth: {
      get creds() { return creds },
      keys: {
        async get<T extends keyof SignalDataTypeMap>(type: T, keys: string[]) {
          return Object.fromEntries(keys.map(id => [id, get(type, id)])) as Record<string, SignalDataTypeMap[T]>
        },
        async set(data) {
          db.exec('BEGIN IMMEDIATE')
          try {
            for (const [type, values] of Object.entries(data)) {
              for (const [id, value] of Object.entries(values)) {
                if (value == null) remove.run(type, id)
                else put(type, id, value)
              }
            }
            db.exec('COMMIT')
          } catch (error) {
            db.exec('ROLLBACK')
            throw error
          }
        },
        async *listIds(type) {
          for (const { id } of ids.all(type)) if (typeof id === 'string') yield id
        },
      } satisfies SignalKeyStore,
    },
    getSubscriptions: () => get('bridge', 'subscriptions') as string[] | undefined,
    saveSubscriptions: (events: readonly string[]) => put('bridge', 'subscriptions', events),
    sessionId: () => sessionId,
    resetAuth() {
      const next = initAuthCreds()
      const id = randomUUID()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec("DELETE FROM records WHERE kind <> 'bridge'; DELETE FROM recent;")
        put('', 'credentials', next)
        put('bridge', 'session', id)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      creds = next
      sessionId = id
    },
    saveCreds: () => put('', 'credentials', { ...creds, pairingCode: undefined }),
    remember({ key, message }: WAMessage) {
      if (!key?.id || !key.remoteJid || !message) return
      const data = encode(message)
      if (Buffer.byteLength(data) > 65536) return
      for (const id of messageIds(key)) {
        recentWrite.run(id, Date.now(), seal('recent:' + id, data))
      }
      recentTrim.run()
    },
    async getMessage(key: WAMessageKey): Promise<NonNullable<WAMessage['message']> | undefined> {
      for (const id of messageIds(key)) {
        const row = recentRead.get(id)
        if (row?.value instanceof Uint8Array) return JSON.parse(unseal('recent:' + id, row.value), BufferJSON.reviver)
      }
    },
    reserve(id: string, hash: string, ready = true): Reservation {
      const row = db.prepare('SELECT hash, value FROM commands WHERE id = ?').get(id)
      if (row) {
        if (row.hash !== hash) return { state: 'conflict' }
        if (!(row.value instanceof Uint8Array)) return { state: 'unknown' }
        return { state: 'done', body: unseal('command:' + id, row.value) }
      }
      if (!ready) return { state: 'offline' }
      pruneCommands.run(Date.now() - 7 * 86400000)
      if (Number(db.prepare('SELECT COUNT(*) AS count FROM commands').get()?.count) >= 4096) return { state: 'full' }
      db.prepare('INSERT INTO commands VALUES (?, ?, ?, NULL)').run(id, hash, Date.now())
      return { state: 'new' }
    },
    release(id: string) {
      db.prepare('DELETE FROM commands WHERE id = ? AND value IS NULL').run(id)
    },
    complete(id: string, body: string) {
      db.prepare('UPDATE commands SET value = ?, at = ? WHERE id = ?').run(seal('command:' + id, body), Date.now(), id)
    },
  }
}

export type Store = ReturnType<typeof openStore>

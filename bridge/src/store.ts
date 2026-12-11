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
    CREATE TABLE IF NOT EXISTS outbox (
      sequence INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, value BLOB NOT NULL,
      next INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0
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
  const creds: AuthenticationState['creds'] = get('', 'credentials') ?? initAuthCreds()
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
  const queueSize = db.prepare('SELECT COUNT(*) AS count FROM outbox')
  const enqueue = db.prepare('INSERT INTO outbox(id, value) VALUES (?, ?)')

  return {
    close: () => db.close(),
    auth: {
      creds,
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
    saveCreds: () => put('', 'credentials', creds),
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
    enqueue(event: string, data: unknown) {
      const id = randomUUID()
      const value = encode({ version: 1, id, event, receivedAt: Date.now(), data })
      if (Buffer.byteLength(value) > 262144 || Number(queueSize.get()?.count) >= 256) {
        throw new Error('Webhook outbox limit reached')
      }
      enqueue.run(id, seal('event:' + id, value))
    },
    nextEvent() {
      const row = db.prepare('SELECT * FROM outbox ORDER BY sequence LIMIT 1').get()
      if (typeof row?.next === 'number' && row.next <= Date.now() &&
          typeof row.id === 'string' && typeof row.attempts === 'number' && row.value instanceof Uint8Array) {
        return { id: row.id, attempts: row.attempts, body: unseal('event:' + row.id, row.value) }
      }
    },
    retryEvent(id: string, attempts: number, next: number) {
      db.prepare('UPDATE outbox SET attempts = ?, next = ? WHERE id = ?').run(attempts, next, id)
    },
    acknowledge: (id: string) => db.prepare('DELETE FROM outbox WHERE id = ?').run(id),
    pending: () => Number(queueSize.get()?.count),
    reserve(id: string, hash: string, ready = true): Reservation {
      const row = db.prepare('SELECT hash, value FROM commands WHERE id = ?').get(id)
      if (row) {
        if (row.hash !== hash) return { state: 'conflict' }
        if (!(row.value instanceof Uint8Array)) return { state: 'unknown' }
        return { state: 'done', body: unseal('command:' + id, row.value) }
      }
      if (!ready) return { state: 'offline' }
      db.prepare('DELETE FROM commands WHERE value IS NOT NULL AND at < ?').run(Date.now() - 7 * 86400000)
      if (Number(db.prepare('SELECT COUNT(*) AS count FROM commands').get()?.count) >= 4096) return { state: 'full' }
      db.prepare('INSERT INTO commands VALUES (?, ?, ?, NULL)').run(id, hash, Date.now())
      return { state: 'new' }
    },
    release(id: string) {
      db.prepare('DELETE FROM commands WHERE id = ? AND value IS NULL').run(id)
    },
    complete(id: string, body: string) {
      db.prepare('UPDATE commands SET value = ? WHERE id = ?').run(seal('command:' + id, body), id)
    },
  }
}

export type Store = ReturnType<typeof openStore>

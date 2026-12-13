import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import {
  LEGACY_EVENT_DEFAULT, RECEIPT_LIMIT, ensureReceiptSchema, readReceipt, recordReceipt,
} from './receipts.ts'
import type { ReceiptStorage, RowValue } from './receipts.ts'

/** Adapt node:sqlite to the Durable Object SQL surface the receipt table uses. */
export function sqliteStorage(db: DatabaseSync): ReceiptStorage {
  return {
    exec<T extends Record<string, RowValue>>(query: string, ...bindings: RowValue[]) {
      if (/^\s*(select|pragma)/i.test(query)) {
        const statement = db.prepare(query)
        return { toArray: () => statement.all(...bindings) as T[] }
      }
      if (bindings.length === 0) db.exec(query)
      else db.prepare(query).run(...bindings)
      return { toArray: () => [] as T[] }
    },
    transactionSync<T>(callback: () => T): T {
      db.exec('BEGIN')
      try {
        const value = callback()
        db.exec('COMMIT')
        return value
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

const temporaryDirectories: string[] = []

function temporaryDatabase(): { db: DatabaseSync; storage: ReceiptStorage; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'queue-receipts-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'receipts.sqlite')
  const db = new DatabaseSync(path)
  return { db, storage: sqliteStorage(db), path }
}

function closeDatabase(db: DatabaseSync): void {
  db.close()
}

after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

function columns(db: DatabaseSync): string[] {
  return db.prepare('PRAGMA table_info(receipts)').all()
    .map(row => String((row as { name: unknown }).name))
}

/**
 * Durable Object SQL does not resolve or execute a statement until its cursor is read. This
 * wrapper reproduces that laziness so a discarded cursor fails the tests instead of silently
 * skipping a migration or a receipt write.
 */
function lazyStorage(storage: ReceiptStorage): ReceiptStorage {
  return {
    exec<T extends Record<string, RowValue>>(query: string, ...bindings: RowValue[]) {
      let pending: { toArray(): T[] } | undefined
      return {
        toArray() {
          pending ??= storage.exec<T>(query, ...bindings)
          return pending.toArray()
        },
      }
    },
    transactionSync: callback => storage.transactionSync(callback),
  }
}

test('creates the schema and records idempotently with a durable delivery counter', () => {
  const db = new DatabaseSync(':memory:')
  const storage = sqliteStorage(db)
  ensureReceiptSchema(storage)
  ensureReceiptSchema(storage)

  assert.deepEqual(columns(db).sort(), [
    'deliveries', 'digest', 'event', 'event_id', 'message_count', 'seq',
  ])

  const input = { id: 'evt-1', digest: 'aa', event: 'messages.update', itemCount: 3 }
  assert.equal(recordReceipt(storage, input), 'recorded')
  assert.deepEqual(readReceipt(storage, input.id), {
    event: 'messages.update', items: 3, deliveries: 1,
  })

  assert.equal(recordReceipt(storage, { ...input, itemCount: 99 }), 'duplicate')
  assert.deepEqual(readReceipt(storage, input.id), {
    event: 'messages.update', items: 3, deliveries: 2,
  })

  assert.equal(recordReceipt(storage, { ...input, digest: 'bb' }), 'conflict')
  assert.deepEqual(readReceipt(storage, input.id), {
    event: 'messages.update', items: 3, deliveries: 2,
  })
  assert.equal(readReceipt(storage, 'missing'), undefined)
  db.close()
})

test('keeps the latest 1,000 receipts and documents the dedup window', () => {
  const db = new DatabaseSync(':memory:')
  const storage = sqliteStorage(db)
  ensureReceiptSchema(storage)

  for (let index = 0; index < RECEIPT_LIMIT + 5; index++) {
    assert.equal(recordReceipt(storage, {
      id: `evt-${index}`, digest: `digest-${index}`, event: 'messages.reaction', itemCount: 1,
    }), 'recorded')
  }
  const count = db.prepare('SELECT COUNT(*) AS count FROM receipts').get() as { count: number }
  assert.equal(count.count, RECEIPT_LIMIT)
  assert.equal(readReceipt(storage, 'evt-0'), undefined)
  assert.equal(readReceipt(storage, 'evt-4'), undefined)
  assert.deepEqual(readReceipt(storage, 'evt-5'), {
    event: 'messages.reaction', items: 1, deliveries: 1,
  })
  assert.deepEqual(readReceipt(storage, `evt-${RECEIPT_LIMIT + 4}`), {
    event: 'messages.reaction', items: 1, deliveries: 1,
  })

  // Outside the window the envelope ID is no longer known, so a late redelivery is new work.
  assert.equal(recordReceipt(storage, {
    id: 'evt-0', digest: 'digest-0', event: 'messages.reaction', itemCount: 1,
  }), 'recorded')
  db.close()
})

test('migrates a legacy table through a lazily evaluated SQL cursor', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE receipts (
      seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      digest TEXT NOT NULL,
      message_count INTEGER NOT NULL
    )
  `)
  const storage = sqliteStorage(db)
  // Durable Object SQL does not resolve a SELECT until its cursor is read. A discarded
  // cursor must not hide a missing column from the migration.
  const lazy = lazyStorage(storage)
  ensureReceiptSchema(lazy)
  assert.deepEqual(columns(db).sort(), [
    'deliveries', 'digest', 'event', 'event_id', 'message_count', 'seq',
  ])
  db.close()
})

test('executes inserts, updates and deletes through lazily evaluated cursors', () => {
  const db = new DatabaseSync(':memory:')
  const storage = sqliteStorage(db)
  ensureReceiptSchema(storage)
  const lazy = lazyStorage(storage)
  const input = { id: 'lazy-1', digest: 'aa', event: 'messages.reaction', itemCount: 1 }

  assert.equal(recordReceipt(lazy, input), 'recorded')
  assert.deepEqual(readReceipt(storage, input.id), {
    event: 'messages.reaction', items: 1, deliveries: 1,
  })
  assert.equal(recordReceipt(lazy, input), 'duplicate')
  assert.deepEqual(readReceipt(storage, input.id), {
    event: 'messages.reaction', items: 1, deliveries: 2,
  })
  assert.equal(recordReceipt(lazy, { ...input, digest: 'bb' }), 'conflict')
  assert.equal(readReceipt(storage, input.id)?.deliveries, 2)
  db.close()
})

test('migrates the live upsert-only table additively and preserves order', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE receipts (
      seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      digest TEXT NOT NULL,
      message_count INTEGER NOT NULL
    )
  `)
  const legacyInsert = db.prepare(
    'INSERT INTO receipts (seq, event_id, digest, message_count) VALUES (?, ?, ?, ?)',
  )
  legacyInsert.run(4, 'old-4', 'digest-4', 2)
  legacyInsert.run(9, 'old-9', 'digest-9', 5)

  const storage = sqliteStorage(db)
  ensureReceiptSchema(storage)
  assert.deepEqual(columns(db).sort(), [
    'deliveries', 'digest', 'event', 'event_id', 'message_count', 'seq',
  ])
  assert.deepEqual(readReceipt(storage, 'old-4'), {
    event: LEGACY_EVENT_DEFAULT, items: 2, deliveries: 1,
  })
  assert.deepEqual(readReceipt(storage, 'old-9'), {
    event: LEGACY_EVENT_DEFAULT, items: 5, deliveries: 1,
  })
  assert.deepEqual(
    db.prepare('SELECT seq FROM receipts ORDER BY seq').all().map(row => row.seq),
    [4, 9],
  )

  // A previous Worker release can still insert after the migration and still deduplicates.
  db.prepare('INSERT INTO receipts (event_id, digest, message_count) VALUES (?, ?, ?)')
    .run('rolled-back', 'digest-r', 1)
  assert.deepEqual(readReceipt(storage, 'rolled-back'), {
    event: LEGACY_EVENT_DEFAULT, items: 1, deliveries: 1,
  })
  assert.equal(recordReceipt(storage, {
    id: 'rolled-back', digest: 'digest-r', event: 'messages.upsert', itemCount: 1,
  }), 'duplicate')
  assert.equal(readReceipt(storage, 'rolled-back')?.deliveries, 2)
  db.close()
})

test('reopening the SQLite file keeps receipts and dedup after a restart', () => {
  const { db, storage, path } = temporaryDatabase()
  ensureReceiptSchema(storage)
  assert.equal(recordReceipt(storage, {
    id: 'restart', digest: 'before', event: 'messages.delete', itemCount: 2,
  }), 'recorded')
  closeDatabase(db)

  const reopened = new DatabaseSync(path)
  const reopenedStorage = sqliteStorage(reopened)
  ensureReceiptSchema(reopenedStorage)
  assert.deepEqual(readReceipt(reopenedStorage, 'restart'), {
    event: 'messages.delete', items: 2, deliveries: 1,
  })
  assert.equal(recordReceipt(reopenedStorage, {
    id: 'restart', digest: 'before', event: 'messages.delete', itemCount: 2,
  }), 'duplicate')
  assert.equal(recordReceipt(reopenedStorage, {
    id: 'restart', digest: 'after', event: 'messages.delete', itemCount: 2,
  }), 'conflict')
  reopened.close()
})

test('a failed transaction leaves no partial receipt', () => {
  const db = new DatabaseSync(':memory:')
  const storage = sqliteStorage(db)
  ensureReceiptSchema(storage)
  const failing: ReceiptStorage = {
    exec: storage.exec,
    transactionSync(callback) {
      return storage.transactionSync(() => {
        callback()
        throw new Error('synthetic after-write failure')
      })
    },
  }
  assert.throws(() => recordReceipt(failing, {
    id: 'rolled-back', digest: 'aa', event: 'messages.update', itemCount: 1,
  }), /synthetic after-write failure/)
  assert.equal(readReceipt(storage, 'rolled-back'), undefined)
  db.close()
})

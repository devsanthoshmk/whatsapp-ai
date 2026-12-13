/**
 * Receipt table shared by the Durable Object and the SQL tests. The table predates the
 * generalized intake, so `message_count` stays the physical item-count column and `event`
 * is added with an upsert default: the old Worker can still insert after a rollback, and
 * every pre-existing receipt came through the upsert parser (including the legacy shadow).
 */
export const RECEIPT_LIMIT = 1000
export const LEGACY_EVENT_DEFAULT = 'messages.upsert'

export type RowValue = string | number | null

export interface SqlCursor<T> {
  toArray(): T[]
}

/** Structural subset of the Durable Object SQL API used by this table. */
export interface ReceiptStorage {
  exec<T extends Record<string, RowValue>>(
    query: string, ...bindings: RowValue[]
  ): SqlCursor<T>
  transactionSync<T>(callback: () => T): T
}

export interface ReceiptInput {
  id: string
  digest: string
  event: string
  itemCount: number
}

export interface ReceiptRecord {
  event: string
  items: number
  deliveries: number
}

export type RecordResult = 'recorded' | 'duplicate' | 'conflict'

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS receipts (
    seq INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    event TEXT NOT NULL DEFAULT '${LEGACY_EVENT_DEFAULT}',
    deliveries INTEGER NOT NULL DEFAULT 1
  )
`

/**
 * Idempotent schema setup. Runs once per Durable Object wake; adds only the columns a live
 * table from the previous release is missing. Existing seq values, digests and the unique
 * event_id index are untouched.
 */
export function ensureReceiptSchema(storage: ReceiptStorage): void {
  storage.exec(CREATE_TABLE).toArray()
  addColumn(
    storage,
    'event',
    `ALTER TABLE receipts ADD COLUMN event TEXT NOT NULL DEFAULT '${LEGACY_EVENT_DEFAULT}'`,
  )
  addColumn(
    storage,
    'deliveries',
    'ALTER TABLE receipts ADD COLUMN deliveries INTEGER NOT NULL DEFAULT 1',
  )
}

function addColumn(storage: ReceiptStorage, column: string, alter: string): void {
  try {
    // Durable Object SQL evaluates a SELECT cursor lazily: without reading it, a missing
    // column never throws and the ALTER below would be skipped.
    storage.exec(`SELECT ${column} FROM receipts LIMIT 0`).toArray()
  } catch {
    storage.exec(alter).toArray()
  }
}

/**
 * Record one delivery. The transaction returns `recorded` for a new envelope, `duplicate`
 * for the same bytes under a retained ID, and `conflict` for a different body under the
 * same ID. A duplicate bumps a content-free delivery counter so operators can see that a
 * redelivery was deduplicated; a conflict never changes the stored row.
 */
export function recordReceipt(storage: ReceiptStorage, input: ReceiptInput): RecordResult {
  return storage.transactionSync(() => {
    const existing = storage.exec<{ digest: string }>(
      'SELECT digest FROM receipts WHERE event_id = ?', input.id,
    ).toArray()[0]
    if (existing) {
      if (existing.digest !== input.digest) return 'conflict'
      // Durable Object SQL is lazy: a write only runs when its cursor is read.
      storage.exec(
        'UPDATE receipts SET deliveries = deliveries + 1 WHERE event_id = ?', input.id,
      ).toArray()
      return 'duplicate'
    }

    storage.exec(
      `INSERT INTO receipts (event_id, digest, message_count, event)
       VALUES (?, ?, ?, ?)`,
      input.id, input.digest, input.itemCount, input.event,
    ).toArray()
    storage.exec(
      'DELETE FROM receipts WHERE seq <= (SELECT MAX(seq) FROM receipts) - ?', RECEIPT_LIMIT,
    ).toArray()
    return 'recorded'
  })
}

export function readReceipt(storage: ReceiptStorage, id: string): ReceiptRecord | undefined {
  const row = storage.exec<{ event: string; message_count: number; deliveries: number }>(
    'SELECT event, message_count, deliveries FROM receipts WHERE event_id = ?', id,
  ).toArray()[0]
  if (!row) return
  return { event: row.event, items: row.message_count, deliveries: row.deliveries }
}

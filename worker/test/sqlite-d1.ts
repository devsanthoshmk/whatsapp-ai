import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface SqliteStatementSync {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { lastInsertRowid: number | bigint; changes: number | bigint };
}

interface SqliteDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementSync;
  close(): void;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (location: string) => SqliteDatabaseSync;
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(__dirname, '../migrations');

function estimateRowsWritten(sql: string, changes: number): number {
  if (changes <= 0) return 0;
  const upper = sql.trimStart().toUpperCase();
  if (upper.startsWith('SELECT')) return 0;
  if (upper.includes('INTO MESSAGES') || upper.includes('FROM MESSAGES') || upper.includes('UPDATE MESSAGES')) {
    return changes * 6;
  }
  if (upper.includes('INTO CHATS') || upper.includes('UPDATE CHATS')) {
    return changes * 3;
  }
  if (upper.includes('INTO CONTACTS') || upper.includes('UPDATE CONTACTS')) {
    return changes * 2;
  }
  if (upper.includes('INTO CALLS') || upper.includes('FROM CALLS')) {
    return changes * 4;
  }
  if (upper.includes('INTO GROUP_EVENTS') || upper.includes('FROM GROUP_EVENTS')) {
    return changes * 5;
  }
  if (upper.includes('INTO AI_JOBS') || upper.includes('FROM AI_JOBS') || upper.includes('UPDATE AI_JOBS')) {
    return changes * 4;
  }
  return changes;
}

type BoundOp = {
  sql: string;
  args: unknown[];
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(): Promise<T[]>;
};

export function createTestD1Database(): { db: D1Database; rawDb: SqliteDatabaseSync } {
  const rawDb = new DatabaseSync(':memory:');
  const migrations = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  for (const file of migrations) {
    rawDb.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8'));
  }

  const normalizeArgs = (args: unknown[]): Array<string | number | Uint8Array | null> =>
    args.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'string' || typeof v === 'number' || v instanceof Uint8Array) return v;
      return String(v);
    });

  const makeMeta = (
    sql: string,
    changes: number,
    lastRowId: number,
    rowsRead: number,
  ): D1Meta & Record<string, unknown> => ({
    duration: 0.5,
    size_after: 0,
    rows_read: rowsRead,
    rows_written: estimateRowsWritten(sql, changes),
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  });

  const makeBound = (sql: string, args: unknown[]): BoundOp => ({
    sql,
    args,
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = rawDb.prepare(sql);
      const row = stmt.get(...normalizeArgs(args)) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] ?? null) as T | null;
      return { ...row } as T;
    },
    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = rawDb.prepare(sql);
      const rows = (stmt.all(...normalizeArgs(args)) as Array<Record<string, unknown>>).map((r) => ({
        ...r,
      }));
      return {
        success: true,
        results: rows as T[],
        meta: makeMeta(sql, 0, 0, rows.length),
      };
    },
    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = rawDb.prepare(sql);
      const res = stmt.run(...normalizeArgs(args));
      const changes = Number(res.changes ?? 0);
      const lastRowId = Number(res.lastInsertRowid ?? 0);
      return {
        success: true,
        results: [] as T[],
        meta: makeMeta(sql, changes, lastRowId, 0),
      };
    },
    async raw<T = unknown[]>(): Promise<T[]> {
      const stmt = rawDb.prepare(sql);
      const rows = stmt.all(...normalizeArgs(args)) as Array<Record<string, unknown>>;
      return rows.map((r) => Object.values(r)) as T[];
    },
  });

  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return makeBound(sql, args);
        },
        first<T = Record<string, unknown>>(colName?: string) {
          return makeBound(sql, []).first<T>(colName);
        },
        all<T = Record<string, unknown>>() {
          return makeBound(sql, []).all<T>();
        },
        run<T = Record<string, unknown>>() {
          return makeBound(sql, []).run<T>();
        },
        raw<T = unknown[]>() {
          return makeBound(sql, []).raw<T>();
        },
      };
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      rawDb.exec('BEGIN');
      try {
        for (const s of statements as unknown as BoundOp[]) {
          const isSelect = s.sql.trimStart().toUpperCase().startsWith('SELECT');
          results.push(isSelect ? await s.all<T>() : await s.run<T>());
        }
        rawDb.exec('COMMIT');
        return results;
      } catch (err) {
        rawDb.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      rawDb.exec(query);
      return { count: 1, duration: 0.5 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;

  return { db, rawDb };
}

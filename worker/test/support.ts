import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { AiRequest, AiResult, AiRunner } from '../src/ai.ts'
import { readConfig } from '../src/config.ts'
import type { WorkConfig } from '../src/config.ts'
import type { HandoffItem, WorkEnvelope } from '../src/envelope.ts'
import type { Logger } from '../src/log.ts'
import type { ReplyResult, ReplySender, ReplyTarget } from '../src/reply.ts'
import type { WorkDb, WorkResult, WorkStatement } from '../src/types.ts'

const schema = [
  '0005_work_jobs.sql', '0006_work_retention_index.sql', '0007_group_tool_usage.sql',
  '0008_work_pi.sql', '0009_work_pi_history.sql', '0010_work_pi_context.sql', '0011_work_pi_canary.sql',
  '0012_work_pi_resources.sql', '0013_work_pi_google_gemma.sql', '0014_work_pi_admission_alerts.sql',
  '0015_work_pi_reactions.sql',
  '0016_work_pi_failures.sql',
].map(name => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8')).join('\n')

class SqliteStatement implements WorkStatement {
  readonly #raw: DatabaseSync
  readonly #query: string
  readonly #bindings: unknown[]

  constructor(raw: DatabaseSync, query: string, bindings: unknown[] = []) {
    this.#raw = raw
    this.#query = query
    this.#bindings = bindings
  }

  bind(...values: unknown[]): WorkStatement {
    return new SqliteStatement(this.#raw, this.#query, values)
  }

  async run(): Promise<WorkResult> {
    const result = this.#raw.prepare(this.#query).run(
      ...(this.#bindings as (string | number | null)[]),
    )
    return { meta: { changes: Number(result.changes) } }
  }

  async first<T = unknown>(): Promise<T | null> {
    const row = this.#raw.prepare(this.#query).get(
      ...(this.#bindings as (string | number | null)[]),
    )
    return (row ?? null) as T | null
  }

  async all<T = unknown>(): Promise<{ results: T[] }> {
    return {
      results: this.#raw.prepare(this.#query).all(
        ...(this.#bindings as (string | number | null)[]),
      ) as T[],
    }
  }
}

/** node:sqlite adapted to the D1 surface this Worker uses. */
export function sqliteDb(): { db: WorkDb; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:')
  raw.exec(schema)
  return {
    raw,
    db: {
      prepare(query: string): WorkStatement {
        return new SqliteStatement(raw, query)
      },
      async batch(statements: WorkStatement[]): Promise<WorkResult[]> {
        raw.exec('BEGIN')
        try {
          const results: WorkResult[] = []
          for (const statement of statements) results.push(await statement.run())
          raw.exec('COMMIT')
          return results
        } catch (error) {
          raw.exec('ROLLBACK')
          throw error
        }
      },
    },
  }
}

export const SESSION = 'synthetic-test-session'
export const CHAT = '111111111111@s.whatsapp.net'

let envelopeCounter = 0
let itemCounter = 0

export function envelopeId(): string {
  envelopeCounter += 1
  return '00000000-0000-4000-8000-' + String(envelopeCounter).padStart(12, '0')
}

export function item({ key = {}, ...rest }: {
  key?: Partial<HandoffItem['key']>
} & Partial<Omit<HandoffItem, 'key'>> = {}): HandoffItem {
  itemCounter += 1
  return {
    key: {
      id: 'MSG' + String(itemCounter).padStart(4, '0'),
      remoteJid: CHAT,
      fromMe: false,
      participant: null,
      participantAlt: null,
      remoteJidAlt: null,
      ...key,
    },
    kind: rest.kind ?? 'text',
    text: rest.text === undefined ? 'Hello there' : rest.text,
    timestamp: rest.timestamp === undefined ? 1_760_000_000 : rest.timestamp,
  }
}

export function envelope(
  items: HandoffItem[],
  overrides: Partial<WorkEnvelope> = {},
): WorkEnvelope {
  return {
    version: 1,
    envelopeId: envelopeId(),
    event: 'messages.upsert',
    receivedAt: 1_760_000_000_000,
    sessionId: SESSION,
    itemCount: items.length,
    items,
    ...overrides,
  }
}

export function config(overrides: Partial<WorkConfig> = {}): WorkConfig {
  return {
    ...readConfig({ WORK_TEST_JID_ALLOWLIST: CHAT, REPLY_ENABLED: 'false' }),
    ...overrides,
  }
}

export interface CapturedLine {
  level: 'info' | 'warn'
  at: string
  fields: Record<string, unknown>
}

export function capturingLogger(): { logger: Logger; lines: CapturedLine[] } {
  const lines: CapturedLine[] = []
  return {
    lines,
    logger: {
      info(at, fields) {
        lines.push({ level: 'info', at, fields: { ...fields } })
      },
      warn(at, fields) {
        lines.push({ level: 'warn', at, fields: { ...fields } })
      },
    },
  }
}

export function fakeAi(
  respond: (request: AiRequest) => Promise<AiResult> = async request => ({
    text: 'Synthetic reply for ' + String(request.promptChars) + ' chars.',
    inputTokens: 12,
    outputTokens: 6,
    neurons: 1,
  }),
): AiRunner & { calls: AiRequest[] } {
  const calls: AiRequest[] = []
  return {
    calls,
    async run(request) {
      calls.push(request)
      return respond(request)
    },
  }
}

export function fakeRelay(
  respond: (target: ReplyTarget) => Promise<ReplyResult> = async () => ({
    kind: 'sent',
    messageId: 'OUTBOUND',
  }),
): ReplySender & { calls: ReplyTarget[] } {
  const calls: ReplyTarget[] = []
  return {
    calls,
    async send(target) {
      calls.push(target)
      return respond(target)
    },
  }
}

let clock = 1_760_000_000_000

export function tick(ms = 1000): number {
  clock += ms
  return clock
}

export interface RunOverrides {
  config?: WorkConfig
  ai?: AiRunner & { calls?: unknown[] }
  relay?: ReplySender | null
  logger?: Logger
  now?: () => number
  newId?: () => string
  sleep?: (ms: number) => Promise<void>
}

let idCounter = 0

export function runDeps(overrides: RunOverrides = {}) {
  return {
    config: overrides.config ?? config(),
    ai: overrides.ai ?? fakeAi(),
    relay: overrides.relay === undefined ? null : overrides.relay,
    logger: overrides.logger ?? capturingLogger().logger,
    now: overrides.now ?? (() => clock),
    newId: overrides.newId ?? (() => {
      idCounter += 1
      return 'job-' + String(idCounter).padStart(6, '0')
    }),
    sleep: overrides.sleep ?? (async () => {}),
  }
}

/** Structural subset of the D1 API used by this Worker. Tests adapt node:sqlite to it. */
export interface WorkResult {
  meta: { changes: number }
}

export interface WorkStatement {
  bind(...values: unknown[]): WorkStatement
  run(): Promise<WorkResult>
  first<T = unknown>(): Promise<T | null>
  all<T = unknown>(): Promise<{ results: T[] }>
}

export interface WorkDb {
  prepare(query: string): WorkStatement
  batch(statements: WorkStatement[]): Promise<WorkResult[]>
}

/** Structural subset of a service binding; tests pass a normal fetch function. */
export interface ServiceFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>
}

/** Structural subset of the Workers AI binding. */
export interface AiBinding {
  run(model: string, input: unknown): Promise<unknown>
}

export interface WorkEnv {
  DB: WorkDb
  AI: AiBinding
  RELAY?: ServiceFetcher
  REPLY_ENABLED?: string
  GROUP_TOOL_ENABLED?: string
  RELAY_CALLER_KEY?: string
  AI_MODEL?: string
  MAX_AI_NEURONS_PER_DAY?: string
  MAX_D1_WRITES_PER_DAY?: string
  MAX_JOBS_PER_DAY?: string
  MAX_GROUP_TOOLS_PER_DAY?: string
  WORK_TEST_JID_ALLOWLIST?: string
}

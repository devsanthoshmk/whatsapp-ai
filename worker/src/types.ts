import type { PiJobNamespace } from './pi-contract.ts'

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
  PI_JOBS?: PiJobNamespace
  WORK_PI_ENABLED?: string
  WORK_LOADING_REACTIONS_ENABLED?: string
  WORK_PI_ALL_CHATS_ENABLED?: string
  WORK_PI_JID_ALLOWLIST?: string
  WORK_PI_LIVE_CANARY?: string
  WORK_PI_PREVIEW_TOKEN?: string
  WORK_PI_GOOGLE_GEMMA_ENABLED?: string
  WORK_PI_GOOGLE_GEMMA_API_KEY?: string
  WORK_PI_HISTORY_ENABLED?: string
  WORK_PI_HISTORY_JID_ALLOWLIST?: string
  WORK_PI_CONVERSATION_ENABLED?: string
  WORK_PI_PUBLIC_SEARCH_ENABLED?: string
  WORK_PI_TAVILY_KEYLESS?: string
  TAVILY_API_KEY?: string
  WORK_PI_SKILL_SELECTOR?: string
  WORK_PI_SKILL_SELECTOR_APPROVED?: string
  WORK_PI_GEMINI_API_KEY?: string
  WORK_PI_GEMINI_DECISIONS_URL?: string
  WORK_PI_GEMINI_DECISIONS_VERIFIED?: string
  AI: AiBinding
  RELAY?: ServiceFetcher
  WORK_OPERATOR_ALERTS_ENABLED?: string
  WORK_PI_FAILURE_ALERTS_ENABLED?: string
  WORK_OPERATOR_ALERT_JID?: string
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

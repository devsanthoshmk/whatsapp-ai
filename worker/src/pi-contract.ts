import type { PiFailure } from './pi-failure.ts'
import type { HandoffKey } from './envelope.ts'
import type { PiHistoryContext } from './pi-history.ts'

export const PI_MODEL = '@cf/google/gemma-4-26b-a4b-it'
export const PI_SKILL_SELECTOR_NEURONS = 25
/** Initial completion plus up to two bounded tool-follow-up completions. */
export const PI_MODEL_STAGES = 3
export const PI_TRANSCRIPT_MS = 24 * 60 * 60 * 1000

export type PiSource = 'bridge' | 'synthetic'
export type PiJobState = 'ready' | 'replied' | 'failed' | 'reconcile'

export interface PiChatScope {
  readonly sessionId: string
  readonly chatJid: string
  readonly previewId: string | null
  readonly source: PiSource
}

export interface PiConversationScope {
  scopeHash: string
  receivedAt: number
}

export interface PiRunInput {
  triggerKey?: HandoffKey
  scope: PiChatScope
  jobId: string
  text: string
  expiresAt: number
  deadline?: number
  canaryFingerprint?: string
  history?: PiHistoryContext
  historyText?: string
  conversation?: PiConversationScope
}

/**
 * Every outbound mutation from the Pi pipeline is an explicit intent. Tools register
 * typed operations here and send them through this dispatcher, with an application-issued
 * idempotency key and destination. Preview dispatchers hold only a capture capability.
 */
export interface PiMutation {
  operation: 'messages.text'
  idempotencyKey: string
  input: { jid: string; text: string }
}

export type PiMutationOutcome = 'captured' | 'disabled' | 'sent' | 'failed' | 'unknown' | 'timed_out'

export interface PiEffectDispatcher {
  dispatch(intent: PiMutation): Promise<PiMutationOutcome>
}

export interface PiRunResult {
  state: PiJobState
  effects?: PiMutation[]
  failureCode?: string
  failure?: PiFailure
}

export interface PiJobStub {
  run(input: PiRunInput): Promise<PiRunResult>
  results(): Promise<PiRunResult | null>
  purge(expiresAt: number): Promise<void>
}

export interface PiJobNamespace {
  getByName(name: string): PiJobStub
}

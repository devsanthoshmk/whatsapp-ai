import { isAiRateLimit } from './ai.ts'

type Provider = 'google-gemma' | 'workers-ai'

interface ModelFailure {
  provider: Provider
  code: string
  message: string
}

export interface PiFailure {
  stage: 'model' | 'harness' | 'reply' | 'job'
  code: string
  message: string
  turn?: number
  provider?: Provider
  reason?: string
  primary?: ModelFailure
}

const messages = new Map([
  ['pi_attempt_closed', 'The Pi job expired before inference could start.'],
  ['pi_budget_exhausted', 'The Workers AI reservation was denied by the daily budget.'],
  ['pi_invalid_model_output', 'The model response was empty, malformed, or contained control markup.'],
  ['pi_google_budget', 'The Google Gemma request was denied by the quota or rate limit.'],
  ['pi_google_unconfigured', 'Google Gemma is disabled or has no API key.'],
  ['pi_google_unavailable', 'Google Gemma could not run this request.'],
  ['pi_model_timeout', 'The inference request timed out.'],
  ['pi_prompt_rejected', 'The model request exceeded its size or privacy limits.'],
  ['pi_tool_call_rejected', 'The model returned an invalid tool call.'],
  ['pi_tools_mismatch', 'The model tool catalog did not match the allowed tools.'],
])

// Exact whole-message matches. A provider can echo arbitrary input in its errors.
const providerMessages = new Set([
  'Too Many Requests',
  'Service Unavailable',
  'Internal Server Error',
  'Gateway Timeout',
  'The model is overloaded. Please try again later.',
  'This model is currently experiencing high demand. Please try again later.',
  'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
])

function safeProviderMessage(message: unknown): string | undefined {
  return typeof message === 'string' && providerMessages.has(message) ? message : undefined
}

export class PiToolRejection extends Error {
  readonly reason: string

  constructor(reason: string) {
    super('pi_tool_call_rejected')
    this.reason = reason
  }
}

export class GoogleGemmaSkipped extends Error {
  readonly reason: string

  constructor(code: string, reason: string) {
    super(code)
    this.reason = reason
  }
}

export class GoogleGemmaHttpError extends Error {
  readonly detail: string

  constructor(status: number, message: unknown) {
    super(status === 429 ? 'pi_google_budget' : 'pi_google_unavailable')
    const safe = safeProviderMessage(message)
    this.detail = 'HTTP ' + status + (safe ? ' — ' + safe : '')
  }
}

export function modelFailure(provider: Provider, error: unknown): ModelFailure {
  const message = error instanceof Error || error instanceof DOMException ? error.message : undefined
  if (error instanceof GoogleGemmaHttpError) return { provider, code: error.message, message: error.detail }
  const timedOut = error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')
  const code = timedOut ? 'pi_model_timeout' :
    message && messages.has(message) ? message : isAiRateLimit(error) ? 'ai_rate_limit' : 'ai_failed'
  return {
    provider, code,
    message: safeProviderMessage(message) ?? messages.get(code) ??
      (code === 'ai_rate_limit' ? 'The provider reported a rate limit.' : 'The provider request failed.'),
  }
}

export function preparationFailure(error: unknown, turn: number): PiFailure {
  const message = error instanceof Error ? error.message : ''
  const code = messages.has(message) ? message : 'ai_failed'
  return { stage: 'model', turn, code, message: messages.get(code) ?? 'Model request preparation failed.' }
}

export function harnessTimeoutFailure(): PiFailure {
  return { stage: 'harness', code: 'pi_model_timeout', message: 'The Pi harness timed out before producing a reply.' }
}

export function serializePiFailure(failure: PiFailure): string {
  const detail = JSON.stringify(failure)
  if (new TextEncoder().encode(detail).length <= 512) return detail
  const { stage, code, turn, provider } = failure
  return JSON.stringify({
    stage, code: messages.has(code) ? code : 'pi_failed', turn, provider,
    message: 'The full diagnostic exceeded the storage limit.',
  })
}

export class PiInferenceError extends Error {
  readonly failure: PiFailure

  constructor(failure: PiFailure) {
    super(failure.code)
    this.failure = failure
  }
}

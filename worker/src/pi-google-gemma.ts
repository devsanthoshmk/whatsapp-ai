import type { AssistantMessage } from '@earendil-works/pi-ai'
import { MAX_OUTPUT_TOKENS } from './ai.ts'
import { readBoundedJson } from './envelope.ts'
import { GoogleGemmaHttpError, GoogleGemmaSkipped, PiToolRejection } from './pi-failure.ts'
import { hasModelControlMarkup, record, validateToolCall, type PreparedPiModel } from './pi-model.ts'
import { composeReply } from './reply.ts'
import type { WorkDb, WorkEnv } from './types.ts'

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/gemma-4-31b-it:generateContent'
const maxBodyBytes = 4096
export const GOOGLE_GEMMA_TIMEOUT_MS = 8_000
export const GOOGLE_GEMMA_CALLS_PER_DAY = 30
export const pacificDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
})

/** One atomic ledger preserves the rolling minute across the Pacific day boundary. */
export async function reserveGoogleGemma(db: WorkDb, now: number, latest = now): Promise<boolean> {
  const day = pacificDay.format(now)
  const result = await db.prepare(`
    INSERT INTO work_pi_google_usage (id, day_pacific, calls, previous_at, latest_at)
    VALUES (1, ?, 1, 0, ?)
    ON CONFLICT(id) DO UPDATE SET
      day_pacific = excluded.day_pacific,
      calls = CASE WHEN day_pacific = excluded.day_pacific THEN calls + 1 ELSE 1 END,
      previous_at = latest_at,
      latest_at = MAX(excluded.latest_at, latest_at)
    WHERE previous_at <= ? - 60000
      AND (excluded.day_pacific > day_pacific OR
        (excluded.day_pacific = day_pacific AND calls < ?))
    RETURNING id
  `).bind(day, latest, now, GOOGLE_GEMMA_CALLS_PER_DAY).first()
  return result !== null
}

/** Transport identifiers are never serialized. Reject free text containing known or recognizable identifiers. */
function permitsGoogleText(text: string, identifiers: readonly (string | undefined)[]): boolean {
  const normalized = text.normalize('NFKC')
  const withoutDates = normalized.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
  return !identifiers.some(value => value && normalized.toLowerCase().includes(value.normalize('NFKC').toLowerCase())) &&
    !/@(?:s\.whatsapp\.net|g\.us|lid|c\.us|broadcast|newsletter)\b|\bchat\.whatsapp\.com\/|\bwa\.me\//iu.test(normalized) &&
    !/\p{Nd}(?:[\s().+-]*\p{Nd}){6}/u.test(withoutDates) &&
    !/\b(?:AIza[\w-]{20,}|tvly-[\w-]+|sk-[\w-]{12,}|[a-f0-9]{32,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/i.test(normalized) &&
    !/\b(?:api[ _-]?key|session[ _-]?id|authorization|bearer)\s*[:=]/i.test(normalized)
}

function permitsGoogleReference(value: unknown, identifiers: readonly (string | undefined)[]): boolean {
  if (typeof value === 'string') return permitsGoogleText(value, identifiers)
  if (value && typeof value === 'object') {
    return Object.values(value).every(child => permitsGoogleReference(child, identifiers))
  }
  return true
}

const GOOGLE_HTTP_CODES = new Set([
  'INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'PERMISSION_DENIED', 'UNAUTHENTICATED',
  'NOT_FOUND', 'RESOURCE_EXHAUSTED', 'INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED',
])
const GOOGLE_FINISH_REASONS = new Set([
  'STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT',
  'MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'OTHER',
])

function googleHttpReason(error: Record<string, unknown> | undefined): string {
  const message = error?.message
  if (typeof message === 'string' && /(?:parametersJsonSchema|parameters_json_schema|functionDeclarations|function_declarations)/i.test(message)) {
    return 'function_schema'
  }
  if (typeof message === 'string' && /system_?instruction/i.test(message)) return 'system_instruction'
  const code = error?.status
  return typeof code === 'string' && GOOGLE_HTTP_CODES.has(code) ? code : 'http_error'
}

export async function runGoogleGemma(
  env: WorkEnv, prepared: PreparedPiModel, expiresAt: number, scopeIdentifiers: readonly string[],
  observe?: (status: number, code: string) => void,
): Promise<AssistantMessage['content']> {
  const key = env.WORK_PI_GOOGLE_GEMMA_API_KEY
  if (env.WORK_PI_GOOGLE_GEMMA_ENABLED !== 'true' || !key) throw new Error('pi_google_unconfigured')
  // Pi's ordinary tool transcript lacks Gemini's original model parts (including thought signatures).
  // Public synthesis is prepared as independent reference data and can use a fresh request.
  if (prepared.hasToolTranscript) throw new GoogleGemmaSkipped('pi_google_unavailable', 'native_tool_transcript')
  if (!scopeIdentifiers.length) throw new GoogleGemmaSkipped('pi_google_unavailable', 'missing_scope')
  const started = Date.now()
  if (started >= expiresAt) throw new Error('pi_attempt_closed')
  const deadline = Math.min(expiresAt, started + GOOGLE_GEMMA_TIMEOUT_MS)
  if (pacificDay.format(started) !== pacificDay.format(deadline)) {
    throw new GoogleGemmaSkipped('pi_google_unavailable', 'pacific_day_boundary')
  }

  const identifiers = [...scopeIdentifiers, key, env.TAVILY_API_KEY, env.WORK_PI_GEMINI_API_KEY,
    env.RELAY_CALLER_KEY, env.WORK_PI_PREVIEW_TOKEN, env.WORK_OPERATOR_ALERT_JID]
  if (![prepared.instructions, prepared.request].every(text => permitsGoogleText(text, identifiers)) ||
    !permitsGoogleReference(prepared.reference, identifiers)) {
    throw new GoogleGemmaSkipped('pi_prompt_rejected', 'privacy')
  }
  const declarations = prepared.tools.map(({ function: { name, description, parameters } }) => ({
    name, description, parametersJsonSchema: parameters,
  }))
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: prepared.instructions }] },
    contents: [{ role: 'user', parts: [{ text: prepared.userContent }] }],
    generationConfig: {
      maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.4,
      thinkingConfig: { thinkingLevel: 'MINIMAL' },
    },
    ...(declarations.length && { tools: [{ functionDeclarations: declarations }] }),
  })
  if (new TextEncoder().encode(body).length > maxBodyBytes) {
    throw new GoogleGemmaSkipped('pi_prompt_rejected', 'request_size')
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('pi_model_timeout')), Math.max(0, deadline - Date.now()))
    })
    if (!await Promise.race([reserveGoogleGemma(env.DB, started, deadline), timeout])) {
      throw new Error('pi_google_budget')
    }
  } finally {
    clearTimeout(timer)
  }
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('pi_model_timeout')
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    redirect: 'manual',
    signal: AbortSignal.timeout(remaining),
    body,
  })
  if (!response.ok) {
    const parsed = await readBoundedJson(response.body, 2048).catch(() => null)
    const error = parsed?.ok ? record(record(parsed.value)?.error) : undefined
    observe?.(response.status, googleHttpReason(error))
    throw new GoogleGemmaHttpError(response.status, error?.message)
  }
  const parsed = await readBoundedJson(response.body, 16_384)
  const candidates = parsed.ok ? record(parsed.value)?.candidates : undefined
  const candidate = Array.isArray(candidates) && candidates.length === 1 ? record(candidates[0]) : undefined
  const finish = candidate?.finishReason
  observe?.(response.status, typeof finish === 'string' && GOOGLE_FINISH_REASONS.has(finish)
    ? finish : 'unrecognized_output')
  const parts = record(candidate?.content)?.parts
  if (candidate?.finishReason === 'MALFORMED_FUNCTION_CALL') throw new PiToolRejection('provider_malformed_call')
  if (candidate?.finishReason !== 'STOP' || !Array.isArray(parts) || !parts.length) {
    throw new Error('pi_invalid_model_output')
  }
  const output = parts.map(record)
  if (output.some(part => !part)) throw new Error('pi_invalid_model_output')
  if (output.some(part => part?.functionResponse !== undefined)) throw new PiToolRejection('unexpected_function_response')
  const calls = output.filter(part => part?.functionCall !== undefined)
  if (calls.length) {
    if (calls.length !== 1) throw new PiToolRejection('multiple_calls')
    const call = record(calls[0]?.functionCall)
    if (!call) throw new PiToolRejection('invalid_call_shape')
    const args = validateToolCall(prepared, call.name, call.args)
    return [{ type: 'toolCall', id: 'google-' + crypto.randomUUID(), name: call.name as string, arguments: args }]
  }
  const answer = output.filter(part => part?.thought !== true && typeof part?.text === 'string')
    .map(part => part!.text).join('')
  if (!composeReply(answer) || hasModelControlMarkup(answer)) throw new Error('pi_invalid_model_output')
  return [{ type: 'text', text: answer }]
}

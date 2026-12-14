/**
 * One structured line per outcome, from an allowlist of scalar fields. Message text, JIDs,
 * phone numbers, message/envelope IDs, run tokens, prompts, headers and tokens are never
 * logged.
 */
export type LogCode =
  | 'invalid_envelope'
  | 'session_missing'
  | 'chat_not_allowlisted'
  | 'non_text'
  | 'from_me'
  | 'unsupported_chat'
  | 'daily_ai_cap'
  | 'daily_d1_cap'
  | 'daily_job_cap'
  | 'daily_group_tool_cap'
  | 'ai_failed'
  | 'ai_timeout'
  | 'empty_reply'
  | 'whatsapp_unavailable'
  | 'session_changed'
  | 'outcome_unknown'
  | 'mutations_disabled'
  | 'tools_disabled'
  | 'relay_unconfigured'
  | 'relay_unauthorized'
  | 'relay_error'
  | 'schema_missing'

export interface LogFields {
  name?: string
  items?: number
  jobs?: number
  created?: number
  skipped?: number
  state?: string
  code?: LogCode | string
  status?: number
  attempt?: number
  neurons?: number
  ms?: number
}

export interface Logger {
  info(at: string, fields?: LogFields): void
  warn(at: string, fields?: LogFields): void
}

function write(level: 'info' | 'warn', at: string, fields?: LogFields): void {
  const line = { at, ...fields }
  if (level === 'warn') console.warn(JSON.stringify(line))
  else console.info(JSON.stringify(line))
}

export const logger: Logger = {
  info: (at, fields) => write('info', at, fields),
  warn: (at, fields) => write('warn', at, fields),
}

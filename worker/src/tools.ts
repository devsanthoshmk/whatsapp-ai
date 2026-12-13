import { normalizeRelayKey, postToWorkRelay, relayErrorCode } from './relay.ts'
import type { ServiceFetcher } from './types.ts'

/** Mirrors the bridge `groups.create` input bounds. */
export const MAX_GROUP_SUBJECT_CHARS = 256
export const MAX_GROUP_PARTICIPANTS = 32
export const MAX_GROUP_TOOL_BODY_BYTES = 16 * 1024

export type GroupHistoryMode = 'admin_share' | 'all_member_share'

export interface GroupCreateInput {
  subject: string
  participants: string[]
  memberShareGroupHistoryMode?: GroupHistoryMode
}

export type GroupCreateResult =
  | { kind: 'created'; groupJid: string }
  | { kind: 'retry'; code: string }
  | { kind: 'gate_closed'; code: string }
  | { kind: 'stopped'; code: string }

export interface GroupCreator {
  create(
    input: GroupCreateInput, sessionId: string, idempotencyKey: string,
  ): Promise<GroupCreateResult>
}

/** Same participant grammar the bridge accepts; no arbitrary chat or broadcast JIDs. */
const PARTICIPANT_JID = /^\d{1,24}(?::\d{1,5})?@(?:s\.whatsapp\.net|lid|hosted|hosted\.lid)$/
/** A created group is always a `@g.us` JID; anything else is an unconfirmed outcome. */
const GROUP_JID = /^\d{1,24}(?:-\d{1,24})?@g\.us$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type GroupCreateParse =
  | { ok: true; value: GroupCreateInput }
  | { ok: false }

/**
 * Strict tool input. The bridge validates again, but rejecting unknown keys and non-user JIDs
 * here keeps a tool caller from widening the operation through this route.
 */
export function parseGroupCreateInput(value: unknown): GroupCreateParse {
  if (!isRecord(value)) return { ok: false }
  if (Object.keys(value).some(key =>
    !['subject', 'participants', 'memberShareGroupHistoryMode'].includes(key))) {
    return { ok: false }
  }
  const { subject, participants, memberShareGroupHistoryMode } = value
  if (typeof subject !== 'string' || subject.length === 0 ||
    subject.length > MAX_GROUP_SUBJECT_CHARS) {
    return { ok: false }
  }
  if (!Array.isArray(participants) || participants.length === 0 ||
    participants.length > MAX_GROUP_PARTICIPANTS) {
    return { ok: false }
  }
  if (participants.some(participant =>
    typeof participant !== 'string' || !PARTICIPANT_JID.test(participant))) {
    return { ok: false }
  }
  if (new Set(participants).size !== participants.length) return { ok: false }
  if (memberShareGroupHistoryMode !== undefined &&
    memberShareGroupHistoryMode !== 'admin_share' &&
    memberShareGroupHistoryMode !== 'all_member_share') {
    return { ok: false }
  }
  return {
    ok: true,
    value: {
      subject,
      participants,
      ...(memberShareGroupHistoryMode === undefined
        ? {}
        : { memberShareGroupHistoryMode }),
    },
  }
}

function createdGroupJid(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (!isRecord(parsed) || !isRecord(parsed.result)) return
    const id = parsed.result.id
    return typeof id === 'string' && GROUP_JID.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * One `groups.create` through the queue Worker's private mutation entrypoint. The caller owns
 * the session and the stable idempotency key: a transient 503 is retried with the same key and
 * an already-completed create replays instead of creating a second group.
 */
export function createGroupCreator(
  fetcher: ServiceFetcher | undefined, callerKey: string | undefined,
): GroupCreator | null {
  const key = normalizeRelayKey(callerKey)
  if (!fetcher || !key) return null
  return {
    async create(input, sessionId, idempotencyKey) {
      const response = await postToWorkRelay(fetcher, key, {
        path: '/work/v1/operations/groups.create',
        body: JSON.stringify(input),
        sessionId,
        idempotencyKey,
      })
      if (response.kind === 'unreachable') return { kind: 'retry', code: 'relay_unreachable' }

      const code = relayErrorCode(response.body)
      if (response.status === 200) {
        const groupJid = createdGroupJid(response.body)
        return groupJid
          ? { kind: 'created', groupJid }
          : { kind: 'stopped', code: 'outcome_unknown' }
      }
      if (response.status === 429 || response.status === 503) {
        return { kind: 'retry', code: code ?? 'whatsapp_unavailable' }
      }
      if (response.status === 403 && code === 'mutations_disabled') {
        return { kind: 'gate_closed', code: 'mutations_disabled' }
      }
      if (response.status === 403) return { kind: 'stopped', code: 'operation_not_allowed' }
      if (response.status === 401) return { kind: 'stopped', code: 'relay_unauthorized' }
      if (response.status === 428) return { kind: 'stopped', code: 'session_required' }
      if (response.status === 409) {
        if (code === 'session_changed' || code === 'outcome_unknown' ||
          code === 'idempotency_conflict') {
          return { kind: 'stopped', code }
        }
        return { kind: 'stopped', code: 'relay_conflict' }
      }
      if (response.status === 400) return { kind: 'stopped', code: code ?? 'invalid_input' }
      if (response.status === 502 || response.status === 504) {
        return { kind: 'stopped', code: 'outcome_unknown' }
      }
      return { kind: 'stopped', code: 'relay_' + response.status }
    },
  }
}

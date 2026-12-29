import { publicQuery } from './pi-public.ts'
import type { PiHistoryContext } from './pi-history.ts'

/**
 * `execute`: one strictly typed, bounded JSON DAG of registered read-only operations.
 *
 * The model supplies data only; nothing is evaluated as code. Operation arguments are closed
 * string maps, references may point only to authorized earlier/other results in the same plan,
 * operations run in topological order with independent operations in parallel up to a small
 * quota, and every failure is a structured error rather than a thrown exception.
 */
export const MAX_EXECUTE_OPS = 6
export const MAX_EXECUTE_PLAN_BYTES = 4096
export const MAX_EXECUTE_OUTPUT_BYTES = 8192
export const MAX_PARALLEL_OPS = 3
export const MAX_ARG_VALUE_CHARS = 1000
export const MAX_REF_CHARS = 64
export const MAX_REF_DEPTH = 4

export const OP_NAMES = [
  'history.recent', 'history.search', 'public.search', 'public.read',
] as const
export type OpName = (typeof OP_NAMES)[number]

export type OpKind = 'private' | 'public'

export const OP_KIND: Readonly<Record<OpName, OpKind>> = {
  'history.recent': 'private',
  'history.search': 'private',
  'public.search': 'public',
  'public.read': 'public',
}

const OP_ID = /^[a-z][a-z0-9_]{0,23}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const PATH_SEGMENT = /^[A-Za-z0-9_]{1,24}$/

function validDate(value: string): boolean {
  if (!DATE.test(value)) return false
  const parsed = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

export interface ExecuteOp {
  readonly id: string
  readonly tool: OpName
  readonly args: Readonly<Record<string, string>>
  readonly refs: Readonly<Record<string, string>>
}

export interface ExecutePlan {
  readonly ops: readonly ExecuteOp[]
}

export interface OpError {
  readonly code: string
}

export type OpResult =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: OpError }

export type ExecuteOutcome =
  | { readonly ok: true; readonly results: readonly OpResult[] }
  | { readonly ok: false; readonly error: OpError }

export type HistoryCapabilityResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: string }

export interface ExecuteCapabilities {
  readonly historyEnabled: boolean
  readonly publicEnabled: boolean
  /** Claim the one allowed history retrieval for this job. */
  claimHistory(): Promise<PiHistoryContext | null>
  readHistory(scope: PiHistoryContext, date?: string, topic?: string): Promise<HistoryCapabilityResult>
  /** Reserve one durable public-call slot for this job/op before any external request. */
  reservePublic(opId: string, kind: 'search' | 'read'): Promise<boolean>
  searchPublic(query: string): Promise<HistoryCapabilityResult>
  readPublic(url: string): Promise<HistoryCapabilityResult>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function outOfChars(value: string, max: number): boolean {
  return value.length > max
}

class PlanError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

function parseArgs(tool: OpName, value: unknown): Record<string, string> {
  if (value === undefined) value = {}
  if (!isRecord(value)) throw new PlanError('invalid_args')
  const args: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!['date', 'topic', 'query', 'url'].includes(key)) throw new PlanError('invalid_args')
    if (typeof raw !== 'string' || !raw.trim() || outOfChars(raw, MAX_ARG_VALUE_CHARS)) {
      throw new PlanError('invalid_args')
    }
    args[key] = raw
  }
  if (tool === 'history.recent') {
    if (Object.keys(args).some(key => key !== 'date')) throw new PlanError('invalid_args')
    if (args.date !== undefined && !validDate(args.date)) throw new PlanError('invalid_args')
  }
  if (tool === 'history.search') {
    if (Object.keys(args).some(key => key !== 'topic' && key !== 'date')) {
      throw new PlanError('invalid_args')
    }
    if (!args.topic || !args.topic.trim() || args.topic.length > 100) throw new PlanError('invalid_args')
    if (args.date !== undefined && !validDate(args.date)) throw new PlanError('invalid_args')
  }
  if (tool === 'public.search') {
    if (Object.keys(args).some(key => key !== 'query')) throw new PlanError('invalid_args')
    if (!args.query || !publicQuery(args.query)) throw new PlanError('invalid_args')
  }
  if (tool === 'public.read' && args.url !== undefined) throw new PlanError('url_not_authorized')
  return args
}

function parseRefs(tool: OpName, value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new PlanError('invalid_ref')
  const refs: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    // Only a public page read may reference a result, and only its `url` argument.
    if (tool !== 'public.read' || key !== 'url') throw new PlanError('invalid_ref')
    if (typeof raw !== 'string' || raw.length > MAX_REF_CHARS) throw new PlanError('invalid_ref')
    if (!/^[a-z][a-z0-9_]{0,23}(?:\.[A-Za-z0-9_]{1,24}){1,4}$/.test(raw)) {
      throw new PlanError('invalid_ref')
    }
    refs[key] = raw
  }
  return refs
}

/** Strictly parse and validate a model-supplied plan. Never evaluates code or extra fields. */
export function parseExecutePlan(value: unknown): { ok: true; plan: ExecutePlan } | { ok: false; error: OpError } {
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value)
    if (!raw || new TextEncoder().encode(raw).length > MAX_EXECUTE_PLAN_BYTES) {
      return { ok: false, error: { code: 'plan_too_large' } }
    }
    if (!isRecord(value)) return { ok: false, error: { code: 'invalid_plan' } }
    const keys = Object.keys(value)
    if (keys.length !== 1 || keys[0] !== 'ops' || !Array.isArray(value.ops)) {
      return { ok: false, error: { code: 'invalid_plan' } }
    }
    const rawOps = value.ops
    if (!rawOps.length || rawOps.length > MAX_EXECUTE_OPS) {
      return { ok: false, error: { code: 'invalid_plan' } }
    }
    const ids = new Set<string>()
    const ops: ExecuteOp[] = []
    for (const rawOp of rawOps) {
      if (!isRecord(rawOp)) throw new PlanError('invalid_plan')
      if (Object.keys(rawOp).some(key => !['id', 'tool', 'args', 'refs'].includes(key))) {
        throw new PlanError('invalid_plan')
      }
      const { id, tool } = rawOp
      if (typeof id !== 'string' || !OP_ID.test(id) || ids.has(id)) {
        throw new PlanError('invalid_plan')
      }
      if (typeof tool !== 'string' || !(OP_NAMES as readonly string[]).includes(tool)) {
        throw new PlanError('unknown_tool')
      }
      const name = tool as OpName
      const args = parseArgs(name, rawOp.args)
      const refs = parseRefs(name, rawOp.refs)
      if (Object.keys(refs).some(key => Object.hasOwn(args, key))) throw new PlanError('invalid_ref')
      if (name === 'public.read' && refs.url === undefined) throw new PlanError('url_not_authorized')
      if (name === 'public.read' && Object.keys(args).length > 0) throw new PlanError('invalid_args')
      ids.add(id)
      ops.push({ id, tool: name, args, refs })
    }
    // Every reference must target an existing, authorized public search in this plan.
    for (const op of ops) {
      for (const ref of Object.values(op.refs)) {
        const targetId = ref.split('.')[0]!
        const target = ops.find(candidate => candidate.id === targetId)
        if (targetId === op.id || !target) throw new PlanError('ref_unknown')
        if (OP_KIND[op.tool] === 'public' && OP_KIND[target.tool] !== 'public') {
          throw new PlanError('ref_not_authorized')
        }
        if (op.tool === 'public.read' && target.tool !== 'public.search') {
          throw new PlanError('ref_not_authorized')
        }
      }
    }
    return { ok: true, plan: { ops } }
  } catch (error) {
    return { ok: false, error: { code: error instanceof PlanError ? error.code : 'invalid_plan' } }
  }
}

function resolvePath(value: unknown, segments: readonly string[]): unknown {
  let cursor = value
  for (const segment of segments) {
    if (Array.isArray(cursor)) {
      if (!/^\d{1,2}$/.test(segment)) return undefined
      cursor = cursor[Number(segment)]
    } else if (isRecord(cursor)) {
      if (!Object.hasOwn(cursor, segment)) return undefined
      cursor = cursor[segment]
    } else {
      return undefined
    }
  }
  return cursor
}

function searchUrls(result: unknown): string[] {
  if (!isRecord(result) || !Array.isArray(result.results)) return []
  const urls: string[] = []
  for (const entry of result.results) {
    if (isRecord(entry) && typeof entry.url === 'string') urls.push(entry.url)
  }
  return urls
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

/** Parse and run a model-supplied execute plan. */
export async function runExecute(
  raw: unknown, caps: ExecuteCapabilities,
): Promise<ExecuteOutcome> {
  const parsed = parseExecutePlan(raw)
  if (!parsed.ok) return parsed
  const { plan } = parsed
  const byId = new Map(plan.ops.map(op => [op.id, op]))
  const indegree = new Map<string, number>()
  const dependents = new Map<string, Set<string>>()
  for (const op of plan.ops) {
    const targets = new Set(Object.values(op.refs).map(ref => ref.split('.')[0]!))
    indegree.set(op.id, targets.size)
    for (const target of targets) {
      if (!dependents.has(target)) dependents.set(target, new Set())
      dependents.get(target)!.add(op.id)
    }
  }

  const results = new Map<string, OpResult>()
  const ready = plan.ops.filter(op => indegree.get(op.id) === 0).map(op => op.id)

  async function resolveRef(op: ExecuteOp, key: string, ref: string): Promise<
    { ok: true; value: string } | { ok: false; code: string }
  > {
    const [targetId, ...segments] = ref.split('.')
    const targetResult = results.get(targetId!)
    if (!targetResult) return { ok: false, code: 'ref_unresolved' }
    if (!targetResult.ok) return { ok: false, code: 'ref_unresolved' }
    const value = resolvePath(targetResult.result, segments)
    if (typeof value !== 'string') return { ok: false, code: 'ref_unresolved' }
    if (key === 'url') {
      const targetOp = byId.get(targetId!)!
      if (OP_KIND[targetOp.tool] !== 'public' || !searchUrls(targetResult.result).includes(value)) {
        return { ok: false, code: 'url_not_authorized' }
      }
      if (!segments.includes('url')) return { ok: false, code: 'url_not_authorized' }
    }
    return { ok: true, value }
  }

  async function executeOp(op: ExecuteOp): Promise<OpResult> {
    const args: Record<string, string> = { ...op.args }
    for (const [key, ref] of Object.entries(op.refs)) {
      const resolved = await resolveRef(op, key, ref)
      if (!resolved.ok) return { id: op.id, ok: false, error: { code: resolved.code } }
      args[key] = resolved.value
    }
    const fail = (code: string): OpResult => ({ id: op.id, ok: false, error: { code } })
    try {
      if (op.tool === 'history.recent' || op.tool === 'history.search') {
        if (!caps.historyEnabled) return fail('unavailable')
        const topic = op.tool === 'history.search' ? args.topic : undefined
        if (op.tool === 'history.search' && !topic?.trim()) return fail('invalid_args')
        const date = args.date !== undefined && validDate(args.date) ? args.date : undefined
        if (args.date !== undefined && !date) return fail('invalid_args')
        const scope = await caps.claimHistory()
        if (!scope) return fail('quota')
        const outcome = await caps.readHistory(scope, date, topic)
        return outcome.ok ? { id: op.id, ok: true, result: outcome.result } : fail(outcome.code)
      }
      if (!caps.publicEnabled) return fail('unavailable')
      if (op.tool === 'public.search') {
        const query = args.query
        if (!query || !publicQuery(query)) return fail('invalid_args')
        if (!await caps.reservePublic(op.id, 'search')) return fail('quota')
        const outcome = await caps.searchPublic(query)
        return outcome.ok ? { id: op.id, ok: true, result: outcome.result } : fail(outcome.code)
      }
      if (op.tool === 'public.read') {
        const url = args.url
        if (!url) return fail('url_not_authorized')
        if (!await caps.reservePublic(op.id, 'read')) return fail('quota')
        const outcome = await caps.readPublic(url)
        return outcome.ok ? { id: op.id, ok: true, result: outcome.result } : fail(outcome.code)
      }
      return fail('unknown_tool')
    } catch {
      return fail('failed')
    }
  }

  let processed = 0
  while (ready.length) {
    const batch = ready.splice(0, MAX_PARALLEL_OPS)
    processed += batch.length
    const outcomes = await Promise.all(batch.map(id => executeOp(byId.get(id)!)))
    outcomes.forEach((outcome, index) => {
      const id = batch[index]!
      results.set(id, outcome)
      for (const dependent of dependents.get(id) ?? []) {
        const remaining = (indegree.get(dependent) ?? 0) - 1
        indegree.set(dependent, remaining)
        if (remaining === 0) ready.push(dependent)
      }
    })
  }
  if (processed !== plan.ops.length) {
    return { ok: false, error: { code: 'cycle' } }
  }
  const ordered = plan.ops.map(op => results.get(op.id)!)
  const encoded = json({ ok: true, results: ordered })
  if (new TextEncoder().encode(encoded).length > MAX_EXECUTE_OUTPUT_BYTES) {
    return { ok: false, error: { code: 'too_large' } }
  }
  return { ok: true, results: ordered }
}

/** Bounded JSON text for the model tool result. */
export function executeOutcomeText(outcome: ExecuteOutcome): string {
  const encoded = json(outcome)
  if (new TextEncoder().encode(encoded).length <= MAX_EXECUTE_OUTPUT_BYTES) return encoded
  return json({ ok: false, error: { code: 'too_large' } })
}

/** JSON schema presented to the model for `execute`. All real validation happens in code. */
export const EXECUTE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['ops'],
  properties: {
    ops: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EXECUTE_OPS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'tool'],
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,23}$' },
          tool: { type: 'string', enum: [...OP_NAMES] },
          args: {
            type: 'object', additionalProperties: false,
            properties: {
              date: { type: 'string', pattern: DATE.source },
              topic: { type: 'string', minLength: 1, maxLength: 100 },
              query: { type: 'string', minLength: 2, maxLength: 100 },
            },
          },
          refs: {
            type: 'object', additionalProperties: false,
            properties: { url: { type: 'string', maxLength: MAX_REF_CHARS } },
          },
        },
      },
    },
  },
} as const

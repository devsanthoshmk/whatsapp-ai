import { loadSkillCatalog, manifest } from 'agents/skills'
import type { SkillCatalog } from 'agents/skills'
import { SKILLS } from './skills.generated.ts'
import type { PiSource } from './pi-contract.ts'
import type { AiBinding } from './types.ts'

/**
 * Trusted repo skills, packaged from `skills/<name>/SKILL.md` by the build script.
 *
 * The main model only sees `load_skill` and `execute`. Skill metadata (name + description) is
 * the native catalog. When an operator configures a verified selector, one bounded selector
 * call scores each skill and the top-scoring skills are preloaded under fixed char budgets.
 * Any selector failure or invalid score falls back to the native catalog; it never fails a job.
 */
export const SKILL_CATALOG_MAX_CHARS = 2000
export const SKILL_LABEL_MAX_CHARS = 160
export const MAX_REPO_SKILLS = 24
export const MAX_PRELOADED_SKILLS = 2
export const MAX_SKILL_BODY_CHARS = 1200
export const MAX_PRELOADED_CHARS = 2400
export const SKILL_SCORE_MIN = 60
export const SKILL_SELECTOR_RESPONSE_MAX_CHARS = 4096

/** Verified selector model IDs. Empty until the parent verifies free-tier names and terms. */
export const ALLOWED_CLEF_SELECTOR_MODELS: ReadonlySet<string> = new Set([
  '@cf/cloudflare/clef-flash',
])
export const GEMINI_DECISION_MODEL = 'gemini-decision-2'
export const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions'

export interface SkillMeta {
  readonly name: string
  readonly description: string
}

export type SkillScores = Readonly<Record<string, number>>

export interface SkillSelector {
  readonly kind: 'clef' | 'gemini'
  select(request: string, skills: readonly SkillMeta[]): Promise<SkillScores>
}

export type SkillContextSource = PiSource

export interface SkillSelectorEnv {
  WORK_PI_SKILL_SELECTOR?: string
  WORK_PI_SKILL_SELECTOR_APPROVED?: string
  WORK_PI_GEMINI_API_KEY?: string
  WORK_PI_GEMINI_DECISIONS_URL?: string
  WORK_PI_GEMINI_DECISIONS_VERIFIED?: string
}

export interface SkillPlan {
  /** `selector` means scores were accepted and relevant skills were preloaded. */
  readonly mode: 'selector' | 'catalog'
  readonly preloaded: readonly string[]
  /** Bounded system-prompt text for skills. */
  readonly instructions: string
}

let cached: Promise<SkillCatalog | null> | null = null

export function loadRepoSkillCatalog(): Promise<SkillCatalog | null> {
  cached ??= loadSkillCatalog([manifest({ id: 'repo', skills: SKILLS })])
    .then(catalog => catalog.skills.length ? catalog : null)
    .catch(() => null)
  return cached
}

export function skillMetas(catalog: SkillCatalog): SkillMeta[] {
  return catalog.skills.slice(0, MAX_REPO_SKILLS).map(entry => ({
    name: entry.skill.name,
    description: entry.skill.description.slice(0, SKILL_LABEL_MAX_CHARS),
  }))
}

/** Native skill catalog rendering: names and descriptions only, bounded. */
export function catalogInstructions(catalog: SkillCatalog): string {
  const lines: string[] = []
  let total = 0
  for (const meta of skillMetas(catalog)) {
    const line = `- ${meta.name}: ${meta.description}`
    if (total + line.length + 1 > SKILL_CATALOG_MAX_CHARS) break
    lines.push(line)
    total += line.length + 1
  }
  if (!lines.length) return ''
  return 'Available skills (call load_skill with a skill name to read its full instructions):\n' +
    lines.join('\n')
}

export function validateSkillScores(
  value: unknown, skills: readonly SkillMeta[],
): SkillScores | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const names = new Set(skills.map(skill => skill.name))
  const keys = Object.keys(record)
  if (keys.length === 0 || keys.length > MAX_REPO_SKILLS) return null
  const scores: Record<string, number> = {}
  for (const key of keys) {
    const score = record[key]
    if (!names.has(key) || typeof score !== 'number' || !Number.isFinite(score) ||
      score < 0 || score > 100) return null
    scores[key] = score
  }
  return scores
}

function preloadText(catalog: SkillCatalog, names: readonly string[]): string {
  const chosen: string[] = []
  let total = 0
  for (const name of names) {
    const body = catalog.find(name)?.skill.body.trim()
    if (!body) continue
    const bounded = Array.from(body).slice(0, MAX_SKILL_BODY_CHARS).join('')
    const block = `Skill ${name}:\n${bounded}`
    if (total + block.length > MAX_PRELOADED_CHARS) break
    chosen.push(block)
    total += block.length
  }
  return chosen.join('\n\n')
}

/**
 * Accept per-skill scores from one bounded selector call, validate them, rank them and preload
 * the relevant full skill instructions under the fixed budgets. Any failure produces the
 * native catalog plan instead.
 */
export async function planSkills(
  catalog: SkillCatalog,
  request: string,
  selector: SkillSelector | null,
): Promise<SkillPlan> {
  const fallback: SkillPlan = {
    mode: 'catalog',
    preloaded: [],
    instructions: catalogInstructions(catalog),
  }
  if (!selector) return fallback
  const metas = skillMetas(catalog)
  let scores: SkillScores | null = null
  try {
    scores = validateSkillScores(await selector.select(request, metas), metas)
  } catch {
    scores = null
  }
  if (!scores) return fallback
  const ranked = Object.entries(scores)
    .filter(([, score]) => score >= SKILL_SCORE_MIN)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_PRELOADED_SKILLS)
    .map(([name]) => name)
  if (!ranked.length) return fallback
  const instructions = preloadText(catalog, ranked)
  if (!instructions) return fallback
  return {
    mode: 'selector',
    preloaded: ranked,
    instructions: 'Relevant skill instructions are included below. Follow them.\n' + instructions,
  }
}

/** Read one full skill body, bounded. Used by the `load_skill` tool. */
export function loadSkillForModel(
  catalog: SkillCatalog, name: string,
): { ok: true; name: string; instructions: string } | { ok: false; code: string } {
  if (typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
    return { ok: false, code: 'invalid_args' }
  }
  const entry = catalog.find(name)
  if (!entry) return { ok: false, code: 'unknown_skill' }
  const body = Array.from(entry.skill.body).slice(0, MAX_SKILL_BODY_CHARS).join('')
  return { ok: true, name, instructions: body }
}

function parseScoresText(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  if (trimmed.length > SKILL_SELECTOR_RESPONSE_MAX_CHARS) throw new Error('selector_response_too_large')
  const parsed: unknown = JSON.parse(trimmed)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    if (record.scores !== undefined) return record.scores
    const output = record.output
    if (output && typeof output === 'object' && !Array.isArray(output)) {
      const scores = (output as Record<string, unknown>).scores
      if (scores !== undefined) return scores
    }
  }
  return parsed
}

function readModelText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.response === 'string') return record.response
  const choices = record.choices
  if (!Array.isArray(choices) || !choices.length) return undefined
  const choice = choices[0] as Record<string, unknown> | undefined
  const message = choice?.message as Record<string, unknown> | undefined
  if (typeof message?.content === 'string') return message.content
  return typeof choice?.text === 'string' ? choice.text : undefined
}

function selectorPrompt(request: string, skills: readonly SkillMeta[]): string {
  return JSON.stringify({
    task: 'Score each skill from 0 to 100 for relevance to the user request. ' +
      'Return only a JSON object mapping skill names to numbers.',
    request: request.slice(0, 2000),
    skills: skills.map(skill => ({ name: skill.name, description: skill.description })),
  })
}

/** Workers AI decision model for private-eligible traffic, only after data-handling approval. */
export function clefSelector(
  binding: AiBinding, model: string = '@cf/cloudflare/clef-flash',
): SkillSelector {
  return {
    kind: 'clef',
    async select(request, skills) {
      if (!ALLOWED_CLEF_SELECTOR_MODELS.has(model)) throw new Error('selector_model_not_verified')
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const result = await Promise.race([
          binding.run(model, {
            messages: [
              { role: 'system', content: 'You score trusted skill metadata. Return JSON only.' },
              { role: 'user', content: selectorPrompt(request, skills) },
            ],
            max_tokens: 200,
            temperature: 0,
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('selector_timeout')), 4000)
            if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
          }),
        ])
        const text = readModelText(result)
        if (typeof text !== 'string') throw new Error('selector_invalid_response')
        const scores = parseScoresText(text)
        if (!scores || typeof scores !== 'object' || Array.isArray(scores)) {
          throw new Error('selector_invalid_response')
        }
        return scores as SkillScores
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}

/**
 * Gemini Decisions API selector. Free Google usage permits only explicit public/synthetic
 * input, so this adapter is never offered private bridge traffic. The request/response
 * contract remains gated by `WORK_PI_GEMINI_DECISIONS_VERIFIED=true` until confirmed against
 * official documentation; any mismatch falls back to the native catalog.
 */
export function geminiSelector(apiKey: string, endpoint: string): SkillSelector {
  return {
    kind: 'gemini',
    async select(request, skills) {
      const url = new URL(endpoint)
      if (url.protocol !== 'https:' || url.hostname !== 'generativelanguage.googleapis.com' ||
        url.pathname !== '/v1beta/decisions') throw new Error('selector_endpoint_invalid')
      const response = await fetch(url.toString(), {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
          accept: 'application/json',
        },
        body: JSON.stringify({
          model: GEMINI_DECISION_MODEL,
          input: selectorPrompt(request, skills),
          response_mime_type: 'application/json',
        }),
      })
      if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel()
        throw new Error('selector_http_failed')
      }
      const raw = await response.text()
      if (raw.length > SKILL_SELECTOR_RESPONSE_MAX_CHARS) throw new Error('selector_response_too_large')
      const parsed: unknown = JSON.parse(raw)
      const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown> : {}
      const candidate = record.output ?? record.decision ?? record
      const scores = typeof candidate === 'string' ? parseScoresText(candidate) :
        candidate && typeof candidate === 'object' && !Array.isArray(candidate) &&
          (candidate as Record<string, unknown>).scores !== undefined
          ? (candidate as Record<string, unknown>).scores : candidate
      if (!scores || typeof scores !== 'object' || Array.isArray(scores)) {
        throw new Error('selector_invalid_response')
      }
      return scores as SkillScores
    },
  }
}

/**
 * Resolve the configured selector, or null for the native catalog fallback.
 * Both selector backends are off unless explicitly configured, verified and approved.
 */
export function createSkillSelector(
  env: SkillSelectorEnv,
  source: SkillContextSource,
  binding: AiBinding,
): SkillSelector | null {
  const requested = env.WORK_PI_SKILL_SELECTOR?.trim().toLowerCase()
  if (requested === 'clef') {
    if (env.WORK_PI_SKILL_SELECTOR_APPROVED !== 'true') return null
    return clefSelector(binding, '@cf/cloudflare/clef-flash')
  }
  if (requested === 'gemini') {
    if (source !== 'synthetic' || env.WORK_PI_GEMINI_DECISIONS_VERIFIED !== 'true') return null
    const key = env.WORK_PI_GEMINI_API_KEY?.trim()
    if (!key || key.length > 512) return null
    const endpoint = env.WORK_PI_GEMINI_DECISIONS_URL?.trim() || GEMINI_DECISIONS_URL
    try {
      const url = new URL(endpoint)
      if (url.protocol !== 'https:' || url.hostname !== 'generativelanguage.googleapis.com' ||
        url.pathname !== '/v1beta/decisions') return null
    } catch {
      return null
    }
    return geminiSelector(key, endpoint)
  }
  return null
}

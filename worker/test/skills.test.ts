import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { manifest, loadSkillCatalog } from 'agents/skills'
import { generateSkillsModule, parseSkillFile, readSkills } from '../scripts/build-skills.ts'
import {
  MAX_PRELOADED_CHARS, SKILL_CATALOG_MAX_CHARS, catalogInstructions, clefSelector,
  createSkillSelector, loadRepoSkillCatalog, loadSkillForModel, planSkills, skillMetas,
  validateSkillScores,
} from '../src/pi-skills.ts'
import type { SkillSelector } from '../src/pi-skills.ts'

const selector = (scores: Record<string, number>): SkillSelector => ({
  kind: 'clef',
  select: async () => scores,
})

test('generated skill module matches the trusted repo skills', async () => {
  const committed = readFileSync(new URL('../src/skills.generated.ts', import.meta.url), 'utf8')
  assert.equal(committed, generateSkillsModule())
  const skills = readSkills()
  assert.deepEqual(skills.map(skill => skill.name), ['chat-history', 'public-research', 'whatsapp-reply'])
  for (const skill of skills) {
    assert.ok(skill.description.length > 10 && skill.description.length <= 1024)
    assert.ok(skill.body.length > 20 && skill.body.length <= 4000)
  }
  assert.throws(() => parseSkillFile('Bad_Name', '---\nname: Bad_Name\ndescription: x\n---\nbody'))
  assert.throws(() => parseSkillFile('empty', '---\nname: empty\ndescription: x\n---\n'))
  assert.throws(() => parseSkillFile('other', '---\nname: wrong\ndescription: x\n---\nbody'))
  assert.throws(() => parseSkillFile('desc', '---\nname: desc\n---\nbody'))
  const parsed = parseSkillFile('quoted', '---\nname: quoted\ndescription: "a: b"\n---\nBody text\n')
  assert.equal(parsed.description, 'a: b')
})

test('native catalog renders bounded metadata and load_skill returns bounded full text', async () => {
  const catalog = await loadRepoSkillCatalog()
  assert.ok(catalog)
  const metas = skillMetas(catalog)
  assert.deepEqual(metas.map(meta => meta.name), ['chat-history', 'public-research', 'whatsapp-reply'])
  const instructions = catalogInstructions(catalog)
  assert.ok(instructions.length <= SKILL_CATALOG_MAX_CHARS + 120)
  assert.ok(instructions.includes('chat-history: Use captured excerpts'))
  assert.ok(instructions.includes('load_skill'))
  assert.ok(!instructions.includes('# Chat history'))
  const loaded = loadSkillForModel(catalog, 'chat-history')
  assert.equal(loaded.ok, true)
  assert.ok(loaded.ok && loaded.instructions.startsWith('# Chat history'))
  assert.ok(loaded.ok && loaded.instructions.length <= 1200)
  assert.deepEqual(loadSkillForModel(catalog, 'unknown-skill'), { ok: false, code: 'unknown_skill' })
  assert.deepEqual(loadSkillForModel(catalog, 'Bad'), { ok: false, code: 'invalid_args' })
})

test('skill scores are validated, ranked and preloaded under fixed budgets', async () => {
  const catalog = await loadRepoSkillCatalog()
  assert.ok(catalog)
  const selected = await planSkills(catalog, 'summarize this chat', selector({
    'chat-history': 92, 'public-research': 61, 'whatsapp-reply': 10,
  }))
  assert.equal(selected.mode, 'selector')
  assert.deepEqual(selected.preloaded, ['chat-history', 'public-research'])
  assert.ok(selected.instructions.includes('# Chat history'))
  assert.ok(selected.instructions.includes('# Public research'))
  assert.ok(!selected.instructions.includes('# WhatsApp reply'))
  assert.ok(selected.instructions.length <= MAX_PRELOADED_CHARS + 200)

  const none = await planSkills(catalog, 'hello', selector({ 'chat-history': 20 }))
  assert.equal(none.mode, 'catalog')
  assert.deepEqual(none.preloaded, [])
  assert.ok(none.instructions.includes('Available skills'))

  assert.equal(validateSkillScores({ 'chat-history': 50 }, skillMetas(catalog))?.['chat-history'], 50)
  for (const invalid of [
    undefined, null, [], {}, { 'chat-history': '90' }, { 'chat-history': Number.NaN },
    { 'chat-history': 101 }, { 'chat-history': -1 }, { unknown: 50 },
    { 'chat-history': 50, extra: 1 }, { 'chat-history': Infinity },
  ]) {
    assert.equal(validateSkillScores(invalid, skillMetas(catalog)), null, JSON.stringify(invalid))
  }
  const failing: SkillSelector = { kind: 'clef', select: async () => { throw new Error('down') } }
  assert.equal((await planSkills(catalog, 'hello', failing)).mode, 'catalog')
  const invalid: SkillSelector = { kind: 'clef', select: async () => ({ unknown: 99 }) }
  assert.equal((await planSkills(catalog, 'hello', invalid)).mode, 'catalog')

  // Bodies are truncated to the per-skill cap and the total preload budget.
  const long = { name: 'long-skill', description: 'Long fixture', body: 'A'.repeat(5000) }
  const custom = await loadSkillCatalog([manifest({ id: 'test', skills: [long] })])
  const plan = await planSkills(custom, 'x', selector({ 'long-skill': 100 }))
  assert.equal(plan.mode, 'selector')
  assert.ok(plan.instructions.length <= MAX_PRELOADED_CHARS + 200)
})

test('selector backends stay disabled until verified and approved', async () => {
  const binding = { run: async () => ({ choices: [{ message: { content: '{"scores":{"whatsapp-reply":80}}' } }] }) }
  assert.equal(createSkillSelector({}, 'bridge', binding), null)
  assert.equal(createSkillSelector({ WORK_PI_SKILL_SELECTOR: 'native' }, 'bridge', binding), null)
  assert.equal(createSkillSelector({ WORK_PI_SKILL_SELECTOR: 'unknown' }, 'bridge', binding), null)
  assert.equal(createSkillSelector({ WORK_PI_SKILL_SELECTOR: 'clef' }, 'bridge', binding), null)
  const clef = createSkillSelector({
    WORK_PI_SKILL_SELECTOR: 'clef', WORK_PI_SKILL_SELECTOR_APPROVED: 'true',
  }, 'bridge', binding)
  assert.equal(clef?.kind, 'clef')
  const scores = await clef!.select('x', [{ name: 'whatsapp-reply', description: 'd' }])
  assert.deepEqual(scores, { 'whatsapp-reply': 80 })
  const badBinding = { run: async () => ({ choices: [{ message: { content: 'not json' } }] }) }
  await assert.rejects(clefSelector(badBinding).select('x', []))
  const wrongModel = clefSelector(binding, '@cf/unknown/model')
  await assert.rejects(wrongModel.select('x', []))

  const geminiEnv = {
    WORK_PI_SKILL_SELECTOR: 'gemini',
    WORK_PI_GEMINI_DECISIONS_VERIFIED: 'true',
    WORK_PI_GEMINI_API_KEY: 'key',
  }
  // Free Google model use permits only synthetic/public provenance.
  assert.equal(createSkillSelector(geminiEnv, 'bridge', binding), null)
  assert.equal(createSkillSelector({ ...geminiEnv, WORK_PI_GEMINI_DECISIONS_VERIFIED: 'false' }, 'synthetic', binding), null)
  assert.equal(createSkillSelector({ ...geminiEnv, WORK_PI_GEMINI_API_KEY: '' }, 'synthetic', binding), null)
  assert.equal(createSkillSelector({
    ...geminiEnv, WORK_PI_GEMINI_DECISIONS_URL: 'https://evil.example/v1beta/decisions',
  }, 'synthetic', binding), null)
  const gemini = createSkillSelector(geminiEnv, 'synthetic', binding)
  assert.equal(gemini?.kind, 'gemini')

  const originalFetch = globalThis.fetch
  let seen: { url: string; init: RequestInit | undefined } | null = null
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), init }
    return Response.json({ scores: { 'whatsapp-reply': 77, 'chat-history': 12 } })
  }) as typeof fetch
  try {
    const result = await gemini!.select('hello', [{ name: 'whatsapp-reply', description: 'd' }])
    assert.deepEqual(result, { 'whatsapp-reply': 77, 'chat-history': 12 })
    assert.equal(seen!.url, 'https://generativelanguage.googleapis.com/v1beta/decisions')
    assert.equal(seen!.init?.method, 'POST')
    assert.equal((seen!.init?.headers as Record<string, string>)['x-goog-api-key'], 'key')
    const body = JSON.parse(String(seen!.init?.body))
    assert.equal(body.model, 'gemini-decision-2')
    // Invalid score shape from the provider still fails and therefore falls back to the catalog.
    globalThis.fetch = (async () => Response.json({ decision: 'not-scores' })) as typeof fetch
    await assert.rejects(gemini!.select('hello', [{ name: 'whatsapp-reply', description: 'd' }]))
    globalThis.fetch = (async () => new Response('nope', { status: 500 })) as typeof fetch
    await assert.rejects(gemini!.select('hello', [{ name: 'whatsapp-reply', description: 'd' }]))
  } finally {
    globalThis.fetch = originalFetch
  }
})

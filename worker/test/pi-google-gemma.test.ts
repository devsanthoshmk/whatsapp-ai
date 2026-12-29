import type { TranscriptContext } from '@earendil-works/pi-ai'
import assert from 'node:assert/strict'
import test from 'node:test'
import { reserveGoogleGemma, runGoogleGemma } from '../src/pi-google-gemma.ts'
import { preparePiModel, runPiModel } from '../src/pi-model.ts'
import { sqliteDb } from './support.ts'

const scope = ['synthetic-test-session', '122222222222@s.whatsapp.net']
const expires = () => Date.now() + 20_000

function prepared(request: string, reference?: object) {
  return preparePiModel({ messages: [{ role: 'user', content: request, timestamp: 1 }] },
    'Answer succinctly.', [], request, reference)
}

test('Google reservations enforce the rolling minute through Pacific midnight and reset the day', async () => {
  const { db, raw } = sqliteDb()
  try {
    const before = Date.parse('2026-12-20T07:59:59Z')
    const results = await Promise.all(Array.from({ length: 3 }, () => reserveGoogleGemma(db, before)))
    assert.equal(results.filter(Boolean).length, 2)
    assert.equal(await reserveGoogleGemma(db, before + 2000), false)
    assert.equal(await reserveGoogleGemma(db, before + 60_000), true)
    for (let minute = 2; minute <= 30; minute++) {
      assert.equal(await reserveGoogleGemma(db, before + minute * 60_000), true)
    }
    assert.equal(await reserveGoogleGemma(db, before + 31 * 60_000), false)
    assert.equal(await reserveGoogleGemma(db, before + 86_460_000), true)
  } finally {
    raw.close()
  }
})

test('Google sends prepared context with one slot and excludes private identifiers before I/O', async t => {
  const { db, raw } = sqliteDb()
  try {
    const provider = t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemma-4-31b-it:generateContent')
      assert.equal(request.redirect, 'manual')
      assert.equal(new Headers(request.headers).get('x-goog-api-key'), 'fixture-key')
      const body = JSON.parse(String(request.body))
      assert.equal(body.tools, undefined)
      assert.deepEqual(JSON.parse(body.contents[0].parts[0].text), {
        request: 'What color did I mention?', reference: { conversation: [{ user: 'Blue', timestampMs: 1797800000000 }] },
      })
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL')
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Blue.' }] } }] })
    })
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    assert.deepEqual(await runGoogleGemma(env, prepared('What color did I mention?', {
      conversation: [{ user: 'Blue', timestampMs: 1797800000000 }],
    }), expires(), scope), [{ type: 'text', text: 'Blue.' }])
    for (const value of [...scope, '+1 (555) 123-4567', 'fixture-key', 'api_key: secret', 'x'.repeat(4096)]) {
      await assert.rejects(runGoogleGemma(env, prepared('Hello', { history: [{ text: value }] }),
        expires(), scope), /pi_prompt_rejected/)
    }
    for (const unconfigured of [
      { ...env, WORK_PI_GOOGLE_GEMMA_ENABLED: 'false' }, { ...env, WORK_PI_GOOGLE_GEMMA_API_KEY: '' },
    ]) {
      await assert.rejects(runGoogleGemma(unconfigured, prepared('Hello'), expires(), scope), /pi_google_unconfigured/)
    }
    assert.equal(raw.prepare('SELECT calls FROM work_pi_google_usage').get()?.calls, 1)
    assert.equal(provider.mock.callCount(), 1)
  } finally {
    raw.close()
  }
})

test('an expired job closes before reserving Google quota or alerting as budget', async t => {
  const { db, raw } = sqliteDb()
  try {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('expired job must not call Google')
    })
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    await assert.rejects(
      runGoogleGemma(env, prepared('Name the largest planet.'), Date.now() - 1, scope),
      /pi_attempt_closed/,
    )
    assert.equal(fetchMock.mock.callCount(), 0)
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_pi_google_usage').get()?.total, 0)
  } finally {
    raw.close()
  }
})


test('Google skips a request whose deadline would cross Pacific midnight', async t => {
  const { db, raw } = sqliteDb()
  try {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-20T07:59:59Z'))
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('must not call Google near midnight')
    })
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    await assert.rejects(runGoogleGemma(env, prepared('Hello'), expires(), scope), /pi_google_unavailable/)
    assert.equal(fetchMock.mock.callCount(), 0)
    assert.equal(raw.prepare('SELECT count(*) AS total FROM work_pi_google_usage').get()?.total, 0)
  } finally {
    raw.close()
  }
})

test('Google accepts one declared tool call and rejects malformed tool output', async t => {
  const { db, raw } = sqliteDb()
  try {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-21T12:00:00Z'))
    const load = { functionCall: { name: 'load_skill', args: { name: 'chat-history' } } }
    const execute = { functionCall: { name: 'execute', args: { ops: [{ id: 'search', tool: 'public.search', args: { query: 'Jupiter facts' } }] } } }
    let parts: object[] = []
    let googleBody: { systemInstruction: { parts: { text: string }[] }; tools: { functionDeclarations: object[] }[] }
    const provider = t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
      const body = JSON.parse(String(request.body))
      googleBody = body
      assert.deepEqual(body.tools[0].functionDeclarations.map((tool: { name: string }) => tool.name),
        ['load_skill', 'execute'])
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts } }] })
    })
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    const tools = ['load_skill', 'execute'].map(name => ({ name, description: name, parameters: {} }))
    const input = preparePiModel({ messages: [
      { role: 'system', content: '', toolsAdded: tools, timestamp: 0 },
      { role: 'user', content: 'Find Jupiter facts.', timestamp: 1 },
    ] }, 'Answer succinctly.', ['load_skill', 'execute'], 'Find Jupiter facts.')
    for (const part of [load, execute]) {
      parts = [part]
      const [call] = await runGoogleGemma(env, input, expires(), scope)
      assert.equal(call?.type, 'toolCall')
      assert.match(call.id, /^google-/)
      assert.equal(call.name, part.functionCall.name)
      assert.deepEqual(call.arguments, part.functionCall.args)
    }
    for (const invalid of [
      [load, execute],
      [{ functionCall: { name: 'unknown', args: {} } }],
      [{ functionResponse: { name: 'load_skill', response: {} } }],
      [{ functionCall: { name: 'execute', args: { ops: [] } } }],
    ]) {
      raw.prepare('DELETE FROM work_pi_google_usage').run()
      parts = invalid
      await assert.rejects(runGoogleGemma(env, input, expires(), scope), /^Error: pi_tool_call_rejected$/)
    }
    let reserved = 0
    await assert.rejects(runPiModel({
      async run(_model, request) {
        const body = request as Pick<typeof input, 'tools' | 'messages'>
        assert.deepEqual(body.tools.map(({ function: fn }: typeof input.tools[number]) => ({
          name: fn.name, description: fn.description, parametersJsonSchema: fn.parameters,
        })), googleBody.tools[0]!.functionDeclarations)
        assert.equal((body.messages[0] as { content: string }).content, googleBody.systemInstruction.parts[0]!.text)
        return { choices: [{ message: { tool_calls: [{
          type: 'function', id: 'call', function: {
            name: 'execute', arguments: '{"ops":[{"id":"s","tool":"public.search"}]}',
          },
        }] } }] }
      },
    }, input, async () => { reserved++ }), { message: 'pi_tool_call_rejected', reason: 'invalid_args' })
    assert.equal(reserved, 1)
    assert.equal(provider.mock.callCount(), 6)
  } finally {
    raw.close()
  }
})

test('Google synthesizes public results with no callable tools in a fresh request', async t => {
  const { db, raw } = sqliteDb()
  try {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-21T12:00:00Z'))
    const request = 'Find Jupiter facts.'
    const result = 'Jupiter is the largest planet. https://example.com/jupiter'
    const provider = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      assert.equal(body.tools, undefined)
      assert.equal(body.contents.length, 1)
      assert.deepEqual(JSON.parse(body.contents[0].parts[0].text), { request, reference: { toolResults: [result] } })
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: result }] } }] })
    })
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    const messages: TranscriptContext['messages'] = [
      { role: 'user', content: request, timestamp: 1 },
      {
        role: 'assistant', api: 'workers-ai-binding', provider: 'cloudflare-workers-ai', model: 'fixture',
        content: [{ type: 'toolCall', id: 'search', name: 'execute', arguments: {
          ops: [{ id: 'search', tool: 'public.search', args: { query: 'Jupiter facts' } }],
        } }],
        stopReason: 'toolUse', timestamp: 2,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      {
        role: 'toolResult', toolCallId: 'search', toolName: 'execute',
        content: [{ type: 'text', text: result }], isError: false, timestamp: 3,
      },
    ]
    const input = preparePiModel({ messages }, '', ['execute', 'load_skill'], request)
    assert.deepEqual(await runGoogleGemma(env, input, expires(), scope), [{ type: 'text', text: result }])
    const assistant = messages[1]!
    assert.equal(assistant.role, 'assistant')
    const call = assistant.content[0]!
    assert.equal(call.type, 'toolCall')
    assert.ok(Array.isArray(call.arguments.ops))
    call.arguments.ops.push({ id: 'history', tool: 'history.recent' })
    const mixed = preparePiModel({ messages }, '', ['execute', 'load_skill'], request)
    assert.equal(mixed.tools.length, 0)
    await assert.rejects(runGoogleGemma(env, mixed, expires(), scope), {
      reason: 'native_tool_transcript',
    })
    assert.equal(provider.mock.callCount(), 1)
    assert.equal(raw.prepare('SELECT calls FROM work_pi_google_usage').get()?.calls, 1)
  } finally {
    raw.close()
  }
})

test('Google synthetic diagnostics emit fixed HTTP categories without the response message', async t => {
  const { db, raw } = sqliteDb()
  try {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-21T12:00:00Z'))
    t.mock.method(globalThis, 'fetch', async () => Response.json({
      error: { status: 'INVALID_ARGUMENT', message: 'Rejected parametersJsonSchema: private synthetic fixture' },
    }, { status: 400 }))
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    const observed: [number, string][] = []
    await assert.rejects(runGoogleGemma(env, prepared('Hello'), expires(), scope,
      (status, code) => observed.push([status, code])), /pi_google_unavailable/)
    assert.deepEqual(observed, [[400, 'function_schema']])
  } finally {
    raw.close()
  }
})

test('Google classifies HTTP 429 as budget exhaustion and still meters the request', async t => {
  const { db, raw } = sqliteDb()
  try {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-21T12:00:00Z'))
    const provider = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }))
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    await assert.rejects(runGoogleGemma(env, prepared('Name a ringed planet.'), expires(), scope),
      /^Error: pi_google_budget$/)
    assert.equal(provider.mock.callCount(), 1)
    assert.equal(raw.prepare('SELECT calls FROM work_pi_google_usage').get()?.calls, 1)
  } finally {
    raw.close()
  }
})

test('Google rejects raw tool-call control markup in a text answer', async t => {
  const { db, raw } = sqliteDb()
  try {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-21T12:00:00Z'))
    t.mock.method(globalThis, 'fetch', async () => Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [
        { text: '<|tool_call>call:whatsapp-reply{}<tool_call|>' },
      ] } }],
    }))
    const env = {
      DB: db, AI: { async run() { throw new Error('unexpected') } },
      WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-key',
    }
    await assert.rejects(runGoogleGemma(env, prepared('Hello'), expires(), scope),
      /^Error: pi_invalid_model_output$/)
    assert.equal(raw.prepare('SELECT calls FROM work_pi_google_usage').get()?.calls, 1)
  } finally {
    raw.close()
  }
})

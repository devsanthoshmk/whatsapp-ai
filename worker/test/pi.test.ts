import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { normalizeForWork } from '../queue-test/handoff.ts'
import type { PiJobStub, PiMutation } from '../src/pi-contract.ts'
import { captureHistory, historyRequest, purgeHistory, readHistory } from '../src/pi-history.ts'
import { publicQuery } from '../src/pi-public.ts'
import { CHAT, SESSION, envelope, item, sqliteDb } from './support.ts'

const TOKEN = 'a'.repeat(64)
const CHAT2 = '222222222222@s.whatsapp.net'
const MOCK_PROVIDER = `
const relayOrder = []

import { WorkerEntrypoint } from 'cloudflare:workers'

function usage() {
  return { usage: { prompt_tokens: 20, completion_tokens: 4 } }
}
function answer(text) {
  return { choices: [{ message: { content: text } }], ...usage() }
}
function call(name, args, id) {
  return { choices: [{ message: { tool_calls: [{ id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } }], ...usage() }
}
function parseTool(content) {
  try { return JSON.parse(content) } catch { throw new Error('tool result is not json') }
}

export class Ai extends WorkerEntrypoint {
  run(model, input) {
    if (model !== '@cf/google/gemma-4-26b-a4b-it' || input.max_completion_tokens !== 256 || input.store !== false) {
      throw new Error('invalid model request')
    }
    const system = input.messages[0].content
    const synthesis = system.includes('Give your final answer now using only available information.')
    if ((!synthesis && (!system.includes('Available skills') || !system.includes('chat-history') ||
        !system.includes('load_skill'))) || system.includes('Wikipedia')) {
      throw new Error('skill catalog or removed route leaked into prompt')
    }
    const user = input.messages.find(message => message.role === 'user')
    let request
    let reference
    if (user.content.startsWith('{')) {
      const parsed = JSON.parse(user.content)
      request = parsed.request
      reference = parsed.reference
    } else {
      request = user.content
    }
    const toolMessages = input.messages.filter(message => message.role === 'tool')
    const stage = input.messages.filter(message => message.role === 'assistant').length + 1
    const tools = (input.tools ?? []).map(tool => tool.function.name).sort()
    const publicSynthesis = reference?.toolResults
    if (publicSynthesis && (input.tools || input.messages.length !== 2)) throw new Error('invalid synthesis request')
    if (synthesis !== !input.tools || (!synthesis && !tools.includes('load_skill'))) throw new Error('wrong tools at stage ' + stage)
    if (stage >= 3 && input.tools) throw new Error('tools exposed on the final stage')

    if (/@(?:ai|assist)\\b/i.test(request)) throw new Error('unstripped trigger')
    if (request === 'Name the largest planet.') return answer('Jupiter via Workers AI.')
    if (request === 'Name the largest planet. ' + 'x'.repeat(1900)) return answer('Oversize fallback.')
    if (request === 'Name the smallest planet.') return answer('Mercury via Workers AI.')
    if (request === 'Repeat synthetic number 123456789.') return answer('Privacy fallback.')
    if (request === 'Name a ringed planet.') return answer('Saturn via Workers AI.')
    if (request.startsWith('Check malformed tool ') && synthesis) return answer('Malformed tool fallback.')
    if (request === 'Check provider privacy') {
      throw new Error('Too Many Requests: private fixture ' + request + ' fixture-google ' + 'x'.repeat(600))
    }
    if (request === 'Check raw model markup') {
      return answer('<|tool_call>call:whatsapp-reply{}<tool_call|>')
    }
    if (request === 'Remember the code is blue') return answer('Noted: blue.')
    if (request === 'What did I just say?') {
      const turns = reference?.conversation?.turns
      if (!turns?.length) return answer('No stored turns.')
      if (turns.at(-1).user !== 'Remember the code is blue' || turns.at(-1).assistant !== 'Noted: blue.') {
        throw new Error('conversation scope crossed')
      }
      return answer('You said the code is blue.')
    }
    if (request === 'Summarize this chat') {
      if (reference?.history?.messages?.[0]?.text !== '@AI Hello there') throw new Error('recent history unavailable')
      return answer('Partial history: one greeting')
    }
    if (request === 'Find the greeting') {
      if (!toolMessages.length) {
        return call('execute', { ops: [{ id: 'h', tool: 'history.search', args: { topic: 'Hello' } }] }, 'call-1')
      }
      const result = parseTool(toolMessages[0].content)
      if (!result.ok || result.results[0].id !== 'h' || result.results[0].result.messages[0].text !== '@AI Hello there' ||
          !result.results[0].result.coverage.includes('Partial history')) throw new Error('history scope crossed')
      return answer('Partial history: Hello there.')
    }
    if (request === 'Translate the messages from today' || request === 'Extract action items from today') {
      if (!toolMessages.length) {
        return call('execute', { ops: [{ id: 'h', tool: 'history.recent' }] }, 'call-1')
      }
      const result = parseTool(toolMessages[0].content)
      if (!result.ok || !result.results[0].ok || !result.results[0].result.messages.length) {
        throw new Error('history recent failed')
      }
      return answer(request.startsWith('Translate') ? 'Partial history: Hola.' : 'Partial history: no action items.')
    }
    if (request === 'Search the web for Jupiter facts') {
      if (!publicSynthesis) {
        return call('execute', {
          ops: [
            { id: 'search', tool: 'public.search', args: { query: 'Jupiter facts' } },
            { id: 'page', tool: 'public.read', refs: { url: 'search.results.0.url' } },
          ],
        }, 'call-1')
      }
      const result = parseTool(reference.toolResults[0])
      if (!result.ok || result.results.length !== 2 ||
          result.results[0].result.results[0].url !== 'https://en.wikipedia.org/wiki/Jupiter' ||
          result.results[0].result.results[0].content !== 'Fifth planet from the Sun.' ||
          result.results[1].result.text !== 'Jupiter is the fifth planet from the Sun.') {
        throw new Error('public research failed')
      }
      return answer('Jupiter is the fifth planet from the Sun: https://en.wikipedia.org/wiki/Jupiter')
    }
    if (request === 'Private lookup') {
      if (!synthesis) {
        return call('execute', { ops: [{ id: 's', tool: 'public.search', args: { query: '15550000001' } }] }, 'call-1')
      }
      if (toolMessages.length || publicSynthesis) throw new Error('invalid call reached transcript')
      return answer('I cannot include private data in a public search.')
    }
    if (request === 'Bad plan') {
      if (!synthesis) {
        return call('execute', { ops: [{ id: 's', tool: 'history.search', args: { topic: 'Hello', chatJid: 'other' } }] }, 'call-1')
      }
      if (toolMessages.length) throw new Error('invalid call reached transcript')
      return answer('I cannot read another chat.')
    }
    if (request === 'Wait for a slow tool') {
      if (!publicSynthesis) {
        return call('execute', { ops: [{ id: 'slow', tool: 'public.search', args: { query: 'Slow fixture' } }] }, 'call-1')
      }
      return answer('A late model reply')
    }
    if (request === 'Recover a second-stage rejection') {
      if (!toolMessages.length) return call('load_skill', { name: 'chat-history' }, 'call-1')
      if (!synthesis) return call('execute', { ops: [{ id: 'bad', tool: 'public.search' }] }, 'call-2')
      if (toolMessages.length !== 1 || !parseTool(toolMessages[0].content).ok) {
        throw new Error('synthesis did not preserve valid tool context')
      }
      return answer('Recovered after the second stage.')
    }
    if (request === 'Show me the chat history skill') {
      if (!toolMessages.length) return call('load_skill', { name: 'chat-history' }, 'call-1')
      const result = parseTool(toolMessages[0].content)
      if (!result.ok || result.name !== 'chat-history' || !result.instructions.startsWith('# Chat history')) {
        throw new Error('skill not loaded')
      }
      return answer('Loaded chat history skill.')
    }
    return answer('A preview response')
  }
}
export default {
  async fetch(request) {
    const url = new URL(request.url)
    if (url.href === 'https://generativelanguage.googleapis.com/v1beta/models/gemma-4-31b-it:generateContent') {
      const body = await request.json()
      if (new TextEncoder().encode(JSON.stringify(body)).length > 4096) {
        throw new Error('Google body exceeded its limit')
      }
      const content = body.contents[0].parts[0].text
      const prompt = content.startsWith('{') ? JSON.parse(content).request : content
      if (request.headers.get('x-goog-api-key') !== 'fixture-google' ||
          !body.systemInstruction.parts[0].text.includes('load_skill') ||
          body.tools?.[0]?.functionDeclarations?.length !== 2) return new Response(null, { status: 400 })
      if (prompt === 'Hello Gemma' || prompt === 'What did I just say to Gemma?') {
        if (prompt.startsWith('What') &&
            JSON.parse(content).reference.conversation.turns.at(-1).user !== 'Hello Gemma') {
          throw new Error('missing same-chat context')
        }
        const text = prompt.startsWith('What') ? 'You said hello.' : 'Hi!'
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] })
      }
      if (prompt === 'Check raw model markup') {
        return Response.json({ error: {
          message: 'The model is overloaded. Please try again later.',
          details: [{ private: 'private fixture fixture-google' }],
        } }, { status: 503 })
      }
      if (prompt === 'Check provider privacy') {
        return Response.json({ error: { message: 'Service Unavailable: ' + prompt + ' fixture-google' } }, { status: 503 })
      }
      if (prompt === 'Name a ringed planet.') return new Response(null, { status: 429 })
      if (prompt === 'Name the smallest planet.') return Response.json({ candidates: [] })
      const call = { functionCall: { name: 'load_skill', args: { name: 'chat-history' } } }
      const malformed = {
        multiple: [call, call],
        unknown: [{ functionCall: { name: 'unknown', args: {} } }],
        response: [{ functionResponse: { name: 'load_skill', response: {} } }],
        args: [{ functionCall: { name: 'load_skill', args: { name: 1 } } }],
      }[prompt.replace('Check malformed tool ', '')]
      if (malformed) return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: malformed } }] })
      if (prompt === 'Show me the chat history skill') {
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [
          { functionCall: { name: 'load_skill', args: { name: 'chat-history' } }, thoughtSignature: 'opaque' },
        ] } }] })
      }
      if (prompt !== 'Name the largest planet.') return new Response(null, { status: 503 })
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Jupiter.' }] } }] })
    }
    if (url.pathname === '/test/relay-order') return Response.json(relayOrder)
    if (url.pathname === '/work/v1/operations/messages.text' || url.pathname === '/work/v1/operations/messages.react') {
      if (url.pathname.endsWith('messages.react')) relayOrder.push((await request.json()).text)
      else if (request.headers.get('idempotency-key')?.startsWith('wa-pi-')) relayOrder.push('reply')
      return Response.json({ result: null })
    }
    if (url.href === 'https://api.tavily.com/search') {
      if (request.method !== 'POST' || request.headers.get('authorization') !== 'Bearer tvly-test') {
        return new Response('unauthorized', { status: 401 })
      }
      const body = await request.json()
      if (body.query === 'Slow fixture') {
        await new Promise(resolve => setTimeout(resolve, 1800))
        return Response.json({ results: [] })
      }
      if (body.query !== 'Jupiter facts' || body.search_depth !== 'basic' ||
          body.max_results !== 3 || body.include_answer !== false) {
        return new Response('unexpected search request', { status: 400 })
      }
      return Response.json({ results: [{
        title: 'Jupiter', url: 'https://en.wikipedia.org/wiki/Jupiter',
        content: 'Fifth planet from the Sun.',
      }] })
    }
    if (url.href === 'https://en.wikipedia.org/wiki/Jupiter') {
      if (request.method !== 'GET' || request.headers.get('user-agent') !== 'ChatAssist/1.0 (public research)') {
        return new Response('unexpected request', { status: 400 })
      }
      return new Response('<html><head><script>evil()</script></head><body><p>Jupiter is the fifth planet from the Sun.</p></body></html>', {
        headers: { 'content-type': 'text/html' },
      })
    }
    return new Response('unexpected external request ' + url.href, { status: 500 })
  }
}
`

interface Receipt {
  id: string
  state: string
  source: string
  effects: PiMutation[]
  failureCode?: string
}

test('private Pi admission captures synthetic and scoped live effects and replays after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-assist-work-pi-'))
  const bundle = await build({
    entryPoints: ['src/entry.ts'], write: false,
    bundle: true, minify: true, format: 'esm', platform: 'browser', conditions: ['workerd'],
    external: ['node:*', 'cloudflare:*'],
  })

  function runtime(enabled = true, allChats = true, relayKey = 'b'.repeat(64)) {
    return new Miniflare(convertV4MiniflareOptions({
      host: '127.0.0.1',
      resourcePersistencePath: directory,
      workers: [{
        name: 'work', modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-12-09',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: { PI_JOBS: { className: 'PiWorkJob', useSQLite: true } },
        d1Databases: ['DB'],
        outboundService: 'mock',
        serviceBindings: { AI: { name: 'mock', entrypoint: 'Ai' }, RELAY: 'mock' },
        bindings: {
          WORK_LOADING_REACTIONS_ENABLED: 'true', WORK_PI_ENABLED: String(enabled), WORK_PI_ALL_CHATS_ENABLED: String(allChats),
          WORK_PI_PREVIEW_TOKEN: TOKEN, REPLY_ENABLED: 'true',
          WORK_PI_HISTORY_ENABLED: 'true', WORK_PI_HISTORY_JID_ALLOWLIST: CHAT + ',' + CHAT2,
          WORK_PI_CONVERSATION_ENABLED: 'true',
          WORK_PI_GOOGLE_GEMMA_ENABLED: 'true', WORK_PI_GOOGLE_GEMMA_API_KEY: 'fixture-google',
          WORK_OPERATOR_ALERTS_ENABLED: 'true', WORK_OPERATOR_ALERT_JID: CHAT,
          WORK_PI_PUBLIC_SEARCH_ENABLED: 'true', TAVILY_API_KEY: 'tvly-test',
          WORK_PI_SKILL_SELECTOR: 'native',
          WORK_TEST_JID_ALLOWLIST: CHAT, WORK_PI_JID_ALLOWLIST: '', RELAY_CALLER_KEY: relayKey,
        },
      }, {
        name: 'mock', modules: true, script: MOCK_PROVIDER,
      }],
    }))
  }

  function post(mf: Miniflare, path: string, body: unknown, token?: string) {
    return mf.dispatchFetch('http://localhost' + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }),
      },
      body: JSON.stringify(body),
    })
  }

  const mf = runtime()
  let previewId: string
  let preview2Id: string
  let previewStartsAt = 0
  let chat2StartsAt = 0
  const message = item({ text: '@AI Hello there' })
  let handoff = envelope([message])
  let syntheticId: string
  try {
    const db = await mf.getD1Database('DB')
    for (const migration of [
      '0005_work_jobs', '0006_work_retention_index', '0007_group_tool_usage',
      '0008_work_pi', '0009_work_pi_history', '0010_work_pi_context', '0011_work_pi_canary',
      '0012_work_pi_resources', '0013_work_pi_google_gemma', '0014_work_pi_admission_alerts',
      '0015_work_pi_reactions', '0016_work_pi_failures',
    ]) {
      const sql = await readFile(new URL('../migrations/' + migration + '.sql', import.meta.url), 'utf8')
      const statements = unstable_splitSqlQuery(sql)
      await db.batch(statements.map(statement => db.prepare(statement)))
    }
    const scope = { sessionId: SESSION, chatJid: CHAT, ttlSeconds: 600 }
    assert.equal((await post(mf, '/v1/pi/preview/sessions', scope)).status, 404)
    const opened = await post(mf, '/v1/pi/preview/sessions', scope, TOKEN)
    assert.equal(opened.status, 201, opened.status === 201 ? '' : await opened.text())
    const preview = await opened.json() as { previewId: string; startsAt: number }
    previewId = preview.previewId
    previewStartsAt = preview.startsAt
    handoff = { ...handoff, receivedAt: preview.startsAt }
    assert.equal((await post(mf, '/v1/pi/preview/events', {
      previewId, envelope: { ...handoff, sessionId: 'other' },
    }, TOKEN)).status, 400)

    assert.equal((await post(mf, '/v1/pi/preview/events', {
      previewId, envelope: { ...handoff, items: [item({ key: { remoteJid: CHAT2 } })] },
    }, TOKEN)).status, 400)
    for (const chatJid of ['status@broadcast', '123@broadcast', '123@newsletter', '123@lid']) {
      assert.equal((await post(mf, '/v1/pi/preview/sessions', { ...scope, chatJid }, TOKEN)).status, 400)
    }

    const fromMe = { ...message, key: { ...message.key, fromMe: true } }
    const echo = { ...fromMe, key: { ...fromMe.key, id: '3EB0CA55A157' + 'C'.repeat(28) } }
    const outsideWindow = await post(mf, '/v1/handoff', {
      ...handoff, items: [echo], receivedAt: preview.startsAt - 1,
    })
    assert.deepEqual((await outsideWindow.json() as { states: string[] }).states, [])
    // A live message inside a matching preview window is intercepted: the effect is captured, never sent.
    const live = await post(mf, '/v1/handoff', { ...handoff, items: [fromMe] })
    assert.equal(live.status, 200)
    const liveBody = await live.json() as Record<string, unknown>
    assert.deepEqual(liveBody.states, ['ready'])
    assert.equal(liveBody.jobs, undefined)
    const raw = new TextEncoder().encode(JSON.stringify({
      version: 1, id: handoff.envelopeId, event: handoff.event,
      receivedAt: handoff.receivedAt, sessionId: SESSION,
      data: { type: 'notify', messages: [{ key: message.key, message: { conversation: message.text } }] },
    }))
    const normalized = await normalizeForWork(raw, 1)
    assert.ok(normalized.ok)
    const synthetic = await post(mf, '/v1/pi/preview/events', {
      previewId, envelope: normalized.values[0],
    }, TOKEN)
    assert.equal(synthetic.status, 200)
    const { jobs } = await synthetic.json() as { jobs: Receipt[] }
    assert.equal(jobs[0]?.source, 'synthetic')
    assert.equal(jobs[0]?.effects[0]?.input.text, 'A preview response')
    syntheticId = jobs[0]!.id

    const results = await post(mf, '/v1/pi/preview/results', { previewId }, TOKEN)
    const stored = (await results.json() as { jobs: Receipt[] }).jobs
    assert.deepEqual(stored.map(row => row.source).sort(), ['bridge', 'synthetic'])
    assert.ok(stored.every(row => row.effects[0]?.operation === 'messages.text'))
    assert.equal((await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls')), 2)
    // Simulate a reset after the DO result commit but before the Work completion write.
    await db.prepare("UPDATE work_pi_jobs SET state = 'admitted', failure_detail = NULL WHERE id = ?").bind(syntheticId).run()
  } finally {
    await mf.dispose()
  }

  const restarted = runtime()
  try {
    const db = await restarted.getD1Database('DB')
    let aiCalls = 2

    const replay = await post(restarted, '/v1/pi/preview/events', {
      previewId, envelope: { ...handoff, envelopeId: crypto.randomUUID() },
    }, TOKEN)
    const body = await replay.json() as { jobs: Receipt[] }
    assert.equal(body.jobs[0]?.id, syntheticId)
    assert.equal(body.jobs[0]?.effects[0]?.input.text, 'A preview response')
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    let tick = 1000
    async function event(text: string, options: {
      preview?: string, chatJid?: string, replay?: boolean, state?: string, envelopeId?: string,
    } = {}) {
      const target = options.preview ?? previewId
      const receivedAt = (options.chatJid === CHAT2 ? chat2StartsAt : previewStartsAt) + tick
      tick += 10
      const request = {
        previewId: target,
        envelope: envelope([item({ text: '@AI ' + text, key: options.chatJid ? { remoteJid: options.chatJid } : {} })], {
          receivedAt, ...(options.envelopeId ? { envelopeId: options.envelopeId } : {}),
        }),
      }
      const response = await post(restarted, '/v1/pi/preview/events', request, TOKEN)
      const result = await response.json() as { jobs: Receipt[]; accepted: boolean }
      assert.equal(response.status, 200)
      assert.equal(result.jobs[0]?.state, options.state ?? 'ready')
      if (options.replay) {
        await db.prepare("UPDATE work_pi_jobs SET state = 'admitted', failure_detail = NULL WHERE id = ?")
          .bind(result.jobs[0]!.id).run()
        const again = await post(restarted, '/v1/pi/preview/events', request, TOKEN)
        assert.deepEqual((await again.json() as typeof result).jobs[0]?.effects, result.jobs[0]?.effects)
      }
      return result.jobs[0]
    }
    const reply = (job: Receipt | undefined) => job?.effects?.[0]?.input.text

    // Preloaded same-chat history (one model stage; no tool call).
    assert.equal(reply(await event('Summarize this chat')), 'Partial history: one greeting')
    aiCalls += 1
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    // Same-chat multi-turn state: a later message sees the previous turn.
    assert.equal(reply(await event('Remember the code is blue')), 'Noted: blue.')
    const followup = await event('What did I just say?')
    assert.equal(reply(followup), 'You said the code is blue.')
    aiCalls += 2
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    // A separate preview scope on another chat does not see the first chat's state.
    const second = await post(restarted, '/v1/pi/preview/sessions', {
      sessionId: SESSION, chatJid: CHAT2, ttlSeconds: 600,
    }, TOKEN)
    assert.equal(second.status, 201)
    const secondPreview = await second.json() as { previewId: string; startsAt: number }
    preview2Id = secondPreview.previewId
    chat2StartsAt = secondPreview.startsAt
    assert.equal(reply(await event('What did I just say?', { preview: preview2Id, chatJid: CHAT2 })), 'No stored turns.')
    aiCalls += 1
    const scopes = await db.prepare('SELECT count(DISTINCT scope_hash) AS total FROM work_pi_conversations')
      .first<{ total: number }>()
    assert.ok((scopes?.total ?? 0) >= 2)

    // Execute DAG + history: search tool call, then reply. Replay keeps the stored result.
    const historyJob = await event('Find the greeting', { replay: true })
    assert.equal(reply(historyJob), 'Partial history: Hello there.')
    aiCalls += 2
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    assert.equal(reply(await event('Translate the messages from today')), 'Partial history: Hola.')
    assert.equal(reply(await event('Extract action items from today')), 'Partial history: no action items.')
    aiCalls += 4
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    // Tavily Free search then a bounded read of the URL returned by that same search.
    const research = await event('Search the web for Jupiter facts', { replay: true })
    assert.equal(reply(research), 'Jupiter is the fifth planet from the Sun: https://en.wikipedia.org/wiki/Jupiter')
    aiCalls += 2
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    const usage = await db.prepare('SELECT searches, reads, selectors FROM work_pi_public_usage')
      .first<{ searches: number; reads: number; selectors: number }>()
    assert.deepEqual({ ...usage }, { searches: 1, reads: 1, selectors: 0 })

    async function resetAiUsage() {
      await db.prepare('UPDATE work_daily_usage SET ai_calls = 0, ai_neurons_est = 0').run()
      aiCalls = 0
    }

    // Public isolation and strict plan validation reject before any external request or spend.
    assert.equal(reply(await event('Private lookup')), 'I cannot include private data in a public search.')
    assert.equal(reply(await event('Bad plan')), 'I cannot read another chat.')
    aiCalls += 4
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    const still = await db.prepare('SELECT searches, reads FROM work_pi_public_usage').first()
    assert.equal(JSON.stringify(still ? { ...still } : null), JSON.stringify({ searches: 1, reads: 1 }))

    // load_skill returns bounded trusted repo instructions.
    assert.equal(reply(await event('Show me the chat history skill')), 'Loaded chat history skill.')
    aiCalls += 2
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    // Leave one reservation. The first model reaches the tool, then the atomic shared
    // budget rejects the follow-up. A redelivery cannot spend a second reservation.
    await resetAiUsage()
    await db.prepare('UPDATE work_daily_usage SET ai_neurons_est = 8930').run()
    const exhausted = await event('Find the greeting', { state: 'failed', replay: true })
    assert.equal(reply(exhausted), undefined)
    const exhaustedUsage = await db.prepare('SELECT ai_calls, ai_neurons_est FROM work_daily_usage')
      .first<{ ai_calls: number; ai_neurons_est: number }>()
    assert.equal(exhaustedUsage?.ai_calls, 1)
    assert.ok(exhaustedUsage.ai_neurons_est > 8930 && exhaustedUsage.ai_neurons_est <= 9000)
    await db.prepare('UPDATE work_daily_usage SET ai_calls = 0, ai_neurons_est = 0').run()
    aiCalls = 0

    // Five-item D1 envelope: concurrent duplicate handoffs create each effect once.
    const five = Array.from({ length: 5 }, () => item({ text: '@AI Hello there' }))
    const sharedId = crypto.randomUUID()
    const fiveReceivedAt = previewStartsAt + tick + 100
    const more = await Promise.all(Array.from({ length: 2 }, () =>
      post(restarted, '/v1/pi/preview/events', {
        previewId,
        envelope: envelope(five, { receivedAt: fiveReceivedAt, envelopeId: sharedId }),
      }, TOKEN)))
    const summaries = await Promise.all(more.map(async response =>
      await response.json() as { accepted: boolean; created: number; skipped: number; duplicates: number }))
    assert.ok(summaries.every(summary => summary.accepted))
    assert.equal(summaries.reduce((total, summary) => total + summary.created, 0), 5)
    assert.equal(summaries.reduce((total, summary) => total + summary.duplicates, 0), 5)
    assert.equal(summaries.reduce((total, summary) => total + summary.skipped, 0), 0)
    aiCalls = 5
    const admittedUsage = await db.prepare('SELECT ai_calls, ai_neurons_est FROM work_daily_usage')
      .first<{ ai_calls: number; ai_neurons_est: number }>()
    assert.equal(admittedUsage?.ai_calls, aiCalls)
    assert.ok(admittedUsage.ai_neurons_est > 0 && admittedUsage.ai_neurons_est < aiCalls * 125)
    const historyCount = await db.prepare('SELECT count(*) AS total FROM work_pi_history').first<{ total: number }>()
    // Every unique admitted job so far captured one row; replay/duplicate envelopes add none.
    assert.equal(historyCount?.total, 19)
    const sameDay = await db.prepare('SELECT count(*) AS total FROM work_pi_jobs WHERE day_utc = ?')
      .bind(new Date().toISOString().slice(0, 10)).first<number>('total')
    assert.equal(sameDay, 19)

    await db.prepare('UPDATE work_daily_usage SET pi_do_rows_est = 89600').run()
    const blockedRun = await post(restarted, '/v1/pi/preview/events', {
      previewId,
      envelope: envelope([item({ text: '@assist DO budget stop' })], { receivedAt: fiveReceivedAt }),
    }, TOKEN)
    assert.equal(blockedRun.status, 200)
    assert.deepEqual(await blockedRun.json(), {
      accepted: false, retryable: true, code: 'pi_resource_budget', created: 0,
      duplicates: 0, skipped: 1, states: [], jobs: [],
    })
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM work_pi_history').first('total'), 19)

    await db.prepare('UPDATE work_daily_usage SET pi_do_rows_est = 0').run()
    await db.prepare('DELETE FROM work_pi_google_usage').run()
    assert.equal(reply(await event('Name the largest planet.', { replay: true })), 'Jupiter.')
    const bridgePublic = await post(restarted, '/v1/handoff', envelope([
      item({ text: '@assist Name the largest planet.', key: { fromMe: true } }),
    ], { receivedAt: previewStartsAt + tick }))
    assert.deepEqual((await bridgePublic.json() as { states: string[] }).states, ['ready'])
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 2)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    assert.equal(reply(await event('Name the largest planet.', { replay: true })), 'Jupiter via Workers AI.')
    aiCalls += 1
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 2)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    await db.prepare('DELETE FROM work_pi_google_usage').run()
    await db.prepare('DELETE FROM work_operator_alerts').run()
    assert.equal(reply(await event('Name the largest planet. ' + 'x'.repeat(1900))), 'Oversize fallback.')
    aiCalls++
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), null)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    assert.equal(reply(await event('Repeat synthetic number 123456789.')), 'Privacy fallback.')
    aiCalls++
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), null)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM work_operator_alerts').first('total'), 0)

    await db.prepare('DELETE FROM work_pi_conversations').run()
    assert.equal(reply(await event('Name a ringed planet.')), 'Saturn via Workers AI.')
    aiCalls++
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 1)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    assert.equal(await db.prepare('SELECT count(*) AS total FROM work_operator_alerts').first('total'), 0)

    for (const kind of ['multiple', 'unknown', 'response', 'args']) {
      await db.prepare('DELETE FROM work_pi_google_usage').run()
      await db.prepare('DELETE FROM work_pi_conversations').run()
      assert.equal(reply(await event('Check malformed tool ' + kind)), 'Malformed tool fallback.')
      aiCalls++
      assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 1)
      assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    }
    await db.prepare('DELETE FROM work_pi_google_usage').run()
    await db.prepare('DELETE FROM work_pi_conversations').run()
    const rawMarkup = await event('Check raw model markup', { state: 'failed', replay: true })
    assert.equal(rawMarkup?.failureCode, 'pi_invalid_model_output')
    assert.equal(reply(rawMarkup), undefined)
    const readFailure = (id: string | undefined) => db.prepare(
      'SELECT failure_detail FROM work_pi_jobs WHERE id = ?',
    ).bind(id!).first<string>('failure_detail')
    const rawDetail = await readFailure(rawMarkup?.id)
    assert.ok(rawDetail)
    assert.deepEqual(JSON.parse(rawDetail), {
      stage: 'model', turn: 1, provider: 'workers-ai', code: 'pi_invalid_model_output',
      message: 'The model response was empty, malformed, or contained control markup.',
      primary: {
        provider: 'google-gemma', code: 'pi_google_unavailable',
        message: 'HTTP 503 — The model is overloaded. Please try again later.',
      },
    })
    assert.equal(Object.hasOwn(rawMarkup!, 'failure'), false)
    aiCalls++
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 1)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    await db.prepare('DELETE FROM work_pi_google_usage').run()
    await db.prepare('DELETE FROM work_pi_conversations').run()
    assert.equal(reply(await event('Name the smallest planet.')), 'Mercury via Workers AI.')
    aiCalls++
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 1)
    assert.equal(reply(await event('Show me the chat history skill', { replay: true })), 'Loaded chat history skill.')
    aiCalls++
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 2)

    await db.prepare('DELETE FROM work_pi_google_usage').run()
    await db.prepare('DELETE FROM work_pi_conversations').run()
    const privateFailure = await event('Check provider privacy', { state: 'failed', replay: true })
    const privateDetail = await readFailure(privateFailure?.id)
    assert.ok(privateDetail)
    assert.deepEqual(JSON.parse(privateDetail), {
      stage: 'model', turn: 1, provider: 'workers-ai', code: 'ai_failed',
      message: 'The provider request failed.',
      primary: {
        provider: 'google-gemma', code: 'pi_google_unavailable', message: 'HTTP 503',
      },
    })
    assert.equal(await db.prepare(
      "SELECT count(*) AS total FROM work_pi_jobs WHERE state != 'failed' AND failure_detail IS NOT NULL",
    ).first('total'), 0)
    aiCalls++

    const alertEcho = await post(restarted, '/v1/handoff', envelope(
      [item({ key: { fromMe: true }, text: '*Chat Assist operator alert*\n⚠️ *WARNING* @AI echo' })],
      { receivedAt: previewStartsAt + tick },
    ))
    assert.equal(alertEcho.status, 200)
    assert.deepEqual(await alertEcho.json(), { accepted: true, created: 0, duplicates: 0, skipped: 1, states: [] })
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    await db.prepare('DELETE FROM work_pi_google_usage').run()
    await db.prepare('DELETE FROM work_pi_conversations').run()
    assert.equal(reply(await event('Hello Gemma')), 'Hi!')
    assert.equal(reply(await event('What did I just say to Gemma?')), 'You said hello.')
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 2)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    // A rejected second-stage call consumes the third stage for tool-free synthesis.
    assert.equal(reply(await event('Recover a second-stage rejection', { replay: true })),
      'Recovered after the second stage.')
    aiCalls += 3
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    assert.equal(await db.prepare('SELECT searches FROM work_pi_public_usage').first('searches'), 1)

    await db.prepare('DELETE FROM work_pi_google_usage').run()
    await db.prepare('DELETE FROM work_pi_conversations').run()
    const neurons = await db.prepare('SELECT ai_neurons_est FROM work_daily_usage').first('ai_neurons_est')
    await db.prepare('UPDATE work_daily_usage SET ai_neurons_est = 9000').run()
    const deniedRecovery = await event('Check malformed tool args', { state: 'failed', replay: true })
    assert.equal(deniedRecovery?.failureCode, 'pi_budget_exhausted')
    const deniedDetail = JSON.parse((await readFailure(deniedRecovery?.id))!)
    assert.equal(deniedDetail.turn, 2)
    assert.equal(deniedDetail.primary.code, 'pi_tool_call_rejected')
    assert.equal(await db.prepare('SELECT calls FROM work_pi_google_usage').first('calls'), 1)
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)
    await db.prepare('UPDATE work_daily_usage SET ai_neurons_est = ?').bind(neurons).run()

    const rejectedBody = { previewId, envelope: handoff }
    await db.prepare('UPDATE work_daily_usage SET d1_writes_est = 90000').run()
    const denied = await post(restarted, '/v1/pi/preview/events', rejectedBody, TOKEN)
    assert.equal(denied.status, 429)
    assert.deepEqual(await denied.json(), { code: 'pi_resource_budget' })
    const skipped = await post(restarted, '/v1/handoff', envelope(
      [item({ key: { remoteJid: '333333333333@s.whatsapp.net', fromMe: true } })],
      { receivedAt: Date.now() },
    ))
    assert.equal(skipped.status, 200)
    assert.deepEqual(await skipped.json(), { accepted: true, created: 0, duplicates: 0, skipped: 1, states: [] })
    const deniedHandoff = await post(restarted, '/v1/handoff', envelope([item({ text: '@AI blocked by D1' })], { receivedAt: fiveReceivedAt }))
    assert.equal(deniedHandoff.status, 429)
    assert.equal((await deniedHandoff.json() as { code: string }).code, 'pi_resource_budget')
    await db.prepare('UPDATE work_daily_usage SET d1_writes_est = 0, pi_preview_requests = 119').run()
    const lastSlot = await Promise.all(Array.from({ length: 2 }, () =>
      post(restarted, '/v1/pi/preview/events', rejectedBody, TOKEN)))
    assert.deepEqual(lastSlot.map(response => response.status).sort(), [200, 429])
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), aiCalls)

    // Exercise the same purge RPC used by the hourly cron on an expired test transcript.
    const namespace = await restarted.getDurableObjectNamespace('PI_JOBS')
    const jobId = 'f'.repeat(64)
    const objectId = namespace.idFromName('preview:' + previewId + ':' + jobId)
    const job = namespace.get(objectId) as unknown as PiJobStub
    const expiresAt = Date.now() + 2_000
    const input = {
      scope: { sessionId: SESSION, chatJid: CHAT, previewId, source: 'synthetic' as const },
      jobId, text: 'Hello there', expiresAt,
    }
    assert.equal((await job.run(input)).state, 'ready')
    await assert.rejects(job.purge(Date.now() - 1))
    await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - Date.now() + 20)))
    assert.equal(await job.results(), null)
    await job.purge(expiresAt)
    assert.equal(await job.results(), null)
    assert.equal((await job.run(input)).state, 'failed')
    assert.ok(preview2Id)
    assert.equal(await db.prepare('SELECT pi_reactions FROM work_daily_usage').first('pi_reactions'), 0)
    const response = await post(restarted, '/v1/handoff', envelope([
      item({ text: '@AI Hello there', key: { remoteJid: '199999999999@lid' } }),
    ], { receivedAt: Date.now() }))
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json() as { states: string[] }).states, ['replied'])
    const relay = await restarted.getWorker('mock')
    const relayOrder = await (await relay.fetch('http://localhost/test/relay-order')).json() as string[]
    assert.deepEqual(relayOrder.slice(-3), ['🌑', '✨', 'reply'])
    assert.equal(await db.prepare('SELECT pi_relay_bytes FROM work_daily_usage').first('pi_relay_bytes'), 160 * 1024)

    // Hold an already-started tool beyond the wait deadline, then replay the same DO job.
    const timedJobId = 'b'.repeat(64)
    const timed = namespace.get(namespace.idFromName('live:' + timedJobId)) as unknown as PiJobStub
    const timedInput = {
      scope: { sessionId: SESSION, chatJid: CHAT, previewId: null, source: 'bridge' as const },
      jobId: timedJobId, text: 'Wait for a slow tool', expiresAt: Date.now() + 60_000,
      deadline: Date.now() + 1500,
    }
    const searchCount = Number(await db.prepare('SELECT searches FROM work_pi_public_usage').first('searches'))
    const timedResult = await timed.run(timedInput)
    assert.equal(timedResult.state, 'failed')
    assert.equal(timedResult.failure?.stage, 'harness')
    assert.equal(timedResult.failureCode, 'pi_model_timeout')
    assert.equal(Number(await db.prepare('SELECT searches FROM work_pi_public_usage').first('searches')), searchCount + 1)
    const spent = await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls')
    await new Promise(resolve => setTimeout(resolve, 500))
    const timedReplay = await timed.run({ ...timedInput, deadline: Date.now() + 20_000 })
    assert.equal(timedReplay.failureCode, 'pi_model_timeout')
    assert.equal(timedReplay.failure?.stage, 'harness')
    assert.equal(await db.prepare('SELECT ai_calls FROM work_daily_usage').first('ai_calls'), spent)
    assert.equal(await db.prepare('SELECT pi_relay_bytes FROM work_daily_usage').first('pi_relay_bytes'), 160 * 1024)

    assert.ok(Number(await db.prepare('SELECT pi_reactions FROM work_daily_usage').first('pi_reactions')) >= 2)

    // All-chats live dispatch accepts ordinary DMs and groups with an empty exact allowlist.
    await db.prepare('UPDATE work_daily_usage SET pi_relay_bytes = 0').run()
    for (const [index, chatJid] of [
      '333333333333@s.whatsapp.net', '120000000000@g.us',
    ].entries()) {
      const live = namespace.get(namespace.idFromName('live:dispatch:' + index)) as unknown as PiJobStub
      const result = await live.run({
        scope: { sessionId: SESSION, chatJid, previewId: null, source: 'bridge' },
        jobId: String(index + 1).repeat(64), text: 'Direct all-chats dispatch', expiresAt: Date.now() + 60_000,
      })
      assert.equal(result.state, 'replied')
    }
    assert.equal(await db.prepare('SELECT pi_relay_bytes FROM work_daily_usage').first('pi_relay_bytes'), 2 * 160 * 1024)
    await db.prepare('UPDATE work_daily_usage SET pi_relay_bytes = 0').run()
  } finally {
    await restarted.dispose()
  }

  const exactOnly = runtime(true, false)
  try {
    const namespace = await exactOnly.getDurableObjectNamespace('PI_JOBS')
    const jobId = 'e'.repeat(64)
    const job = namespace.get(namespace.idFromName('live:' + jobId)) as unknown as PiJobStub
    const result = await job.run({
      scope: { sessionId: SESSION, chatJid: '199999999999@lid', previewId: null, source: 'bridge' },
      jobId, text: 'Hello there', expiresAt: Date.now() + 60_000,
    })
    assert.equal(result.state, 'ready')
    for (const [index, chatJid] of [
      '333333333333@s.whatsapp.net', '120000000000@g.us',
    ].entries()) {
      const blocked = namespace.get(namespace.idFromName('exact:block:' + index)) as unknown as PiJobStub
      const outcome = await blocked.run({
        scope: { sessionId: SESSION, chatJid, previewId: null, source: 'bridge' },
        jobId: 'd'.repeat(63) + String(index), text: 'Blocked without all-chats', expiresAt: Date.now() + 60_000,
      })
      assert.equal(outcome.state, 'ready')
      assert.equal(outcome.failureCode, undefined)
    }
    const db = await exactOnly.getD1Database('DB')
    assert.equal(await db.prepare('SELECT pi_relay_bytes FROM work_daily_usage').first('pi_relay_bytes'), 0)
  } finally {
    await exactOnly.dispose()
  }

  const missingRelay = runtime(true, true, '')
  try {
    const namespace = await missingRelay.getDurableObjectNamespace('PI_JOBS')
    const jobId = 'c'.repeat(64)
    const job = namespace.get(namespace.idFromName('live:' + jobId)) as unknown as PiJobStub
    const input = {
      scope: { sessionId: SESSION, chatJid: CHAT, previewId: null, source: 'bridge' as const },
      jobId, text: 'Hello there', expiresAt: Date.now() + 60_000,
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await job.run(input)
      assert.equal(outcome.state, 'ready')
      assert.equal(outcome.failureCode, 'relay_unconfigured')
    }
    const db = await missingRelay.getD1Database('DB')
    assert.equal(await db.prepare('SELECT pi_relay_bytes FROM work_daily_usage').first('pi_relay_bytes'), 0)
  } finally {
    await missingRelay.dispose()
  }

  const rolledBack = runtime(false)
  try {
    const response = await post(rolledBack, '/v1/handoff', handoff)
    const summary = await response.json() as { states: string[]; skipped: number }
    assert.equal(summary.skipped, 1)
    assert.deepEqual(summary.states, [])
  } finally {
    await rolledBack.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

test('Pi history selects the requested scope and range and never returns expired text', async () => {
  const { db, raw } = sqliteDb()
  try {
    raw.exec(await readFile(new URL('../migrations/0009_work_pi_history.sql', import.meta.url), 'utf8'))
    const now = Date.parse('2026-12-19T05:00:00Z')
    const scope = { scopeHash: 'one', receivedAt: now }
    const old = Date.parse('2026-12-18T23:00:00Z')
    await captureHistory(db, { ...scope, receivedAt: old }, 'first', 'Plan Mars', old)
    await captureHistory(db, { ...scope, receivedAt: old }, 'first', 'Replay changed text', old)
    await captureHistory(db, { ...scope, receivedAt: old }, 'second', 'Private Mars', old)
    await captureHistory(db, { ...scope, receivedAt: now - 500 }, 'third', 'Current news', now)
    await captureHistory(db, scope, 'fourth', 'Concurrent upsert', now)
    await captureHistory(db, { ...scope, receivedAt: old - 86_400_000 }, 'fifth', 'Expired', old - 86_400_000)

    const recent = await readHistory(db, scope, historyRequest(now)!, now)
    assert.deepEqual(recent.messages.map(message => message.text), ['Plan Mars', 'Private Mars', 'Current news'])
    const dated = await readHistory(db, scope, historyRequest(now, '2026-12-18', 'mars')!, now)
    assert.deepEqual(dated.messages.map(message => message.text), ['Plan Mars', 'Private Mars'])
    assert.equal(historyRequest(now, '2026-02-30'), null)
    await purgeHistory(db, now)
    assert.equal((await db.prepare('SELECT count(*) AS total FROM work_pi_history').first<{ total: number }>())?.total, 4)
    for (let index = 0; index < 61; index++) {
      await captureHistory(db, scope, 'extra-' + index, 'Synthetic fixture', now)
    }
    assert.equal((await db.prepare('SELECT count(*) AS total FROM work_pi_history').first<{ total: number }>())?.total, 64)
    assert.equal(publicQuery('https://example.org/private'), false)
    assert.equal(publicQuery('contact +12 345 67890'), false)
    assert.equal(publicQuery('Jupiter'), true)
  } finally {
    raw.close()
  }
})

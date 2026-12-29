import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  MAX_EXECUTE_OUTPUT_BYTES, executeOutcomeText, parseExecutePlan, runExecute,
} from '../src/pi-execute.ts'
import type { ExecuteCapabilities } from '../src/pi-execute.ts'
import {
  MAX_CONVERSATION_TURNS, captureConversation, purgeConversation, readConversation,
  reservePublicCall,
} from '../src/pi-conversation.ts'
import {
  extractPublicText, publicQuery, readPublicUrl, searchPublic, validatePublicUrl,
} from '../src/pi-public.ts'
import { sqliteDb } from './support.ts'

const historyScope = { scopeHash: 'scope', receivedAt: 1_000 }

function capabilities(overrides: Partial<ExecuteCapabilities> = {}) {
  const log: string[] = []
  const cap: ExecuteCapabilities = {
    historyEnabled: true,
    publicEnabled: true,
    claimHistory: async () => historyScope,
    readHistory: async (_scope, date, topic) => {
      log.push(`history:${date ?? '-'}:${topic ?? '-'}`)
      return { ok: true, result: { coverage: 'Partial history', messages: [{ text: 'Hello there' }] } }
    },
    reservePublic: async (opId, kind) => {
      log.push(`reserve:${kind}:${opId}`)
      return true
    },
    searchPublic: async query => {
      log.push(`search:${query}`)
      await new Promise(resolve => setTimeout(resolve, 5))
      return {
        ok: true,
        result: {
          query,
          results: [{ title: 'Jupiter', url: 'https://en.wikipedia.org/wiki/Jupiter', content: 'Fifth planet' }],
        },
      }
    },
    readPublic: async url => {
      log.push(`read:${url}`)
      return { ok: true, result: { url, text: 'Jupiter is the fifth planet from the Sun.' } }
    },
    ...overrides,
  }
  return { cap, log }
}

test('execute plans are strictly validated without executable code', () => {
  const valid = {
    ops: [
      { id: 'hist', tool: 'history.search', args: { topic: 'Hello', date: '2026-12-19' } },
      { id: 'search', tool: 'public.search', args: { query: 'Jupiter facts' } },
      { id: 'page', tool: 'public.read', refs: { url: 'search.results.0.url' } },
    ],
  }
  const parsed = parseExecutePlan(valid)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.ok && parsed.plan.ops.length, 3)

  const invalid: unknown[] = [
    null, [], 'code', { ops: [] }, { ops: 'search' },
    { ops: Array.from({ length: 7 }, (_, i) => ({ id: 'op' + i, tool: 'history.recent' })) },
    { ops: [{ id: 'UPPER', tool: 'history.recent' }] },
    { ops: [{ id: 'dup', tool: 'history.recent' }, { id: 'dup', tool: 'history.recent' }] },
    { ops: [{ id: 'a', tool: 'eval', args: { code: '1' } }] },
    { ops: [{ id: 'a', tool: 'history.recent', args: { date: '2026-02-30' } }] },
    { ops: [{ id: 'a', tool: 'history.recent', args: { date: 'today' } }] },
    { ops: [{ id: 'a', tool: 'history.recent', args: { topic: 'x' } }] },
    { ops: [{ id: 'a', tool: 'history.search', args: { topic: '' } }] },
    { ops: [{ id: 'a', tool: 'history.search', args: { topic: 'x', chatJid: 'other' } }] },
    { ops: [{ id: 'a', tool: 'history.search', args: { topic: ['x'] } }] },
    { ops: [{ id: 'a', tool: 'history.search', args: { topic: 'x' }, refs: { topic: 'b.results.0.title' } }, { id: 'b', tool: 'public.search', args: { query: 'x' } }] },
    { ops: [{ id: 'a', tool: 'public.search', args: { query: 'https://example.org/private' } }] },
    { ops: [{ id: 'a', tool: 'public.search', args: { query: 'call +1 555 0100' } }] },
    { ops: [{ id: 'a', tool: 'public.search', args: { query: 'a'.repeat(101) } }] },
    { ops: [{ id: 'a', tool: 'public.search', args: { query: 'x' }, refs: { query: 'b.results.0.url' } }, { id: 'b', tool: 'public.search', args: { query: 'y' } }] },
    { ops: [{ id: 'a', tool: 'public.read' }] },
    { ops: [{ id: 'a', tool: 'public.read', args: { url: 'https://example.org/x' } }] },
    { ops: [{ id: 'a', tool: 'public.read', refs: { url: 'missing.results.0.url' } }] },
    { ops: [{ id: 'a', tool: 'public.read', refs: { url: 'a.results.0.url' } }] },
    { ops: [{ id: 'h', tool: 'history.recent' }, { id: 'r', tool: 'public.read', refs: { url: 'h.results.0.url' } }] },
    { ops: [{ id: 's', tool: 'public.search', args: { query: 'jupiter' } }, { id: 'r', tool: 'public.read', refs: { url: 's.results.0.url' } }, { id: 'r2', tool: 'public.read', refs: { url: 'r.results.0.url' } }] },
    { ops: [{ id: 'a', tool: 'history.recent', extra: 1 }] },
    { ops: [{ id: 'a', tool: 'history.recent' }], extra: true },
  ]
  for (const plan of invalid) {
    const result = parseExecutePlan(plan)
    assert.equal(result.ok, false, JSON.stringify(plan))
  }
  assert.equal(parseExecutePlan({ ops: [{ id: 'a', tool: 'history.recent' }], pad: 'x'.repeat(5000) }).ok, false)
})

test('execute runs a topological DAG with bounded parallel independent ops and structured errors', async () => {
  const { cap, log } = capabilities()
  // `page` references `search`, which is listed after it; independent ops still start together.
  const plan = {
    ops: [
      { id: 'page', tool: 'public.read', refs: { url: 'search.results.0.url' } },
      { id: 'hist', tool: 'history.recent' },
      { id: 'search', tool: 'public.search', args: { query: 'Jupiter facts' } },
    ],
  }
  const outcome = await runExecute(plan, cap)
  assert.equal(outcome.ok, true)
  assert.ok(outcome.ok)
  assert.deepEqual(outcome.results.map(result => result.id), ['page', 'hist', 'search'])
  assert.ok(outcome.results.every(result => result.ok))
  const read = outcome.results[0]
  assert.ok(read.ok && (read.result as { url: string }).url === 'https://en.wikipedia.org/wiki/Jupiter')
  // The dependent read runs only after search, and search/hist start before it.
  assert.ok(log.indexOf('search:Jupiter facts') < log.indexOf('read:https://en.wikipedia.org/wiki/Jupiter'))
  assert.ok(log.filter(entry => entry.startsWith('reserve:')).length === 2)

  // Independent operations run in parallel, bounded to three at a time.
  let active = 0
  let peak = 0
  const slow = capabilities({
    searchPublic: async query => {
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
      return { ok: true, result: { query, results: [] } }
    },
    reservePublic: async () => true,
  })
  const parallel = await runExecute({
    ops: Array.from({ length: 6 }, (_, i) => ({ id: 's' + i, tool: 'public.search', args: { query: 'topic ' + i } })),
  }, slow.cap)
  assert.equal(parallel.ok, true)
  assert.equal(peak, 3)
  assert.ok(peak <= 3)

  // Structured failures never throw and do not run dependents with missing refs.
  const failing = capabilities({
    claimHistory: async () => null,
    reservePublic: async () => false,
    searchPublic: async () => ({ ok: false, code: 'unavailable' }),
  })
  const errors = await runExecute({
    ops: [
      { id: 'h', tool: 'history.recent' },
      { id: 's', tool: 'public.search', args: { query: 'jupiter' } },
      { id: 'r', tool: 'public.read', refs: { url: 's.results.0.url' } },
    ],
  }, failing.cap)
  assert.equal(errors.ok, true)
  assert.ok(errors.ok)
  assert.deepEqual(errors.results.map(result => result.ok ? 'ok' : result.error.code), ['quota', 'quota', 'ref_unresolved'])

  const disabled = capabilities({ historyEnabled: false, publicEnabled: false })
  const off = await runExecute({
    ops: [
      { id: 'h', tool: 'history.recent' },
      { id: 's', tool: 'public.search', args: { query: 'jupiter' } },
    ],
  }, disabled.cap)
  assert.deepEqual(off, {
    ok: true,
    results: [
      { id: 'h', ok: false, error: { code: 'unavailable' } },
      { id: 's', ok: false, error: { code: 'unavailable' } },
    ],
  })

  // A search result URL that does not match the referenced result path is not readable.
  const mismatch = capabilities({
    searchPublic: async () => ({ ok: true, result: { results: [{ url: 'https://example.org/a', content: 'not a url' }] } }),
    readPublic: async () => ({ ok: true, result: { url: 'https://example.org/a', text: 'never' } }),
  })
  const bad = await runExecute({
    ops: [
      { id: 's', tool: 'public.search', args: { query: 'jupiter' } },
      { id: 'r', tool: 'public.read', refs: { url: 's.results.0.content' } },
    ],
  }, mismatch.cap)
  assert.equal(bad.ok, true)
  assert.ok(bad.ok && !bad.results[1]!.ok && bad.results[1]!.error.code === 'url_not_authorized')

  assert.deepEqual(parseExecutePlan({ ops: [{ id: 'h', tool: 'history.search', args: { topic: 'x' } }] }).ok, true)
  const invalid = await runExecute({ ops: [] }, cap)
  assert.deepEqual(invalid, { ok: false, error: { code: 'invalid_plan' } })
  assert.ok(executeOutcomeText({ ok: true, results: [] }).length <= MAX_EXECUTE_OUTPUT_BYTES)
})

test('public queries and URLs are validated and bounded before any fetch', async () => {
  assert.equal(publicQuery('Jupiter facts'), true)
  assert.equal(publicQuery('x'), false)
  assert.equal(publicQuery('https://example.org/x'), false)
  assert.equal(publicQuery('person@example.org'), false)
  assert.equal(publicQuery('15550000001'), false)
  assert.equal(publicQuery('a'.repeat(101)), false)
  assert.equal(validatePublicUrl('https://en.wikipedia.org/wiki/Jupiter'), 'https://en.wikipedia.org/wiki/Jupiter')
  for (const url of [
    'http://en.wikipedia.org/wiki/Jupiter', 'https://localhost/x', 'https://127.0.0.1/x',
    'https://[::1]/x', 'https://example.org:8443/x', 'https://user:pass@example.org/x',
    'https://internal/x', 'https://example.org/x#frag', 'file:///etc/passwd',
  ]) {
    assert.equal(validatePublicUrl(url), url === 'https://example.org/x#frag' ? 'https://example.org/x' : null, url)
  }
  assert.equal(extractPublicText('<html><script>evil()</script><p>Hello &amp; welcome</p></html>'), 'Hello & welcome')

  const originalFetch = globalThis.fetch
  let seen: { url: string; init?: RequestInit } | null = null
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), init }
    if (String(url) === 'https://api.tavily.com/search') {
      return Response.json({
        results: [
          { title: 'Jupiter', url: 'https://en.wikipedia.org/wiki/Jupiter', content: 'Fifth planet' },
          { title: 'Bad', url: 'http://insecure.example/x', content: 'skip' },
        ],
      })
    }
    return new Response('<html><body><script>x</script>Jupiter is the fifth planet.</body></html>', {
      headers: { 'content-type': 'text/html' },
    })
  }) as typeof fetch
  try {
    const found = await searchPublic('Jupiter facts', 'tvly-key')
    assert.equal(found.ok, true)
    assert.ok(found.ok && found.results.length === 1)
    assert.equal(found.ok && found.results[0]!.url, 'https://en.wikipedia.org/wiki/Jupiter')
    assert.equal(seen!.url, 'https://api.tavily.com/search')
    assert.equal((seen!.init?.headers as Record<string, string>).authorization, 'Bearer tvly-key')
    const body = JSON.parse(String(seen!.init?.body))
    assert.equal(body.search_depth, 'basic')
    assert.equal(body.max_results, 3)
    assert.equal(body.include_answer, false)
    assert.equal(body.query, 'Jupiter facts')

    assert.deepEqual(await searchPublic('https://example.org/private', 'tvly-key'), { ok: false, code: 'invalid_query' })
    assert.deepEqual(await searchPublic('Jupiter', undefined), { ok: false, code: 'unavailable' })
    assert.equal((await searchPublic('Jupiter facts', undefined, true)).ok, true)
    assert.equal(new Headers(seen!.init?.headers).get('x-tavily-access-mode'), 'keyless')
    assert.equal(new Headers(seen!.init?.headers).has('authorization'), false)
    assert.equal((await searchPublic('Jupiter facts', 'tvly-key', true)).ok, true)
    assert.equal(new Headers(seen!.init?.headers).has('x-tavily-access-mode'), false)

    const page = await readPublicUrl('https://en.wikipedia.org/wiki/Jupiter')
    assert.deepEqual(page, {
      ok: true, url: 'https://en.wikipedia.org/wiki/Jupiter',
      text: 'Jupiter is the fifth planet.',
    })
    assert.equal(seen!.init?.redirect, 'manual')
    assert.deepEqual(await readPublicUrl('http://127.0.0.1/secret'), { ok: false, code: 'invalid_url' })

    globalThis.fetch = (async () => new Response('redirect', { status: 302 })) as typeof fetch
    assert.deepEqual(await readPublicUrl('https://en.wikipedia.org/wiki/Jupiter'), { ok: false, code: 'unavailable' })
    globalThis.fetch = (async () => new Response('x'.repeat(40_000), {
      headers: { 'content-type': 'text/plain' },
    })) as typeof fetch
    assert.deepEqual(await readPublicUrl('https://en.wikipedia.org/wiki/Jupiter'), { ok: false, code: 'too_large' })
    globalThis.fetch = (async () => Response.json({ detail: 'rate limited' }, { status: 429 })) as typeof fetch
    assert.deepEqual(await searchPublic('Jupiter facts', 'tvly-key'), { ok: false, code: 'quota' })
    globalThis.fetch = (async () => new Response('<html>ok</html>', {
      headers: { 'content-type': 'image/png' },
    })) as typeof fetch
    assert.deepEqual(await readPublicUrl('https://en.wikipedia.org/wiki/Jupiter'), { ok: false, code: 'unsupported_type' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('conversation state is scoped, minimal, expiring and public usage is capped', async () => {
  const { db, raw } = sqliteDb()
  try {
    const now = Date.parse('2026-12-19T05:00:00Z')
    await captureConversation(db, 'scope-a', 'job-1', now - 3000, 'Remember blue', 'Noted, blue.', now)
    await captureConversation(db, 'scope-a', 'job-2', now - 2000, 'And green?', 'Green noted.', now)
    await captureConversation(db, 'scope-a', 'job-3', now - 1000, 'Summary?', 'Blue and green.', now)
    await captureConversation(db, 'scope-b', 'job-4', now - 500, 'Secret', 'Private answer.', now)
    // Same job id does not overwrite.
    await captureConversation(db, 'scope-a', 'job-1', now - 3000, 'Changed', 'Changed.', now)
    const first = await readConversation(db, 'scope-a', now, now)
    assert.equal(first.turns.length, 3)
    assert.deepEqual(first.turns.map(turn => turn.user), ['Remember blue', 'And green?', 'Summary?'])
    assert.equal(first.turns.at(-1)!.assistant, 'Blue and green.')
    assert.ok(first.coverage.includes('Recent turns'))
    assert.ok(!JSON.stringify(first).includes('Private answer'))
    const before = await readConversation(db, 'scope-a', now - 1500, now)
    assert.deepEqual(before.turns.map(turn => turn.user), ['Remember blue', 'And green?'])
    const empty = await readConversation(db, 'scope-c', now, now)
    assert.equal(empty.turns.length, 0)
    // Expired turns are withheld immediately.
    await db.prepare("UPDATE work_pi_conversations SET expires_at = ? WHERE scope_hash = 'scope-b'").bind(now - 1).run()
    assert.equal((await readConversation(db, 'scope-b', now, now)).turns.length, 0)
    await purgeConversation(db, now)
    assert.equal((await db.prepare("SELECT count(*) AS total FROM work_pi_conversations WHERE scope_hash = 'scope-b'").first<{ total: number }>())?.total, 0)

    for (let i = 0; i < 10; i++) assert.equal(await reservePublicCall(db, '2026-12-19', now, 'search', 10), true)
    assert.equal(await reservePublicCall(db, '2026-12-19', now, 'search', 10), false)
    for (let i = 0; i < 20; i++) assert.equal(await reservePublicCall(db, '2026-12-19', now, 'read', 20), true)
    assert.equal(await reservePublicCall(db, '2026-12-19', now, 'read', 20), false)
    assert.equal(await reservePublicCall(db, '2026-12-19', now, 'selector', 10), true)
    assert.equal(await reservePublicCall(db, '2026-12-19', now, 'selector', 0), false)
    const usage = await db.prepare('SELECT searches, reads, selectors FROM work_pi_public_usage')
      .first<{ searches: number; reads: number; selectors: number }>()
    assert.equal(usage?.searches, 10)
    assert.equal(usage?.reads, 20)
    assert.equal(usage?.selectors, 1)
    // A new UTC day has its own row.
    assert.equal(await reservePublicCall(db, '2026-12-20', now, 'search', 10), true)
    assert.equal(MAX_CONVERSATION_TURNS, 3)
  } finally {
    raw.close()
  }
  // A missing table fails closed as quota, not an exception.
  const missing = sqliteDb()
  try {
    missing.raw.exec('DROP TABLE work_pi_public_usage')
    assert.equal(await reservePublicCall(missing.db, '2026-12-19', 0, 'search', 10), false)
  } finally {
    missing.raw.close()
  }
  assert.ok(readFileSync(new URL('../migrations/0010_work_pi_context.sql', import.meta.url), 'utf8').includes('work_pi_conversations'))
})

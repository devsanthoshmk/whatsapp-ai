import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startLocalPreview } from '../cli/preview-local.ts'
import { requestPreviewBinding } from '../cli/preview-hosted.ts'
import { normalizeForWork } from '../queue-test/handoff.ts'
import type { PiMutation } from '../src/pi-contract.ts'
import { activePiCanary, piCanaryFingerprint } from '../src/pi-canary.ts'

const TOKEN = 'd'.repeat(64)
const SESSION = 'preview-fixture'
const CHATS = {
  group: { sessionId: SESSION, chatJid: '120000000000@g.us', kind: 'group', participant: '15550000001@s.whatsapp.net' },
  self: { sessionId: SESSION, chatJid: '15550000001@s.whatsapp.net', kind: 'self' },
  dm: { sessionId: SESSION, chatJid: '15550000002@s.whatsapp.net', kind: 'dm' },
}

interface Receipt {
  id: string
  source: string
  state: string
  effects: PiMutation[]
}

interface Result {
  liveCanary?: string
  previewId: string
  startsAt: number
  code: string
  jobs: Receipt[]
}

function cli(env: NodeJS.ProcessEnv, args: string[], input = '') {
  return new Promise<{ status: number | null; body: Result }>((resolve, reject) => {
    const child = spawn(process.execPath, ['cli/preview.ts', ...args], {
      env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', status => {
      try {
        assert.equal(stderr, '')
        assert.ok(!stdout.includes(TOKEN))
        resolve({ status, body: JSON.parse(stdout) as Result })
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.on('error', reject)
    child.stdin.end(input)
  })
}

test('preview CLI scopes arms, normalizes three synthetic chat types and fetches bridge receipts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-assist-preview-test-'))
  const local = await startLocalPreview(TOKEN)
  try {
    const aliasPath = join(directory, 'aliases.json')
    await writeFile(aliasPath, JSON.stringify(CHATS))
    const env = {
      WORK_PI_PREVIEW_TOKEN: TOKEN,
      WORK_PI_PREVIEW_SOCKET: local.socketPath,
      WORK_PI_PREVIEW_ALIASES: aliasPath,
    }
    const generated = await cli(env, ['canary', 'self', '60'], '  Local one-shot test\n')
    assert.equal(generated.status, 0)
    const canary = activePiCanary(generated.body.liveCanary ?? '', Date.now())
    assert.ok(canary)
    assert.equal(canary.fingerprint, await piCanaryFingerprint(SESSION, CHATS.self.chatJid, true, 'Local one-shot test'))
    assert.equal(canary.expiresAt - canary.startsAt, 60_000)
    assert.equal((await cli(env, ['arm'])).body.code, 'alias_required')
    for (const hostedEnv of [
      { ...env, WORK_PI_PREVIEW_HOSTED: 'true', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) },
      { ...env, WORK_PI_PREVIEW_HOSTED: 'true', WORK_PI_PREVIEW_SOCKET: '', CLOUDFLARE_ACCOUNT_ID: '' },
    ]) {
      const denied = await cli(hostedEnv, ['arm', 'group'])
      assert.equal(denied.status, 2)
      assert.equal(denied.body.code, 'private_transport_configuration_required')
    }
    const wrongToken = await cli({ ...env, WORK_PI_PREVIEW_TOKEN: 'e'.repeat(64) }, ['arm', 'group'])
    assert.equal(wrongToken.status, 4)
    assert.equal(wrongToken.body.code, 'preview_request_failed')
    for (const path of ['/v1/pi/preview/sessions', '/v1/handoff']) {
      const loopback = await local.work.dispatchFetch('http://localhost' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: SESSION, chatJid: CHATS.group.chatJid, ttlSeconds: 60 }),
      })
      assert.equal(loopback.status, 404)
    }
    const { PREVIEW: previewBinding } = await local.getPreviewBinding()
    for (const path of ['/v1/handoff', '/v1/tools/groups.create']) {
      assert.equal((await previewBinding.fetch('https://work.internal' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + TOKEN },
      })).status, 404)
    }

    for (const [alias, chat] of Object.entries(CHATS)) {
      const armed = await cli(env, ['arm', alias, '60'])
      assert.equal(armed.status, 0)
      const { previewId, startsAt } = armed.body
      const injected = await cli(env, ['inject', alias, previewId, 'fixture-message'], '@AI Local synthetic question')
      assert.equal(injected.status, 0)
      const [synthetic] = injected.body.jobs
      assert.equal(synthetic.source, 'synthetic')
      assert.equal(synthetic.state, 'ready')
      assert.equal(synthetic.effects[0]?.input.jid, chat.chatJid)
      assert.equal(synthetic.effects[0]?.input.text, 'Local preview response')
      const replay = await cli(env, ['inject', alias, previewId, 'fixture-message'], '@AI Local synthetic question')
      assert.equal(replay.status, 0)
      assert.equal(replay.body.jobs[0]?.id, synthetic.id)
      const stored = await cli(env, ['results', previewId, synthetic.id])
      assert.equal(stored.status, 0)
      assert.deepEqual(stored.body.jobs, [synthetic])
      const binding = await local.work.getWorker('work')
      assert.deepEqual(await requestPreviewBinding(previewBinding, TOKEN, 'results', { previewId, jobId: synthetic.id }), {
        status: 200, value: stored.body,
      })
      assert.equal((await requestPreviewBinding(previewBinding, 'e'.repeat(64), 'results', { previewId })).status, 404)

      const otherAlias = alias === 'group' ? 'dm' : 'group'
      const outOfScope = await cli(env, ['inject', otherAlias, previewId], 'Wrong scope')
      assert.equal(outOfScope.status, 4)
      assert.equal(outOfScope.body.code, 'invalid_scope')

      const raw = new TextEncoder().encode(JSON.stringify({
        version: 1, id: crypto.randomUUID(), event: 'messages.upsert', sessionId: chat.sessionId,
        receivedAt: startsAt,
        data: {
          type: 'notify',
          messages: [{
            key: {
              id: 'fixture-message', remoteJid: chat.chatJid, fromMe: alias === 'self',
              participant: 'participant' in chat ? chat.participant : '', remoteJidAlt: '',
            },
            messageTimestamp: { low: Math.floor(startsAt / 1000), high: 0 },
            message: { extendedTextMessage: { text: '@assist Local bridge-format question' } },
          }],
        },
      }))
      const normalized = await normalizeForWork(raw, 1)
      assert.ok(normalized.ok)
      const handoff = await binding.fetch('http://work.internal/v1/handoff', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(normalized.values[0]),
      })
      assert.equal(handoff.status, 200)
      const results = await cli(env, ['results', previewId])
      assert.equal(results.status, 0)
      assert.deepEqual(results.body.jobs.map(job => job.source).sort(), ['bridge', 'synthetic'])
      const bridge = results.body.jobs.find(job => job.source === 'bridge')
      assert.equal(bridge?.effects[0]?.operation, 'messages.text')
      assert.equal(bridge?.effects[0]?.input.jid, chat.chatJid)
    }
  } finally {
    await local.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('hosted adapter sends bearer only to the fixed binding path and rejects redirects and large results', async () => {
  const body = { previewId: 'fixture' }
  await assert.rejects(requestPreviewBinding({
    async fetch(url, init) {
      assert.equal(url, 'https://work.internal/v1/pi/preview/results')
      assert.equal(init.method, 'POST')
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + TOKEN)
      assert.equal(init.body, JSON.stringify(body))
      assert.equal(init.redirect, 'manual')
      return new Response(null, { status: 307, headers: { location: 'https://example.com/' } })
    },
  }, TOKEN, 'results', body), /unexpected_redirect/)
  await assert.rejects(requestPreviewBinding({
    async fetch() { return new Response('a'.repeat(65_537)) },
  }, TOKEN, 'results', body), /body_too_large/)
})

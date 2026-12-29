import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { MAX_PREVIEW_BYTES, PREVIEW_PATH, readBytes } from './preview-transport.ts'

const FIXTURE_BINDINGS = `
import { WorkerEntrypoint } from 'cloudflare:workers'
export class Ai extends WorkerEntrypoint {
  run() {
    return { choices: [{ message: { content: 'Local preview response' } }],
      usage: { prompt_tokens: 20, completion_tokens: 4 } }
  }
}
`

export async function startLocalPreview(token: string) {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('invalid_preview_token')
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../src/entry.ts', import.meta.url))],
    write: false, bundle: true, minify: true, format: 'esm', platform: 'browser',
    conditions: ['workerd'], external: ['node:*', 'cloudflare:*'],
  })
  const directory = await mkdtemp(join(tmpdir(), 'chat-assist-preview-'))
  const socketPath = join(directory, 'work.sock')
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    // Miniflare gives its first Worker a loopback listener. Keep Work behind a binding.
    workers: [{
      name: 'no-ingress', modules: true,
      script: "export default { fetch() { return new Response(null, { status: 404 }) } }",
      serviceBindings: { PREVIEW: { name: 'work', entrypoint: 'WorkPreviewEntrypoint' } },
    }, {
      name: 'work', modules: true, script: bundled.outputFiles[0]!.text,
      compatibilityDate: '2026-12-09', compatibilityFlags: ['nodejs_compat'],
      durableObjects: { PI_JOBS: { className: 'PiWorkJob', useSQLite: true } },
      d1Databases: ['DB'],
      serviceBindings: { AI: { name: 'fixture', entrypoint: 'Ai' } },
      bindings: {
        WORK_PI_ENABLED: 'true', WORK_PI_PREVIEW_TOKEN: token, REPLY_ENABLED: 'false',
        WORK_PI_JID_ALLOWLIST: '', WORK_TEST_JID_ALLOWLIST: '',
      },
    }, { name: 'fixture', modules: true, script: FIXTURE_BINDINGS }],
  }))
  const server = createServer(async (req, res) => {
    const path = req.url ?? ''
    if (req.method !== 'POST' || !['sessions', 'events', 'results'].some(action => path === PREVIEW_PATH + action)) {
      res.writeHead(404).end()
      return
    }
    const length = Number(req.headers['content-length'])
    if (!Number.isInteger(length) || length < 0 || length > MAX_PREVIEW_BYTES) {
      res.writeHead(413).end()
      return
    }
    try {
      const bytes = await readBytes(req, MAX_PREVIEW_BYTES)
      const { PREVIEW: work } = await getPreviewBinding()
      const response = await work.fetch('http://work.internal' + path, {
        method: 'POST',
        headers: {
          authorization: req.headers.authorization ?? '',
          'content-type': req.headers['content-type'] ?? '',
        },
        body: new Uint8Array(bytes),
      })
      const payload = Buffer.from(await response.arrayBuffer())
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' })
        .end(payload)
    } catch {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{"code":"local_work_unavailable"}')
    }
  })
  server.requestTimeout = 10_000

  function getPreviewBinding() {
    return mf.getBindings<{ PREVIEW: Awaited<ReturnType<Miniflare['getWorker']>> }>('no-ingress')
  }

  async function close() {
    try {
      if (server.listening) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    } finally {
      try {
        await mf.dispose()
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  }

  try {
    const db = await mf.getD1Database('DB', 'work')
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
    server.listen(socketPath)
    await once(server, 'listening')
    return { socketPath, close, work: mf, getPreviewBinding }
  } catch (error) {
    await close()
    throw error
  }
}

async function main() {
  const local = await startLocalPreview(process.env.WORK_PI_PREVIEW_TOKEN ?? '')
  const stop = () => { void local.close().catch(() => { process.exitCode = 1 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.stdout.write(JSON.stringify({ socketPath: local.socketPath }) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch(() => {
    process.stderr.write('{"ok":false,"code":"local_preview_start_failed"}\n')
    process.exitCode = 1
  })
}

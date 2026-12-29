import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TextDecoder } from 'node:util'
import { normalizeForWork, MAX_HANDOFF_TEXT_CHARS } from '../queue-test/handoff.ts'
import { parseAllowlist } from '../src/config.ts'
import { piCanaryFingerprint } from '../src/pi-canary.ts'
import { previewRequest, readBytes } from './preview-transport.ts'
import type { PreviewAction } from './preview-transport.ts'

interface Chat {
  alias: string
  sessionId: string
  chatJid: string
  kind: 'group' | 'self' | 'dm'
  participant?: string
}

interface Output {
  exit: number
  value: unknown
}

const HELP = [
  'arm [alias [ttlSeconds]]',
  'inject <alias> <previewId> [messageId] < message.txt',
  'results <previewId> [jobId]',
  'canary <alias> [ttlSeconds [--from-me]] < message.txt',
]

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
}

class UsageError extends Error {}

async function aliases(path: string | undefined): Promise<Chat[]> {
  if (!path) throw new UsageError('alias_file_required')
  try {
    const file = await open(path)
    let input: unknown
    try {
      input = JSON.parse((await readBytes(file.createReadStream({ autoClose: false }), 16 * 1024)).toString())
    } finally {
      await file.close()
    }
    const values = Object.entries(record(input) ?? {})
    if (values.length === 0 || values.length > 20) throw new UsageError()
    return values.map(([alias, value]) => {
      const { sessionId, chatJid, kind, participant } = record(value) ?? {}
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(alias) ||
        typeof sessionId !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(sessionId) ||
        typeof chatJid !== 'string' || !parseAllowlist(chatJid, 1).has(chatJid) ||
        (kind !== 'group' && kind !== 'self' && kind !== 'dm') ||
        (kind === 'group' ? !chatJid.endsWith('@g.us') || typeof participant !== 'string' ||
          !participant.endsWith('@s.whatsapp.net') || !parseAllowlist(participant, 1).has(participant)
          : !chatJid.endsWith('@s.whatsapp.net') || participant !== undefined)) {
        throw new UsageError()
      }
      return { alias, sessionId, chatJid, kind, ...(typeof participant === 'string' && { participant }) }
    })
  } catch {
    throw new UsageError('invalid_alias_file')
  }
}

async function selectChat(chats: Chat[], choice?: string): Promise<Chat> {
  if (choice !== undefined) {
    const chat = chats.find(({ alias }) => alias === choice)
    if (!chat) throw new UsageError('unknown_alias')
    return chat
  }
  if (!process.stdin.isTTY) throw new UsageError('alias_required')
  for (const [index, chat] of chats.entries()) {
    process.stderr.write(`${index + 1}. ${chat.alias} (${chat.kind})\n`)
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = (await prompt.question('Chat number or alias: ')).trim()
    const chat = chats.find(({ alias }, index) => answer === alias || answer === String(index + 1))
    if (!chat) throw new UsageError('unknown_alias')
    return chat
  } finally {
    prompt.close()
  }
}

const PREVIEW_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const JOB_ID = /^[0-9a-f]{64}$/

function failed(code: string, exit: number): Output {
  return { exit, value: { ok: false, code } }
}

async function readMessage(): Promise<string> {
  if (process.stdin.isTTY) throw new UsageError('stdin_message_required')
  let input: string
  try {
    input = new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, MAX_HANDOFF_TEXT_CHARS * 4))
  } catch {
    throw new UsageError('invalid_message')
  }
  if (!input.trim() || input.trim().length > MAX_HANDOFF_TEXT_CHARS) throw new UsageError('invalid_message')
  return input
}

async function run(args: string[]): Promise<Output> {
  const [command, first, second, third] = args
  if (args.length === 1 && (command === '--help' || command === 'help')) return { exit: 0, value: { commands: HELP } }
  if (command === 'canary') {
    if (!first || args.length > 4 || (third !== undefined && third !== '--from-me')) return failed('invalid_arguments', 2)
    const ttl = second ?? '600'
    const ttlSeconds = Number(ttl)
    if (!/^\d{2,3}$/.test(ttl) || ttlSeconds < 60 || ttlSeconds > 900) throw new UsageError('invalid_ttl')
    const chat = await selectChat(await aliases(process.env.WORK_PI_PREVIEW_ALIASES), first)
    const input = await readMessage()
    const startsAt = Date.now()
    const expiresAt = startsAt + ttlSeconds * 1000
    const fromMe = chat.kind === 'self' || third === '--from-me'
    const fingerprint = await piCanaryFingerprint(chat.sessionId, chat.chatJid, fromMe, input.trim())
    return { exit: 0, value: { liveCanary: `${startsAt}:${expiresAt}:${fingerprint}` } }
  }
  if ((command !== 'arm' && command !== 'inject' && command !== 'results') ||
    args.length > (command === 'inject' ? 4 : 3)) return failed('invalid_arguments', 2)
  const {
    WORK_PI_PREVIEW_TOKEN: token, WORK_PI_PREVIEW_SOCKET: socketPath, WORK_PI_PREVIEW_ALIASES: aliasPath,
    WORK_PI_PREVIEW_HOSTED: hosted, CLOUDFLARE_ACCOUNT_ID: accountId,
  } = process.env
  if (!token || !/^[0-9a-f]{64}$/.test(token) || (hosted === 'true'
    ? Boolean(socketPath) || !/^[0-9a-f]{32}$/.test(accountId ?? '')
    : hosted !== undefined || !socketPath?.startsWith('/'))) {
    return failed('private_transport_configuration_required', 2)
  }

  let action: PreviewAction
  let body: unknown
  if (command === 'arm') {
    const ttl = second ?? '600'
    const ttlSeconds = Number(ttl)
    if (!/^\d{2,4}$/.test(ttl) || ttlSeconds < 60 || ttlSeconds > 1800) throw new UsageError('invalid_ttl')
    const { sessionId, chatJid } = await selectChat(await aliases(aliasPath), first)
    action = 'sessions'
    body = { sessionId, chatJid, ttlSeconds }
  } else if (command === 'inject') {
    if (!first || !second || !PREVIEW_ID.test(second) || (third !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(third))) {
      throw new UsageError('invalid_arguments')
    }
    const chat = await selectChat(await aliases(aliasPath), first)
    const input = await readMessage()
    const messageId = third ?? randomUUID()
    const raw = new TextEncoder().encode(JSON.stringify({
      version: 1, id: randomUUID(), event: 'messages.upsert', receivedAt: Date.now(), sessionId: chat.sessionId,
      data: {
        type: 'notify',
        messages: [{
          key: {
            id: messageId, remoteJid: chat.chatJid, fromMe: chat.kind === 'self',
            ...(chat.participant && { participant: chat.participant }),
          },
          message: { conversation: input },
        }],
      },
    }))
    const normalized = await normalizeForWork(raw, 1)
    if (!normalized.ok) throw new UsageError(normalized.code)
    action = 'events'
    body = { previewId: second, envelope: normalized.values[0] }
  } else {
    if (!first || !PREVIEW_ID.test(first) || (second !== undefined && !JOB_ID.test(second))) {
      throw new UsageError('invalid_arguments')
    }
    action = 'results'
    body = { previewId: first, ...(second && { jobId: second }) }
  }

  const response = socketPath
    ? await previewRequest(socketPath, token, action, body)
    : await (await import('./preview-hosted.ts')).hostedPreviewRequest(token, action, body)
  const value = record(response.value)
  if (response.status !== (action === 'sessions' ? 201 : 200)) {
    const code = value?.code
    return {
      exit: 4,
      value: { ok: false, status: response.status, code: typeof code === 'string' && /^[a-z_]{1,48}$/.test(code) ? code : 'preview_request_failed' },
    }
  }
  if (!value || (action === 'sessions' ? typeof value.previewId !== 'string' : !Array.isArray(value.jobs))) {
    return failed('invalid_response', 3)
  }
  if (action === 'events' && (value.accepted !== true || (value.jobs as unknown[]).length === 0)) {
    return { exit: 4, value }
  }
  const jobs = Array.isArray(value.jobs) ? value.jobs : []
  return { exit: jobs.some(job => ['failed', 'reconcile'].includes(String(record(job)?.state))) ? 4 : 0, value }
}

export async function main(args: string[]): Promise<void> {
  let output: Output
  try {
    output = await run(args)
  } catch (error) {
    output = error instanceof UsageError ? failed(error.message, 2) : failed('private_transport_failed', 3)
  }
  process.stdout.write(JSON.stringify(output.value) + '\n')
  process.exitCode = output.exit
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2))
}

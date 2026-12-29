import { parseAllowlist, piChatAllowed } from './config.ts'
import { reservePiResources } from './pi-budget.ts'
import { canDispatchPiLive } from './pi-canary.ts'
import type { PiRunInput, PiRunResult } from './pi-contract.ts'
import { normalizeRelayKey, postToWorkRelay } from './relay.ts'
import type { WorkEnv } from './types.ts'

const moons = ['🌑', '🌘', '🌗', '🌖', '🌕', '🌔', '🌓', '🌒']

export function liveDispatchAllowed(env: WorkEnv, input: PiRunInput) {
  const { scope } = input
  return scope.source === 'bridge' && scope.previewId === null &&
    env.WORK_PI_ENABLED === 'true' && env.REPLY_ENABLED === 'true' &&
    piChatAllowed(scope.chatJid, parseAllowlist(env.WORK_PI_JID_ALLOWLIST), env.WORK_PI_ALL_CHATS_ENABLED) &&
    canDispatchPiLive(env.WORK_PI_LIVE_CANARY, input.canaryFingerprint, Date.now())
}

export function outcomeReaction(result: PiRunResult) {
  if (result.state === 'replied') return '✨'
  // An uncertain send should not claim either delivery or failure.
  if (result.state === 'reconcile') return ''
  if (result.failureCode?.endsWith('_timeout')) return '⏱️'
  return '🥀'
}

const REACTION_TIMEOUT_MS = 750

export function startReactions(env: WorkEnv, input: PiRunInput) {
  const { triggerKey: target, scope } = input
  const relay = env.RELAY
  const secret = normalizeRelayKey(env.RELAY_CALLER_KEY)
  if (env.WORK_LOADING_REACTIONS_ENABLED !== 'true' || !relay || !secret ||
    !target?.remoteJid || target.fromMe === null || !liveDispatchAllowed(env, input)) return
  if (target.remoteJid !== scope.chatJid && !(target.remoteJid.endsWith('@lid') &&
    target.remoteJidAlt === scope.chatJid && scope.chatJid.endsWith('@s.whatsapp.net'))) return

  const key = Object.fromEntries(Object.entries(target).filter(([, value]) => value !== null))
  const send = async (step: string, text: string, signal = AbortSignal.timeout(REACTION_TIMEOUT_MS)) => {
    if (signal.aborted || !liveDispatchAllowed(env, input)) return
    const response = await postToWorkRelay(relay, secret, {
      path: '/work/v1/operations/messages.react',
      sessionId: scope.sessionId,
      idempotencyKey: 'wa-react-' + input.jobId + '-' + step,
      body: JSON.stringify({ key, text }),
      signal,
    })
    return response.kind === 'response' && response.status === 200
  }

  let reserved = false
  let successAttempted = false
  let stopped = false
  let busy = false
  let frame = 0
  let pending: Promise<void> = Promise.resolve()
  const tick = () => {
    const index = frame++
    if (index >= 15 || stopped) return clearInterval(timer)
    if (busy) return
    busy = true
    pending = (async () => {
      if (!await reservePiResources(env, index === 0 ? 'reactionStart' : 'reactionStep', Date.now())) {
        return clearInterval(timer)
      }
      reserved = true
      if ((index === 0 || !stopped) && !await send(String(index), moons[index % moons.length]!)) clearInterval(timer)
    })().catch(() => clearInterval(timer)).finally(() => { busy = false })
  }
  const timer = setInterval(tick, 2000)
  tick()
  const stop = () => {
    stopped = true
    clearInterval(timer)
  }
  return {
    async beforeReply(deadline: number) {
      stop()
      // Leave time for the text send when the job is already near its deadline.
      const allowance = Math.min(REACTION_TIMEOUT_MS, deadline - Date.now() - REACTION_TIMEOUT_MS)
      if (allowance <= 0) return
      const controller = new AbortController()
      let timeout: ReturnType<typeof setTimeout> | undefined
      const elapsed = new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          resolve()
          controller.abort()
        }, allowance)
      })
      try {
        await Promise.race([elapsed, pending.then(async () => {
          if (!reserved || controller.signal.aborted) return
          successAttempted = true
          await send('success', '✨', controller.signal)
        })])
      } catch {
        // A reaction failure cannot block the reply.
      } finally {
        clearTimeout(timeout)
      }
    },
    async finish(result: PiRunResult) {
      stop()
      if (result.state === 'replied') return
      await pending
      if (!reserved) return
      try {
        // The initial reservation covers one outcome. A correction is an extra write.
        if (successAttempted && !await reservePiResources(env, 'reactionStep', Date.now())) return
        const text = outcomeReaction(result)
        await send('final-' + (text.codePointAt(0) ?? 0), text)
      } catch {
        // Final reactions are best effort.
      }
    },
  }
}

import { DurableObject } from 'cloudflare:workers'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import type { AssistantMessage, Model, TranscriptContext } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { Harness } from '@earendil-works/pi-durable'
import { PiHarness } from 'agents/harness/pi'
import { Lifecycle } from 'agents/lifecycle'
import { AI_TIMEOUT_MS, readConfig, utcDay } from './config.ts'
import { buildPrompt, isAiRateLimit, MAX_OUTPUT_TOKENS } from './ai.ts'
import { liveDispatchAllowed, startReactions } from './pi-reactions.ts'
import { reservePiResources } from './pi-budget.ts'
import { canDispatchPiLive } from './pi-canary.ts'
import { logger } from './log.ts'
import { reportOperatorBudgets } from './operator-alerts.ts'
import {
  PI_MODEL, PI_MODEL_STAGES, PI_SKILL_SELECTOR_NEURONS,
} from './pi-contract.ts'
import type {
  PiEffectDispatcher, PiMutation, PiRunInput, PiRunResult,
} from './pi-contract.ts'
import {
  HISTORY_INSTRUCTIONS, MAIN_TOOL_NAMES, PUBLIC_INSTRUCTIONS, createWorkRegistry, historyContext,
} from './pi-tools.ts'
import { GOOGLE_GEMMA_TIMEOUT_MS, runGoogleGemma } from './pi-google-gemma.ts'
import {
  GoogleGemmaSkipped, harnessTimeoutFailure, modelFailure, PiInferenceError, PiToolRejection,
  preparationFailure, type PiFailure,
} from './pi-failure.ts'
import { OP_NAMES } from './pi-execute.ts'
import { preparePiModel, runPiModel, type PreparedPiModel } from './pi-model.ts'
import {
  createSkillSelector, loadRepoSkillCatalog, planSkills, type SkillPlan,
} from './pi-skills.ts'
import {
  MAX_PUBLIC_READS_PER_DAY, MAX_PUBLIC_SEARCHES_PER_DAY, MAX_SKILL_SELECTORS_PER_DAY,
  captureConversation, readConversation, reservePublicCall,
} from './pi-conversation.ts'
import { readPublicUrl, searchPublic } from './pi-public.ts'
import { captureHistory, type PiHistoryContext } from './pi-history.ts'
import { composeReply, createRelaySender } from './reply.ts'
import { reserveAiCall } from './repository.ts'
import type { WorkEnv } from './types.ts'

const MODEL: Model<'workers-ai-binding'> = {
  id: PI_MODEL,
  name: 'Gemma 4 26B A4B',
  api: 'workers-ai-binding',
  provider: 'cloudflare-workers-ai',
  baseUrl: '',
  input: ['text'],
  reasoning: false,
  contextWindow: 8192,
  maxTokens: MAX_OUTPUT_TOKENS,
  cost: { input: 0.10, output: 0.30, cacheRead: 0, cacheWrite: 0 },
}

const OPERATION = 'reply'

const MODEL_ATTEMPT_KEYS = ['modelAttempt', 'modelFollowupAttempt', 'modelFollowup2Attempt']
const HARNESS_TIMEOUT_MS = 23_000
const HARNESS_SETTLE_MARGIN_MS = 500
const STREAM_TIMEOUT_MS = GOOGLE_GEMMA_TIMEOUT_MS + AI_TIMEOUT_MS + 3_000

const CONVERSATION_INSTRUCTIONS = 'Never send same-chat reference data to public tools.'

export class PiWorkJob extends DurableObject<WorkEnv> {
  private readonly harness: PiHarness
  private readonly lifecycle: Lifecycle<WorkEnv>
  private active?: Promise<PiRunResult>
  private purged = false
  private runDeadline = 0
  private googleScopeIdentifiers: readonly string[] = []

  constructor(ctx: DurableObjectState, env: WorkEnv) {
    super(ctx, env)
    const runtime = {
      catalog: () => loadRepoSkillCatalog(),
      execute: {
        get historyEnabled() {
          return env.WORK_PI_ENABLED === 'true' && env.WORK_PI_HISTORY_ENABLED === 'true'
        },
        get publicEnabled() {
          return env.WORK_PI_ENABLED === 'true' && env.WORK_PI_PUBLIC_SEARCH_ENABLED === 'true'
        },
        claimHistory: () => this.claimHistory(),
        readHistory: async (scope: PiHistoryContext, date?: string, topic?: string) => ({
          ok: true as const, result: await historyContext(env.DB, scope, date, topic),
        }),
        reservePublic: (opId: string, kind: 'search' | 'read') => this.reservePublic(opId, kind),
        searchPublic: async (query: string) => {
          const keyless = env.WORK_PI_TAVILY_KEYLESS === 'true' &&
            this.ctx.storage.kv.get('source') === 'synthetic'
          const result = await searchPublic(query, env.TAVILY_API_KEY, keyless)
          if (!result.ok && result.code === 'quota') {
            this.reportBudget('Public search rate limit')
          }
          return result.ok
            ? { ok: true as const, result: { query, results: result.results } }
            : { ok: false as const, code: result.code }
        },
        readPublic: async (url: string) => {
          const result = await readPublicUrl(url)
          return result.ok
            ? { ok: true as const, result: { url: result.url, text: result.text } }
            : { ok: false as const, code: result.code }
        },
      },
    }
    this.harness = new PiHarness({
      harness: ({ storage, context, instrument }) => {
        const models = createModels()
        const stream = (_model: Model<string>, transcript: TranscriptContext) =>
          this.stream(transcript)
        models.setProvider(createProvider({
          id: MODEL.provider,
          name: 'Workers AI binding',
          auth: { apiKey: { name: 'Workers AI binding', resolve: async () => ({ auth: {} }) } },
          models: [MODEL],
          api: { stream, streamSimple: stream },
        }))
        return Harness.open(storage, instrument({
          models,
          registry: createWorkRegistry(runtime),
          settings: {
            retry: { enabled: false, maxRetries: 0 },
            stream: { maxRetries: 0, timeoutMs: STREAM_TIMEOUT_MS },
            compaction: { enabled: false },
          },
        }), context)
      },
      defaults: { model: MODEL, maxTurns: PI_MODEL_STAGES },
    })
    this.lifecycle = Lifecycle.install(this).use(this.harness)
  }

  private stream(context: TranscriptContext) {
    const stream = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant', api: MODEL.api, provider: MODEL.provider, model: MODEL.id,
      content: [], stopReason: 'stop', timestamp: Date.now(),
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    }
    stream.push({ type: 'start', partial: message })
    const turn = context.messages.filter(message => message.role === 'assistant').length + 1
    const deadline = Math.min(this.runDeadline - HARNESS_SETTLE_MARGIN_MS, Date.now() + STREAM_TIMEOUT_MS)
    this.infer(context, turn, deadline).then(content => {
      if (Date.now() >= deadline || this.ctx.storage.kv.get('result')) throw new Error('pi_model_timeout')
      message.content = content
      message.stopReason = content[0]?.type === 'toolCall' ? 'toolUse' : 'stop'
      stream.push({ type: 'done', reason: message.stopReason, message })
    }).catch((error: unknown) => {
      const failure = error instanceof PiInferenceError ? error.failure : preparationFailure(error, turn)
      if (this.runDeadline && !this.ctx.storage.kv.get('result')) {
        logger.warn('pi_inference_failed', { code: failure.code })
        this.ctx.storage.kv.put('inferenceFailure', failure)
      }
      message.stopReason = 'error'
      message.errorMessage = 'pi_inference_failed'
      stream.push({ type: 'error', reason: 'error', error: message })
    })
    return stream
  }

  private historyScope(): PiHistoryContext | null {
    const expiresAt = this.ctx.storage.kv.get<number>('expiresAt')
    return this.env.WORK_PI_ENABLED === 'true' && this.env.WORK_PI_HISTORY_ENABLED === 'true' &&
      expiresAt && expiresAt > Date.now()
      ? this.ctx.storage.kv.get<PiHistoryContext>('history') ?? null : null
  }

  private async claimHistory(): Promise<PiHistoryContext | null> {
    const scope = this.ctx.storage.transactionSync(() => {
      const history = this.historyScope()
      if (!history || Date.now() >= this.runDeadline || this.ctx.storage.kv.get('historyAttempt')) return null
      this.ctx.storage.kv.put('historyAttempt', true)
      return history
    })
    await this.ctx.storage.sync()
    return scope
  }

  private conversationScope(): { scopeHash: string; receivedAt: number } | null {
    const expiresAt = this.ctx.storage.kv.get<number>('expiresAt')
    const scopeHash = this.ctx.storage.kv.get<string>('conversationScope')
    const receivedAt = this.ctx.storage.kv.get<number>('conversationReceivedAt')
    return this.env.WORK_PI_ENABLED === 'true' && this.env.WORK_PI_CONVERSATION_ENABLED === 'true' &&
      expiresAt && expiresAt > Date.now() && typeof scopeHash === 'string' &&
      typeof receivedAt === 'number' ? { scopeHash, receivedAt } : null
  }

  /** Commit a public-tool attempt marker before the daily reservation and external request. */
  private async reservePublic(opId: string, kind: 'search' | 'read'): Promise<boolean> {
    const claimed = this.ctx.storage.transactionSync(() => {
      const key = 'public:' + opId
      if (Date.now() >= this.runDeadline || !/^[a-z][a-z0-9_]{0,23}$/.test(opId) ||
        this.ctx.storage.kv.get(key)) return false
      this.ctx.storage.kv.put(key, true)
      return true
    })
    if (!claimed) return false
    await this.ctx.storage.sync()
    const now = Date.now()
    if (now >= this.runDeadline) return false
    const allowed = await reservePublicCall(
      this.env.DB, utcDay(now), now, kind,
      kind === 'search' ? MAX_PUBLIC_SEARCHES_PER_DAY : MAX_PUBLIC_READS_PER_DAY,
    )
    if (!allowed) this.reportBudget(kind === 'search' ? 'Public search' : 'Public read')
    return allowed && Date.now() < this.runDeadline
  }

  /**
   * One bounded selector call per job, only when configured with a verified backend. The DO
   * marker is committed before the daily slot and shared AI reservation, so a retry cannot
   * spend twice. Any failure returns null and the native catalog is used instead.
   */
  private async claimSelector(source: 'bridge' | 'synthetic'): Promise<boolean> {
    if (!this.env.WORK_PI_SKILL_SELECTOR) return false
    const claimed = this.ctx.storage.transactionSync(() => {
      const expiresAt = this.ctx.storage.kv.get<number>('expiresAt')
      if (!expiresAt || expiresAt <= Date.now() || this.ctx.storage.kv.get('skillSelectorAttempt')) {
        return false
      }
      this.ctx.storage.kv.put('skillSelectorAttempt', true)
      return true
    })
    if (!claimed) return false
    await this.ctx.storage.sync()
    if (!createSkillSelector(this.env, source, this.env.AI)) return false
    const now = Date.now()
    const config = readConfig(this.env)
    if (!await reservePublicCall(this.env.DB, utcDay(now), now, 'selector', MAX_SKILL_SELECTORS_PER_DAY)) {
      this.reportBudget('Skill selector')
      return false
    }
    if (this.env.WORK_PI_SKILL_SELECTOR !== 'clef') return true
    const budgetTime = Date.now()
    const reserved = await reserveAiCall(this.env.DB, utcDay(budgetTime), budgetTime, {
      reservation: PI_SKILL_SELECTOR_NEURONS,
      neuronsPerDay: config.aiNeuronsPerDay,
      maxCalls: config.aiNeuronsPerDay,
      d1WritesPerDay: config.d1WritesPerDay,
    })
    if (!reserved) this.reportBudget('Workers AI budget')
    return reserved
  }

  private async claimModelStage(turn: number, deadline: number): Promise<void> {
    if (Date.now() >= deadline) throw new Error('pi_model_timeout')
    const claimed = this.ctx.storage.transactionSync(() => {
      const key = MODEL_ATTEMPT_KEYS[turn - 1]
      if (!key || this.ctx.storage.kv.get(key)) return false
      if (turn > 1 && !this.ctx.storage.kv.get(MODEL_ATTEMPT_KEYS[turn - 2]!)) return false
      this.ctx.storage.kv.put(key, true)
      return true
    })
    if (!claimed) throw new Error('pi_attempt_closed')
    await this.ctx.storage.sync()
  }

  private async infer(
    context: TranscriptContext, turn: number, streamDeadline: number,
  ): Promise<AssistantMessage['content']> {
    const user = context.messages.find(message => message.role === 'user')
    const raw = user?.content ?? ''
    const text = typeof raw === 'string' ? raw : raw.map(block => block.type === 'text' ? block.text : '').join('')
    const prompt = buildPrompt(text)
    if (!prompt || this.env.WORK_PI_ENABLED !== 'true') throw new Error('pi_prompt_rejected')
    const followup = context.messages.some(message => message.role === 'toolResult')
    const now = Date.now()
    const deadline = Math.min(streamDeadline, this.ctx.storage.kv.get<number>('expiresAt') ?? 0)
    if (followup !== (turn > 1)) throw new Error('pi_attempt_closed')
    await this.claimModelStage(turn, deadline)

    let instructions = ''
    const reference: Record<string, unknown> = {}

    // Skills: selector preload when configured, native catalog fallback.
    const catalog = turn < PI_MODEL_STAGES ? await loadRepoSkillCatalog() : null
    let skillPlan: SkillPlan = { mode: 'catalog', preloaded: [], instructions: '' }
    if (catalog) {
      const source = this.ctx.storage.kv.get<'bridge' | 'synthetic'>('source') ?? 'bridge'
      const configured = createSkillSelector(this.env, source, this.env.AI)
      const selector = !followup && configured && await this.claimSelector(source) ? configured : null
      skillPlan = await planSkills(catalog, text, selector)
      if (skillPlan.mode === 'selector') {
        instructions += 'Relevant skill guidance:\n' + skillPlan.instructions.split('\n').slice(1).join('\n')
      }
    }

    if (this.env.WORK_PI_HISTORY_ENABLED === 'true' && this.historyScope()) {
      instructions += ' ' + HISTORY_INSTRUCTIONS
      if (!followup && /\b(?:this chat|our conversation|messages above)\b/i.test(text) &&
        !/\b(?:search|find|yesterday|today|last|earlier|about|\d{4}-\d{2}-\d{2})\b/i.test(text)) {
        const scope = await this.claimHistory()
        if (scope) {
          instructions += ' Recent excerpts may be supplied as reference data.'
          reference.history = await historyContext(this.env.DB, scope)
        }
      }
    }
    if (this.env.WORK_PI_PUBLIC_SEARCH_ENABLED === 'true') {
      instructions += ' ' + PUBLIC_INSTRUCTIONS
    }

    const conversationScope = this.conversationScope()
    if (conversationScope) {
      const conversation = await readConversation(
        this.env.DB, conversationScope.scopeHash, conversationScope.receivedAt, now,
      )
      if (conversation.turns.length) {
        instructions += ' ' + CONVERSATION_INSTRUCTIONS
        reference.conversation = conversation
      }
    }

    const ref = Object.keys(reference).length ? reference : undefined
    const operations = OP_NAMES.filter(name => name.startsWith('history.')
      ? this.historyScope() && !this.ctx.storage.kv.get('historyAttempt')
      : this.env.WORK_PI_PUBLIC_SEARCH_ENABLED === 'true')
    const allowed = turn < PI_MODEL_STAGES
      ? MAIN_TOOL_NAMES.filter(name => name !== 'load_skill' || catalog) : []
    const prepare = (tools: readonly string[]) => preparePiModel(
      context, instructions, tools, prompt.messages[1]!.content, ref,
      { operations, skills: skillPlan.mode === 'catalog' ? skillPlan.instructions : undefined },
    )
    const prepared = prepare(allowed)
    const check = (content: AssistantMessage['content']) => {
      const call = content[0]
      if (call?.type === 'toolCall') {
        if (call.name === 'load_skill' && !catalog?.find(String(call.arguments.name))) {
          throw new PiToolRejection('unknown_skill')
        }
        if (context.messages.some(message => message.role === 'toolResult' && message.toolCallId === call.id)) {
          throw new PiToolRejection('duplicate_call_id')
        }
      }
      return content
    }

    let primary: PiFailure['primary']
    let rejection: { provider: 'google-gemma' | 'workers-ai'; error: PiToolRejection } | undefined
    if (this.env.WORK_PI_GOOGLE_GEMMA_ENABLED === 'true' && this.env.WORK_PI_GOOGLE_GEMMA_API_KEY) {
      try {
        const observe = this.ctx.storage.kv.get('source') === 'synthetic'
          ? (status: number, code: string) => logger.info('pi_google_preview_response', { status, code, attempt: turn })
          : undefined
        return check(await runGoogleGemma(this.env, prepared, deadline, this.googleScopeIdentifiers, observe))
      } catch (error) {
        if (error instanceof PiToolRejection) rejection = { provider: 'google-gemma', error }
        else if (error instanceof GoogleGemmaSkipped) {
          logger.info('pi_google_skipped', { code: error.reason, attempt: turn })
        } else {
          primary = modelFailure('google-gemma', error)
          if (this.ctx.storage.kv.get('source') === 'synthetic') {
            logger.info('pi_google_preview_fallback', { code: primary.code, attempt: turn })
          }
          if (primary.code === 'pi_attempt_closed') {
            throw new PiInferenceError({ stage: 'model', turn, ...primary })
          }
          if (primary.code === 'pi_google_budget') {
            this.reportBudget('Google Gemma budget or rate limit')
          }
        }
      }
    }
    if (!rejection) {
      try {
        return check(await this.completeLocally(prepared, deadline))
      } catch (error) {
        if (!(error instanceof PiToolRejection)) {
          throw new PiInferenceError({
            stage: 'model', turn, ...modelFailure('workers-ai', error), ...(primary && { primary }),
          })
        }
        rejection = { provider: 'workers-ai', error }
      }
    }

    const { provider, error } = rejection
    const logFields = { name: provider, code: error.reason, attempt: turn }
    logger.warn('pi_tool_rejected', logFields)
    const failure = { stage: 'model', turn, ...modelFailure(provider, error), reason: error.reason } as const
    if (turn >= PI_MODEL_STAGES || Date.now() >= deadline) throw new PiInferenceError(failure)
    try {
      await this.claimModelStage(turn + 1, deadline)
      const content = await this.completeLocally(prepare([]), deadline)
      logger.info('pi_tool_rejection_recovered', logFields)
      return content
    } catch (recoveryError) {
      if (recoveryError instanceof PiToolRejection) {
        logger.warn('pi_tool_rejected', { name: 'workers-ai', code: recoveryError.reason, attempt: turn + 1 })
      }
      throw new PiInferenceError({
        stage: 'model', turn: turn + 1, ...modelFailure('workers-ai', recoveryError),
        ...(recoveryError instanceof PiToolRejection && { reason: recoveryError.reason }),
        primary: modelFailure(provider, error),
      })
    }
  }

  private async completeLocally(prepared: PreparedPiModel, deadline: number) {
    try {
      return await runPiModel(this.env.AI, prepared, neurons => this.reserveStage(neurons, deadline), deadline)
    } catch (error) {
      if (isAiRateLimit(error)) {
        this.reportBudget('Workers AI rate limit')
      }
      throw error
    }
  }

  private reportBudget(reason: Parameters<typeof reportOperatorBudgets>[2]): void {
    if (this.ctx.storage.kv.get('source') !== 'synthetic') {
      this.ctx.waitUntil(reportOperatorBudgets(this.env, Date.now(), reason))
    }
  }

  private async reserveStage(reservation: number, deadline: number): Promise<void> {
    const config = readConfig(this.env)
    const budgetTime = Date.now()
    if (budgetTime >= deadline) throw new Error('pi_model_timeout')
    const reserved = await reserveAiCall(this.env.DB, utcDay(budgetTime), budgetTime, {
      reservation,
      neuronsPerDay: config.aiNeuronsPerDay,
      maxCalls: config.aiNeuronsPerDay,
      d1WritesPerDay: config.d1WritesPerDay,
    })
    if (!reserved) {
      this.reportBudget('Workers AI budget')
      throw new Error('pi_budget_exhausted')
    }
  }

  async run(input: PiRunInput): Promise<PiRunResult> {
    if (this.active) return this.active
    this.active = this.execute(input)
    try {
      return await this.active
    } finally {
      this.active = undefined
      this.googleScopeIdentifiers = []
      this.runDeadline = 0
    }
  }

  private async execute(input: PiRunInput): Promise<PiRunResult> {
    this.runDeadline = Math.min(input.deadline ?? Infinity, Date.now() + HARNESS_TIMEOUT_MS)
    const existing = await this.results()
    if (existing) return existing
    if (this.ctx.storage.kv.get('effectAttempt')) return this.store({ state: 'reconcile' })
    if (input.expiresAt <= Date.now() || this.purged || this.ctx.storage.kv.get('purged')) {
      const failure: PiFailure = {
        stage: 'job', code: 'pi_attempt_closed', message: 'The Pi job expired before it could run.',
      }
      return { state: 'failed', failureCode: failure.code, failure }
    }
    const reactions = startReactions(this.env, input)
    let result: PiRunResult | undefined
    try {
      result = await this.executeActive(input, reactions)
      return result
    } finally {
      if (reactions) {
        const fallback: PiRunResult = this.ctx.storage.kv.get('effectAttempt')
          ? { state: 'reconcile' }
          : { state: 'failed' }
        this.ctx.waitUntil(reactions.finish(result ?? fallback))
      }
    }
  }

  private async executeActive(input: PiRunInput, reactions: ReturnType<typeof startReactions>): Promise<PiRunResult> {
    if (input.history) {
      await captureHistory(this.env.DB, input.history, input.jobId, input.historyText ?? input.text, Date.now())
    }
    if (!this.ctx.storage.kv.get('expiresAt')) {
      this.ctx.storage.kv.put('expiresAt', input.expiresAt)
      this.ctx.storage.kv.put('source', input.scope.source)
      if (input.history) this.ctx.storage.kv.put('history', input.history)
      if (input.conversation) {
        this.ctx.storage.kv.put('conversationScope', input.conversation.scopeHash)
        this.ctx.storage.kv.put('conversationReceivedAt', input.conversation.receivedAt)
      }
    }
    await this.ctx.storage.sync()
    this.googleScopeIdentifiers = [input.scope.sessionId, input.scope.chatJid]
    if (Date.now() >= this.runDeadline) return this.storeHarnessTimeout()
    await this.lifecycle.start()

    const receipt = await this.harness.submit(input.text, { operationId: OPERATION })
    const signal = AbortSignal.timeout(Math.max(0, this.runDeadline - Date.now()))
    let answer: Awaited<ReturnType<PiHarness['wait']>>
    try {
      answer = await this.harness.wait(receipt.operationId, { signal })
    } catch (error) {
      if (!signal.aborted && !(error instanceof Error && error.name === 'TimeoutError')) throw error
      return this.storeHarnessTimeout(receipt.operationId)
    }
    if (Date.now() >= this.runDeadline) return this.storeHarnessTimeout(receipt.operationId)
    const text = answer.status === 'done' ? composeReply(answer.text ?? '') : null
    if (!text) {
      logger.warn('pi_empty_completion', { code: 'empty_reply' })
      const failure = this.ctx.storage.kv.get<PiFailure>('inferenceFailure') ?? {
        stage: 'harness',
        code: this.ctx.storage.kv.get<string>('inferenceFailureCode') ?? 'empty_reply',
        message: 'The Pi harness returned no usable reply.',
      } as const
      return this.store({ state: 'failed', failureCode: failure.code, failure })
    }

    const effects: PiMutation[] = []
    const dispatcher = this.dispatcher(input, effects, reactions)
    const outcome = await dispatcher.dispatch({
      operation: 'messages.text',
      idempotencyKey: 'wa-pi-' + input.jobId,
      input: { jid: input.scope.chatJid, text },
    })
    if (outcome === 'timed_out') return this.storeHarnessTimeout()
    if (outcome === 'failed') {
      const failure: PiFailure = { stage: 'reply', code: 'pi_dispatch_failed', message: 'Reply dispatch failed.' }
      return this.store({ state: 'failed', failureCode: failure.code, failure })
    }
    // Keep only minimal expiring state for a real same-chat follow-up.
    const conversation = this.conversationScope()
    if (conversation) {
      const receivedAt = input.conversation?.receivedAt ?? conversation.receivedAt
      await captureConversation(
        this.env.DB, conversation.scopeHash, input.jobId, receivedAt, input.text, text, Date.now(),
      ).catch(() => undefined)
    }
    if (outcome === 'captured') return this.store({ state: 'ready', effects })
    if (outcome === 'sent') return this.store({ state: 'replied' })
    const failureCode = this.ctx.storage.kv.get<string>('dispatchFailureCode')
    if (outcome === 'disabled') {
      return this.store({ state: 'ready', ...(failureCode && { failureCode }) })
    }
    return this.store({ state: 'reconcile', ...(failureCode && { failureCode }) })
  }

  private dispatcher(
    input: PiRunInput, effects: PiMutation[], reactions: ReturnType<typeof startReactions>,
  ): PiEffectDispatcher {
    const { scope } = input
    if (scope.previewId !== null || scope.source === 'synthetic') {
      return {
        async dispatch(intent) {
          effects.push(intent)
          return 'captured'
        },
      }
    }
    return {
      dispatch: async intent => {
        if (!liveDispatchAllowed(this.env, input)) return 'disabled'
        const relay = createRelaySender(this.env.RELAY, this.env.RELAY_CALLER_KEY)
        if (!relay) {
          this.ctx.storage.kv.put('dispatchFailureCode', 'relay_unconfigured')
          return 'disabled'
        }
        if (!await reservePiResources(this.env, 'relay', Date.now())) {
          this.ctx.storage.kv.put('dispatchFailureCode', 'relay_budget_exhausted')
          logger.warn('pi_relay_rejected', { code: 'relay_budget_exhausted' })
          this.reportBudget('Pi relay')
          return 'disabled'
        }
        if (Date.now() >= this.runDeadline) return 'timed_out'
        if (!canDispatchPiLive(this.env.WORK_PI_LIVE_CANARY, input.canaryFingerprint, Date.now())) return 'disabled'
        await reactions?.beforeReply(this.runDeadline)
        if (Date.now() >= this.runDeadline) return 'timed_out'
        if (!liveDispatchAllowed(this.env, input)) return 'disabled'
        // Persist immediately before handing off. Interrupted sends go to reconcile.
        this.ctx.storage.kv.put('effectAttempt', true)
        await this.ctx.storage.sync()
        const remaining = this.runDeadline - Date.now()
        if (remaining <= 0) return 'timed_out'
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<{ kind: 'retry'; code: 'outcome_unknown' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'retry', code: 'outcome_unknown' }), remaining)
        })
        const result = await Promise.race([
          relay.send({ ...intent.input, sessionId: scope.sessionId, idempotencyKey: intent.idempotencyKey }),
          timeout,
        ]).finally(() => clearTimeout(timer))
        if (result.kind === 'sent') return 'sent'
        this.ctx.storage.kv.put('dispatchFailureCode', result.code)
        if (result.kind === 'gate_closed') return 'disabled'
        return 'unknown'
      },
    }
  }

  private async storeHarnessTimeout(operationId?: string): Promise<PiRunResult> {
    this.runDeadline = 0
    const failure = harnessTimeoutFailure()
    const result = await this.store({ state: 'failed', failureCode: failure.code, failure })
    logger.warn('pi_inference_failed', { code: failure.code })
    if (operationId) {
      this.ctx.waitUntil(this.harness.abort({ operationId }).catch(() => undefined))
    }
    return result
  }

  private async store(result: PiRunResult): Promise<PiRunResult> {
    this.ctx.storage.kv.put('result', result)
    await this.ctx.storage.sync()
    return result
  }

  async results(): Promise<PiRunResult | null> {
    const expiresAt = this.ctx.storage.kv.get<number>('expiresAt')
    return expiresAt && expiresAt > Date.now()
      ? this.ctx.storage.kv.get<PiRunResult>('result') ?? null : null
  }

  async purge(expiresAt: number): Promise<void> {
    const storedExpiry = this.ctx.storage.kv.get<number>('expiresAt') ?? 0
    if (Math.max(expiresAt, storedExpiry) > Date.now()) throw new Error('pi_job_not_expired')
    if (this.active) await this.active.catch(() => undefined)
    // Cancel the harness wake and close in-memory stores before clearing the SQLite database.
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.harness.dispose()
      await this.lifecycle.disableAlarms()
      await this.ctx.storage.deleteAll()
      this.purged = true
    })
  }
}

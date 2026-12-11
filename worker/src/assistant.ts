import {
  ASSISTANT_LIMITS,
  AI_NEURON_COSTS,
  type AiJobRow,
  type AttachmentMetadata,
  type BridgeArchiveRequest,
  type BridgeConfigRequest,
  type ChatAiMode,
  type ChatAiOverride,
  type ChatAllowState,
  type Env,
  type JobKind,
  type JobsPrepareRequest,
  type JobsPrepareResponse,
  type JobsRunRequest,
  type JobsStatusRequest,
  type QuotedMessageContext,
} from './types';
import {
  ingestArchiveV2,
  isSupportedChatJid,
  normalizeJid,
  utcDayKey,
} from './ingest';
import {
  parsePromptDirectives,
  runMediaAssistant,
  runTextAssistant,
  type ChatScope,
} from './assistant-tools';

const encoder = new TextEncoder();

export interface ResolvedChatPolicy {
  primaryChatJid: string;
  aliasJids: string[];
  isGroup: boolean;
  inSeed: boolean;
  allowState: ChatAllowState;
  mode: ChatAiMode;
  archiveSinceMs: number;
  effectiveAllowed: boolean;
}

type OwnerCommand =
  | { type: 'allow'; targetJid: string | null }
  | { type: 'deny'; targetJid: string | null }
  | { type: 'mode'; mode: ChatAiMode }
  | { type: 'mode_invalid' }
  | { type: 'status' };

function normalizeAllowlistEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const phoneMatch = /^\+?(\d{7,15})$/.exec(trimmed);
  if (phoneMatch) {
    return `${phoneMatch[1]}@s.whatsapp.net`;
  }
  return normalizeJid(trimmed);
}

export function parseAllowlistSeed(env: Env): Set<string> {
  const raw = env.AI_ALLOWLIST_SEED_JSON;
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const out = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string') {
        const norm = normalizeAllowlistEntry(item);
        if (norm) out.add(norm);
      } else if (item && typeof item === 'object' && typeof (item as { jid?: unknown }).jid === 'string') {
        const norm = normalizeAllowlistEntry((item as { jid: string }).jid);
        if (norm) out.add(norm);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

export function expectedBridgeInstanceId(env: Env): string {
  return env.AI_BRIDGE_INSTANCE_ID?.trim() || 'whatsapp-baileys-vm';
}

function generateRunToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function parseOwnerCommand(prompt: string | null | undefined, fromMe: boolean): OwnerCommand | null {
  if (!fromMe || !prompt) return null;
  const trimmed = prompt.trim();
  if (!/^!ai(?:\s|$)/i.test(trimmed)) return null;

  const allowMatch = /^!ai\s+allow(?:\s+([^\s]+@[^\s]+))?$/i.exec(trimmed);
  if (allowMatch) {
    return { type: 'allow', targetJid: allowMatch[1] ? normalizeJid(allowMatch[1]) : null };
  }

  const denyMatch = /^!ai\s+deny(?:\s+([^\s]+@[^\s]+))?$/i.exec(trimmed);
  if (denyMatch) {
    return { type: 'deny', targetJid: denyMatch[1] ? normalizeJid(denyMatch[1]) : null };
  }

  const modeMatch = /^!ai\s+mode\s+(auto|serious|fun)$/i.exec(trimmed);
  if (modeMatch) {
    return { type: 'mode', mode: modeMatch[1].toLowerCase() as ChatAiMode };
  }

  if (/^!ai\s+mode(?:\s+.*)?$/i.test(trimmed)) {
    return { type: 'mode_invalid' };
  }

  if (/^!ai\s+status$/i.test(trimmed)) {
    return { type: 'status' };
  }

  return null;
}

function addDmCandidates(set: Set<string>, jidOrPhone: string | null | undefined): void {
  if (!jidOrPhone) return;
  const norm = normalizeJid(jidOrPhone);
  if (norm && (norm.endsWith('@s.whatsapp.net') || norm.endsWith('@lid'))) {
    set.add(norm);
  } else {
    const digits = jidOrPhone.replace(/[^\d]/g, '');
    if (digits.length >= 7) {
      set.add(`${digits}@s.whatsapp.net`);
    }
  }
}

export async function resolveDmAliases(
  db: D1Database,
  primaryJid: string,
  _extraAliases?: string[],
): Promise<string[]> {
  // Never trust caller-supplied aliases directly for SQL scoping: resolve aliases solely
  // from verified D1 contacts rows linked to primaryJid to prevent cross-chat leakage.
  const candidates = new Set<string>([primaryJid]);

  const jidKeys = Array.from(candidates);
  const phoneKeys = new Set<string>();
  for (const j of jidKeys) {
    if (j.endsWith('@s.whatsapp.net')) {
      const digits = j.slice(0, j.indexOf('@s.whatsapp.net'));
      if (digits) {
        phoneKeys.add(digits);
        phoneKeys.add(`+${digits}`);
      }
    }
  }

  const jidPlaceholders = jidKeys.map(() => '?').join(', ');
  const phoneList = Array.from(phoneKeys);
  const phoneClause =
    phoneList.length > 0 ? ` OR phone IN (${phoneList.map(() => '?').join(', ')})` : '';

  const rows = await db
    .prepare(
      `SELECT jid, lid, phone
       FROM contacts
       WHERE jid IN (${jidPlaceholders})
          OR lid IN (${jidPlaceholders})${phoneClause}`,
    )
    .bind(...jidKeys, ...jidKeys, ...phoneList)
    .all<{ jid: string; lid: string | null; phone: string | null }>();

  for (const row of rows.results ?? []) {
    addDmCandidates(candidates, row.jid);
    addDmCandidates(candidates, row.lid);
    addDmCandidates(candidates, row.phone);
  }

  return Array.from(candidates);
}

export async function resolveChatPolicy(
  db: D1Database,
  env: Env,
  rawChatJid: string,
  extraAliases?: string[],
): Promise<ResolvedChatPolicy> {
  const primaryChatJid = normalizeJid(rawChatJid) ?? rawChatJid;
  const isGroup = primaryChatJid.endsWith('@g.us');
  const aliasJids = isGroup
    ? [primaryChatJid]
    : await resolveDmAliases(db, primaryChatJid, extraAliases);

  const seedSet = parseAllowlistSeed(env);
  const inSeed = aliasJids.some((j) => seedSet.has(j));

  const placeholders = aliasJids.map(() => '?').join(', ');
  const rows = await db
    .prepare(
      `SELECT chat_jid, allow_state, mode, archive_since_ms, updated_at
       FROM chat_ai_settings
       WHERE chat_jid IN (${placeholders})
       ORDER BY updated_at DESC`,
    )
    .bind(...aliasJids)
    .all<{
      chat_jid: string;
      allow_state: ChatAllowState;
      mode: ChatAiMode;
      archive_since_ms: number;
      updated_at: number;
    }>();

  const settingsRows = rows.results ?? [];

  // Explicit 'deny' always wins across aliases; then explicit 'allow'; then 'inherit'.
  let allowState: ChatAllowState = 'inherit';
  for (const r of settingsRows) {
    if (r.allow_state === 'deny') {
      allowState = 'deny';
      break;
    }
    if (r.allow_state === 'allow') {
      allowState = 'allow';
    }
  }

  const mode: ChatAiMode = settingsRows[0]?.mode ?? 'auto';
  const archiveSinceMs = settingsRows.reduce(
    (maxVal, r) => Math.max(maxVal, r.archive_since_ms ?? 0),
    0,
  );
  const effectiveAllowed = allowState === 'allow' || (allowState === 'inherit' && inSeed);

  return {
    primaryChatJid,
    aliasJids,
    isGroup,
    inSeed,
    allowState,
    mode,
    archiveSinceMs,
    effectiveAllowed,
  };
}

async function getConfigRevision(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT revision FROM assistant_config WHERE id = 'primary'`)
    .first<{ revision: number }>();
  return row?.revision ?? 1;
}

function toChatOverrideSummary(policy: ResolvedChatPolicy) {
  return {
    chatJid: policy.primaryChatJid,
    allowState: policy.allowState,
    mode: policy.mode,
    archiveSinceMs: policy.archiveSinceMs,
    effectiveAllowed: policy.effectiveAllowed,
  };
}

function extractRowsWritten(result: D1Result | undefined, fallback: number): number {
  return typeof result?.meta?.rows_written === 'number' ? result.meta.rows_written : fallback;
}

async function addD1WritesEstimate(
  db: D1Database,
  dayUtc: string,
  writes: number,
  nowMs: number,
): Promise<void> {
  if (writes <= 0) return;
  await db
    .prepare(
      `INSERT INTO daily_usage (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at)
       VALUES (?, 0, 0, ?, 0, 0, ?)
       ON CONFLICT(day_utc) DO UPDATE SET
         d1_writes_est = daily_usage.d1_writes_est + excluded.d1_writes_est,
         updated_at = excluded.updated_at`,
    )
    .bind(dayUtc, writes, nowMs)
    .run();
}

export async function handleBridgeConfig(
  env: Env,
  body: BridgeConfigRequest,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  if (typeof body.instanceId !== 'string' || body.instanceId !== expectedBridgeInstanceId(env)) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }

  const revision = await getConfigRevision(env.DB);
  const knownRevision = typeof body.knownRevision === 'number' ? body.knownRevision : 0;

  if (knownRevision === revision) {
    return {
      status: 200,
      payload: {
        ok: true,
        unchanged: true,
        revision,
      },
    };
  }

  const rows = await env.DB.prepare(
    `SELECT chat_jid, allow_state, mode, archive_since_ms, updated_at
     FROM chat_ai_settings
     ORDER BY chat_jid ASC`,
  ).all<{
    chat_jid: string;
    allow_state: ChatAllowState;
    mode: ChatAiMode;
    archive_since_ms: number;
    updated_at: number;
  }>();

  const overrides: ChatAiOverride[] = (rows.results ?? []).map((r) => ({
    chatJid: r.chat_jid,
    allowState: r.allow_state,
    mode: r.mode,
    archiveSinceMs: r.archive_since_ms,
    updatedAt: r.updated_at,
  }));

  return {
    status: 200,
    payload: {
      ok: true,
      unchanged: false,
      revision,
      settings: {
        aiEnabled: env.AI_ENABLED === 'true',
        mediaEnabled: env.AI_MEDIA_ENABLED === 'true',
        allowlistSeed: Array.from(parseAllowlistSeed(env)),
        overrides,
      },
    },
  };
}

export async function handleBridgeArchive(
  env: Env,
  body: BridgeArchiveRequest,
  nowMs: number = Date.now(),
): Promise<{ status: number; payload: Record<string, unknown> }> {
  if (typeof body.instanceId !== 'string' || body.instanceId !== expectedBridgeInstanceId(env)) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }
  if (!Array.isArray(body.events)) {
    return { status: 400, payload: { ok: false, error: 'Invalid events array' } };
  }
  if (body.events.length > 50) {
    return { status: 400, payload: { ok: false, error: 'Batch size exceeds 50 events' } };
  }

  if (env.CHAT_ARCHIVE_DISABLED === 'true') {
    // Acknowledge the batch so the bridge drops it, but do not persist chat
    // content. get_chat reads the live bridge snapshot instead.
    const revision = await getConfigRevision(env.DB);
    return {
      status: 200,
      payload: {
        ok: true,
        archived: 0,
        skipped: body.events.length,
        reservedWrites: 0,
        rowsWritten: 0,
        revision,
        disabled: true,
      },
    };
  }

  const revision = await getConfigRevision(env.DB);
  const policyCache = new Map<string, { effectiveAllowed: boolean; archiveSinceMs: number }>();

  const result = await ingestArchiveV2(
    env,
    body.events,
    async (chatJid, aliases) => {
      const cacheKey = `${chatJid}|${aliases ? aliases.join(',') : ''}`;
      const cached = policyCache.get(cacheKey);
      if (cached) return cached;
      const policy = await resolveChatPolicy(env.DB, env, chatJid, aliases);
      const decision = {
        effectiveAllowed: policy.effectiveAllowed,
        archiveSinceMs: policy.archiveSinceMs,
      };
      policyCache.set(cacheKey, decision);
      return decision;
    },
    revision,
    nowMs,
  );

  if (!result.ok) {
    return {
      status: result.status,
      payload: {
        ok: false,
        errorCode: result.errorCode,
        error: result.error,
        revision: result.revision,
      },
    };
  }

  return {
    status: 200,
    payload: result,
  };
}

function estimateReservedNeurons(
  kind: JobKind,
  attachmentKind: AttachmentMetadata['kind'] | undefined,
  isDirectSummary: boolean,
): number {
  if (kind === 'owner_cmd') return 0;
  if (kind === 'media') {
    if (attachmentKind === 'image') return AI_NEURON_COSTS.VISION + AI_NEURON_COSTS.GRANITE;
    if (attachmentKind === 'audio') return AI_NEURON_COSTS.WHISPER + AI_NEURON_COSTS.GRANITE;
    return AI_NEURON_COSTS.GRANITE;
  }
  return isDirectSummary ? AI_NEURON_COSTS.GRANITE : AI_NEURON_COSTS.GRANITE * 2;
}

async function resolveActorCheckSet(
  db: D1Database,
  rawActorJid: string | null | undefined,
  fromMe: boolean,
  chatJid: string,
  extraActorAliases?: string[],
): Promise<{ canonicalActorJid: string; actorAliases: string[] }> {
  if (fromMe) {
    const norm = normalizeJid(rawActorJid);
    const actor = norm ?? 'owner';
    return { canonicalActorJid: actor, actorAliases: [actor] };
  }
  const base = normalizeJid(rawActorJid) ?? chatJid;
  if (base.endsWith('@s.whatsapp.net') || base.endsWith('@lid')) {
    const aliases = await resolveDmAliases(db, base, extraActorAliases);
    const pn = aliases.find((a) => a.endsWith('@s.whatsapp.net'));
    return { canonicalActorJid: pn ?? base, actorAliases: aliases };
  }
  return { canonicalActorJid: base, actorAliases: [base] };
}

async function checkRateLimits(
  db: D1Database,
  dayUtc: string,
  prevDayUtc: string,
  chatAliases: string[],
  actorAliases: string[],
  kind: 'text' | 'media',
  nowMs: number,
): Promise<string | null> {
  const activeStates = `'admitting', 'prepared', 'running', 'ready'`;
  const chatPlaceholders = chatAliases.map(() => '?').join(', ');
  const actorPlaceholders = actorAliases.map(() => '?').join(', ');
  const cooldownCutoff = nowMs - ASSISTANT_LIMITS.CHAT_COOLDOWN_MS;

  const [globalRow, chatRow, actorRow, cooldownRow, mediaRow] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ai_jobs
         WHERE day_utc = ? AND kind IN ('text', 'media') AND state IN (${activeStates})`,
      )
      .bind(dayUtc)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ai_jobs
         WHERE day_utc = ? AND kind IN ('text', 'media') AND chat_jid IN (${chatPlaceholders}) AND state IN (${activeStates})`,
      )
      .bind(dayUtc, ...chatAliases)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ai_jobs
         WHERE day_utc = ? AND kind IN ('text', 'media') AND actor_jid IN (${actorPlaceholders}) AND state IN (${activeStates})`,
      )
      .bind(dayUtc, ...actorAliases)
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ai_jobs
         WHERE day_utc IN (?, ?) AND kind IN ('text', 'media') AND chat_jid IN (${chatPlaceholders}) AND state IN (${activeStates}) AND created_at > ?`,
      )
      .bind(dayUtc, prevDayUtc, ...chatAliases, cooldownCutoff)
      .first<{ cnt: number }>(),
    kind === 'media'
      ? db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM ai_jobs
             WHERE day_utc = ? AND kind = 'media' AND state IN (${activeStates})`,
          )
          .bind(dayUtc)
          .first<{ cnt: number }>()
      : Promise.resolve({ cnt: 0 }),
  ]);

  if ((globalRow?.cnt ?? 0) >= ASSISTANT_LIMITS.GLOBAL_JOBS_DAILY) return 'RATE_LIMIT_GLOBAL';
  if ((chatRow?.cnt ?? 0) >= ASSISTANT_LIMITS.CHAT_JOBS_DAILY) return 'RATE_LIMIT_CHAT';
  if ((actorRow?.cnt ?? 0) >= ASSISTANT_LIMITS.ACTOR_JOBS_DAILY) return 'RATE_LIMIT_ACTOR';
  if ((cooldownRow?.cnt ?? 0) > 0) return 'COOLDOWN_ACTIVE';
  if (kind === 'media' && (mediaRow?.cnt ?? 0) >= ASSISTANT_LIMITS.MEDIA_JOBS_DAILY) {
    return 'RATE_LIMIT_MEDIA';
  }
  return null;
}

export async function handleJobsPrepare(
  env: Env,
  body: JobsPrepareRequest,
  nowMs: number = Date.now(),
): Promise<{ status: number; payload: JobsPrepareResponse | Record<string, unknown> }> {
  const expectedInstance = expectedBridgeInstanceId(env);
  if (typeof body.instanceId !== 'string' || body.instanceId !== expectedInstance) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }
  if (
    typeof body.jobId !== 'string' ||
    body.jobId.trim().length === 0 ||
    body.jobId.length > 128 ||
    typeof body.chatJid !== 'string' ||
    typeof body.triggerMessageId !== 'string' ||
    body.triggerMessageId.trim().length === 0 ||
    typeof body.fromMe !== 'boolean'
  ) {
    return { status: 400, payload: { ok: false, error: 'Invalid job prepare payload' } };
  }

  const jobId = body.jobId.trim();
  const chatJid = normalizeJid(body.chatJid);
  if (!chatJid || !isSupportedChatJid(chatJid)) {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: 'UNSUPPORTED_CHAT',
        allowMediaDownload: false,
      },
    };
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  const attachment = body.attachment ?? null;
  const attachmentKind = attachment?.kind ?? 'none';
  const ownerCmd = parseOwnerCommand(prompt, body.fromMe);
  const isMedia =
    !ownerCmd && (attachmentKind === 'image' || attachmentKind === 'audio' || attachmentKind === 'document');
  const kind: JobKind = ownerCmd ? 'owner_cmd' : isMedia ? 'media' : 'text';

  const { canonicalActorJid: actorJid, actorAliases } = await resolveActorCheckSet(
    env.DB,
    body.actorJid,
    body.fromMe,
    chatJid,
    body.actorAliases,
  );
  const requestHash = await sha256Hex(
    JSON.stringify({
      instanceId: expectedInstance,
      chatJid,
      actorJid,
      triggerMessageId: body.triggerMessageId,
      fromMe: body.fromMe,
      kind,
      prompt,
      attachmentKind,
    }),
  );

  const [configRevision, policy, existingJob] = await Promise.all([
    getConfigRevision(env.DB),
    resolveChatPolicy(env.DB, env, chatJid, body.chatAliases),
    env.DB.prepare(`SELECT * FROM ai_jobs WHERE id = ?`).bind(jobId).first<AiJobRow>(),
  ]);
  const chatOverride = toChatOverrideSummary(policy);

  // Idempotency by jobId
  if (existingJob) {
    if (existingJob.request_hash !== requestHash) {
      return { status: 409, payload: { ok: false, error: 'Conflicting jobId reuse' } };
    }
    if (existingJob.state === 'prepared') {
      if (existingJob.expires_at < nowMs) {
        const expRes = await env.DB.prepare(
          `UPDATE ai_jobs SET state = 'failed', error_code = 'JOB_EXPIRED', finished_at = ? WHERE id = ? AND state = 'prepared'`,
        )
          .bind(nowMs, existingJob.id)
          .run();
        if ((expRes.meta?.changes ?? 0) === 1) {
          await releaseExpiredPreparedUsage(
            env.DB,
            existingJob.day_utc,
            utcDayKey(nowMs),
            existingJob.reserved_neurons,
            extractRowsWritten(expRes, 1),
            nowMs,
          );
        }
        return {
          status: 200,
          payload: {
            ok: true,
            decision: 'failed',
            jobId: existingJob.id,
            errorCode: 'JOB_EXPIRED',
            allowMediaDownload: false,
            configRevision,
            chatOverride,
          },
        };
      }
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'prepared',
          jobId: existingJob.id,
          runToken: existingJob.run_token ?? undefined,
          reserveNeurons: existingJob.reserved_neurons,
          allowMediaDownload: existingJob.kind === 'media' && env.AI_MEDIA_ENABLED === 'true',
          configRevision,
          chatOverride,
        },
      };
    }
    if (existingJob.state === 'ready') {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'ready',
          jobId: existingJob.id,
          replyText: existingJob.reply_text ?? undefined,
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
    if (existingJob.state === 'failed') {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'failed',
          jobId: existingJob.id,
          errorCode: existingJob.error_code ?? undefined,
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
    if (existingJob.state === 'rejected') {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'rejected',
          jobId: existingJob.id,
          errorCode: existingJob.error_code ?? undefined,
          replyText: existingJob.reply_text ?? undefined,
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId: existingJob.id,
        errorCode: 'JOB_IN_PROGRESS',
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  const directives = parsePromptDirectives(prompt);
  const dayUtc = utcDayKey(nowMs);
  const prevDayUtc = utcDayKey(nowMs - 24 * 60 * 60 * 1000);
  const runToken = generateRunToken();
  const expiresAt = nowMs + ASSISTANT_LIMITS.JOB_EXPIRY_MS;

  const contextPayload: Record<string, unknown> = {
    chatAliases: policy.aliasJids,
    chatName: typeof body.chatName === 'string' ? body.chatName.slice(0, 120) : null,
    senderName: typeof body.senderName === 'string' ? body.senderName.slice(0, 100) : null,
    mentionedNames: Array.isArray(body.mentionedNames)
      ? body.mentionedNames.filter((name) => typeof name === 'string').slice(0, 5).map((name) => name.slice(0, 100))
      : [],
  };
  if (body.quotedContext && typeof body.quotedContext === 'object') {
    contextPayload.quotedContext = body.quotedContext;
  }

  // Deterministic owner commands bypass AI_ENABLED, allowlist, AI rate limits, and neuron quota
  if (kind === 'owner_cmd') {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO daily_usage
        (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?)`,
    )
      .bind(dayUtc, nowMs)
      .run();

    const insertRes = await env.DB.prepare(
      `INSERT INTO ai_jobs
        (id, instance_id, chat_jid, actor_jid, trigger_message_id, day_utc, state, kind, request_hash, from_me, created_at, expires_at, reserved_neurons, prompt, attachment_meta_json, context_json, run_token)
       VALUES (?, ?, ?, ?, ?, ?, 'prepared', 'owner_cmd', ?, 1, ?, ?, 0, ?, NULL, ?, ?)`,
    )
      .bind(
        jobId,
        expectedInstance,
        chatJid,
        actorJid,
        body.triggerMessageId,
        dayUtc,
        requestHash,
        nowMs,
        expiresAt,
        prompt,
        JSON.stringify(contextPayload),
        runToken,
      )
      .run();

    const insertWrites = extractRowsWritten(insertRes, 5);
    await addD1WritesEstimate(env.DB, dayUtc, Math.max(insertWrites + 1, 1), nowMs);

    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'prepared',
        jobId,
        runToken,
        reserveNeurons: 0,
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  // Non-owner-command AI inference policy checks
  if (body.fromMe) {
    if (!directives.hasAiPrefix && body.addressedToBot !== true) {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'rejected',
          jobId,
          errorCode: 'SELF_MESSAGE_NOT_TRIGGERED',
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
  } else if (policy.isGroup) {
    if (!policy.effectiveAllowed) {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'rejected',
          jobId,
          errorCode: 'CHAT_NOT_ALLOWLISTED',
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
    if (env.AI_REQUIRE_GROUP_SENDER_ALLOWLIST === 'true') {
      const senderPolicy = await resolveChatPolicy(env.DB, env, actorJid);
      if (senderPolicy.isGroup || !senderPolicy.effectiveAllowed) {
        return {
          status: 200,
          payload: { ok: true, decision: 'rejected', jobId, errorCode: 'SENDER_NOT_ALLOWLISTED', allowMediaDownload: false, configRevision, chatOverride },
        };
      }
    }
    if (!directives.hasAiPrefix && body.addressedToBot !== true) {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'rejected',
          jobId,
          errorCode: 'GROUP_NOT_ADDRESSED',
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
  } else {
    // DM from another user
    if (!policy.effectiveAllowed) {
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'rejected',
          jobId,
          errorCode: 'CHAT_NOT_ALLOWLISTED',
          allowMediaDownload: false,
          configRevision,
          chatOverride,
        },
      };
    }
    if (env.AI_REQUIRE_DM_TRIGGER === 'true' && !directives.hasAiPrefix && body.addressedToBot !== true) {
      return {
        status: 200,
        payload: { ok: true, decision: 'rejected', jobId, errorCode: 'DM_NOT_ADDRESSED', allowMediaDownload: false, configRevision, chatOverride },
      };
    }
  }

  if (env.AI_ENABLED !== 'true' || !env.AI) {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: 'AI_DISABLED',
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  if (attachmentKind !== 'none' && !isMedia) {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: 'UNSUPPORTED_MEDIA',
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  if (kind === 'media' && (env.AI_MEDIA_ENABLED !== 'true' || (attachmentKind === 'audio' && env.AI_AUDIO_ENABLED === 'false'))) {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: 'MEDIA_DISABLED',
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  if (kind === 'text' && !directives.cleanedPrompt && !body.quotedContext?.textContent) {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: 'EMPTY_PROMPT',
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  const rateLimitError = await checkRateLimits(
    env.DB,
    dayUtc,
    prevDayUtc,
    policy.aliasJids,
    actorAliases,
    kind,
    nowMs,
  );
  if (rateLimitError) {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: rateLimitError,
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  // Reserve neurons + worst-case D1 writes (prepare + run) atomically BEFORE authorizing media download
  const reserveNeurons = estimateReservedNeurons(kind, attachmentKind, directives.isDirectSummary);
  const reserveD1Writes = 24;
  const maxNeurons = Number(env.MAX_DAILY_AI_NEURONS ?? '8500');
  const maxD1Writes = Number(env.MAX_DAILY_D1_WRITES ?? '30000');
  const maxRequests = Number(env.MAX_DAILY_WEBHOOK_REQUESTS ?? '10000');

  await env.DB.prepare(
    `INSERT OR IGNORE INTO daily_usage
      (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at)
     VALUES (?, 0, 0, 0, 0, 0, ?)`,
  )
    .bind(dayUtc, nowMs)
    .run();

  const reserveUsage = await env.DB.prepare(
    `UPDATE daily_usage
     SET webhook_requests = webhook_requests + 1,
         d1_writes_est = d1_writes_est + ?,
         ai_neurons_est = ai_neurons_est + ?,
         updated_at = ?
     WHERE day_utc = ?
       AND ai_neurons_est + ? <= ?
       AND d1_writes_est + ? <= ?
       AND webhook_requests + 1 <= ?`,
  )
    .bind(
      reserveD1Writes,
      reserveNeurons,
      nowMs,
      dayUtc,
      reserveNeurons,
      maxNeurons,
      reserveD1Writes,
      maxD1Writes,
      maxRequests,
    )
    .run();

  if ((reserveUsage.meta?.changes ?? 0) !== 1) {
    const usageRow = await env.DB.prepare(
      `SELECT ai_neurons_est, d1_writes_est, webhook_requests FROM daily_usage WHERE day_utc = ?`,
    )
      .bind(dayUtc)
      .first<{ ai_neurons_est: number; d1_writes_est: number; webhook_requests: number }>();
    const errorCode =
      (usageRow?.ai_neurons_est ?? 0) + reserveNeurons > maxNeurons
        ? 'NEURON_QUOTA_EXCEEDED'
        : 'DAILY_QUOTA_EXCEEDED';
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode,
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  // Atomic conditional insert enforcing rate limits under concurrency
  const activeStates = `'admitting', 'prepared', 'running', 'ready'`;
  const chatPlaceholders = policy.aliasJids.map(() => '?').join(', ');
  const actorPlaceholders = actorAliases.map(() => '?').join(', ');
  const cooldownCutoff = nowMs - ASSISTANT_LIMITS.CHAT_COOLDOWN_MS;

  const insertJob = await env.DB.prepare(
    `INSERT INTO ai_jobs
      (id, instance_id, chat_jid, actor_jid, trigger_message_id, day_utc, state, kind, request_hash, from_me, created_at, expires_at, reserved_neurons, prompt, attachment_meta_json, context_json, run_token)
     SELECT ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM ai_jobs WHERE day_utc = ? AND kind IN ('text', 'media') AND state IN (${activeStates})) < ?
       AND (SELECT COUNT(*) FROM ai_jobs WHERE day_utc = ? AND kind IN ('text', 'media') AND chat_jid IN (${chatPlaceholders}) AND state IN (${activeStates})) < ?
       AND (SELECT COUNT(*) FROM ai_jobs WHERE day_utc = ? AND kind IN ('text', 'media') AND actor_jid IN (${actorPlaceholders}) AND state IN (${activeStates})) < ?
       AND NOT EXISTS (SELECT 1 FROM ai_jobs WHERE day_utc IN (?, ?) AND kind IN ('text', 'media') AND chat_jid IN (${chatPlaceholders}) AND state IN (${activeStates}) AND created_at > ?)
       AND (? != 'media' OR (SELECT COUNT(*) FROM ai_jobs WHERE day_utc = ? AND kind = 'media' AND state IN (${activeStates})) < ?)`,
  )
    .bind(
      jobId,
      expectedInstance,
      chatJid,
      actorJid,
      body.triggerMessageId,
      dayUtc,
      kind,
      requestHash,
      body.fromMe ? 1 : 0,
      nowMs,
      expiresAt,
      reserveNeurons,
      prompt,
      attachment ? JSON.stringify(attachment) : null,
      JSON.stringify(contextPayload),
      runToken,
      // WHERE predicates:
      dayUtc,
      ASSISTANT_LIMITS.GLOBAL_JOBS_DAILY,
      dayUtc,
      ...policy.aliasJids,
      ASSISTANT_LIMITS.CHAT_JOBS_DAILY,
      dayUtc,
      ...actorAliases,
      ASSISTANT_LIMITS.ACTOR_JOBS_DAILY,
      dayUtc,
      prevDayUtc,
      ...policy.aliasJids,
      cooldownCutoff,
      kind,
      dayUtc,
      ASSISTANT_LIMITS.MEDIA_JOBS_DAILY,
    )
    .run();

  if ((insertJob.meta?.changes ?? 0) !== 1) {
    // Lost concurrent race on rate limits; release reserved neurons & writes
    await env.DB.prepare(
      `UPDATE daily_usage
       SET webhook_requests = MAX(0, webhook_requests - 1),
           ai_neurons_est = MAX(0, ai_neurons_est - ?),
           d1_writes_est = MAX(0, d1_writes_est - ?),
           updated_at = ?
       WHERE day_utc = ?`,
    )
      .bind(reserveNeurons, reserveD1Writes - 2, nowMs, dayUtc)
      .run();

    const raceError =
      (await checkRateLimits(env.DB, dayUtc, prevDayUtc, policy.aliasJids, actorAliases, kind, nowMs)) ??
      'RATE_LIMIT_RACE';
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId,
        errorCode: raceError,
        allowMediaDownload: false,
        configRevision,
        chatOverride,
      },
    };
  }

  // Keep unused D1 write headroom reserved until run completes (no premature refund in prepare).

  return {
    status: 200,
    payload: {
      ok: true,
      decision: 'prepared',
      jobId,
      runToken,
      reserveNeurons,
      allowMediaDownload: kind === 'media',
      configRevision,
      chatOverride,
    },
  };
}

async function executeOwnerCommand(
  env: Env,
  row: AiJobRow,
  nowMs: number,
): Promise<{
  replyText: string;
  configRevision: number;
  writesUsed: number;
  chatOverride?: ChatAiOverride;
}> {
  const cmd = parseOwnerCommand(row.prompt, row.from_me === 1);
  if (!cmd) {
    return {
      replyText: 'Invalid owner command.',
      configRevision: await getConfigRevision(env.DB),
      writesUsed: 0,
    };
  }

  let writesUsed = 0;

  if (cmd.type === 'allow') {
    const targetJid = cmd.targetJid ?? row.chat_jid;
    const aliasJids = targetJid.endsWith('@g.us')
      ? [targetJid]
      : await resolveDmAliases(env.DB, targetJid);
    const siblingAliases = aliasJids.filter((j) => j !== targetJid);

    const existing = await env.DB.prepare(
      `SELECT allow_state, mode, archive_since_ms FROM chat_ai_settings WHERE chat_jid = ?`,
    )
      .bind(targetJid)
      .first<{ allow_state: ChatAllowState; mode: ChatAiMode; archive_since_ms: number }>();

    const nextMode: ChatAiMode = existing?.mode ?? 'auto';

    const nextArchiveSince =
      existing?.allow_state === 'deny'
        ? Math.floor(nowMs / 1000) * 1000
        : (existing?.archive_since_ms ?? 0);

    const batchStmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO chat_ai_settings (chat_jid, allow_state, mode, archive_since_ms, updated_at)
         VALUES (?, 'allow', 'auto', ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           allow_state = 'allow',
           archive_since_ms = ?,
           updated_at = excluded.updated_at`,
      ).bind(targetJid, nextArchiveSince, nowMs, nextArchiveSince),
      env.DB.prepare(
        `UPDATE assistant_config SET revision = revision + 1, updated_at = ? WHERE id = 'primary'`,
      ).bind(nowMs),
    ];
    if (siblingAliases.length > 0) {
      const ph = siblingAliases.map(() => '?').join(', ');
      batchStmts.push(
        env.DB.prepare(
          `UPDATE chat_ai_settings
           SET allow_state = 'inherit', updated_at = ?
           WHERE chat_jid IN (${ph}) AND allow_state = 'deny'`,
        ).bind(nowMs, ...siblingAliases),
      );
    }

    const results = await env.DB.batch(batchStmts);
    writesUsed = results.reduce((sum, r, idx) => sum + extractRowsWritten(r, idx === 0 ? 2 : 1), 0);
    const rev = await getConfigRevision(env.DB);
    return {
      replyText: `AI enabled for ${targetJid} (revision ${rev}).`,
      configRevision: rev,
      writesUsed,
      chatOverride: {
        chatJid: targetJid,
        allowState: 'allow',
        mode: nextMode,
        archiveSinceMs: nextArchiveSince,
        updatedAt: nowMs,
      },
    };
  }

  if (cmd.type === 'deny') {
    const targetJid = cmd.targetJid ?? row.chat_jid;
    const aliasJids = targetJid.endsWith('@g.us')
      ? [targetJid]
      : await resolveDmAliases(env.DB, targetJid);
    const siblingAliases = aliasJids.filter((j) => j !== targetJid);
    const archiveSince = Math.floor(nowMs / 1000) * 1000;

    const batchStmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO chat_ai_settings (chat_jid, allow_state, mode, archive_since_ms, updated_at)
         VALUES (?, 'deny', 'auto', ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           allow_state = 'deny',
           archive_since_ms = ?,
           updated_at = excluded.updated_at`,
      ).bind(targetJid, archiveSince, nowMs, archiveSince),
      env.DB.prepare(
        `UPDATE assistant_config SET revision = revision + 1, updated_at = ? WHERE id = 'primary'`,
      ).bind(nowMs),
    ];
    if (siblingAliases.length > 0) {
      const ph = siblingAliases.map(() => '?').join(', ');
      batchStmts.push(
        env.DB.prepare(
          `UPDATE chat_ai_settings
           SET allow_state = 'inherit', updated_at = ?
           WHERE chat_jid IN (${ph}) AND allow_state = 'allow'`,
        ).bind(nowMs, ...siblingAliases),
      );
    }

    const results = await env.DB.batch(batchStmts);
    writesUsed = results.reduce((sum, r, idx) => sum + extractRowsWritten(r, idx === 0 ? 2 : 1), 0);
    const rev = await getConfigRevision(env.DB);
    return {
      replyText: `AI disabled for ${targetJid} (revision ${rev}).`,
      configRevision: rev,
      writesUsed,
      chatOverride: {
        chatJid: targetJid,
        allowState: 'deny',
        mode: 'auto',
        archiveSinceMs: archiveSince,
        updatedAt: nowMs,
      },
    };
  }

  if (cmd.type === 'mode') {
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chat_ai_settings (chat_jid, allow_state, mode, archive_since_ms, updated_at)
         VALUES (?, 'inherit', ?, 0, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           mode = excluded.mode,
           updated_at = excluded.updated_at`,
      ).bind(row.chat_jid, cmd.mode, nowMs),
      env.DB.prepare(
        `UPDATE assistant_config SET revision = revision + 1, updated_at = ? WHERE id = 'primary'`,
      ).bind(nowMs),
    ]);
    writesUsed =
      extractRowsWritten(results[0], 2) + extractRowsWritten(results[1], 1);
    const rev = await getConfigRevision(env.DB);
    const updatedRow = await env.DB.prepare(
      `SELECT allow_state, mode, archive_since_ms FROM chat_ai_settings WHERE chat_jid = ?`,
    )
      .bind(row.chat_jid)
      .first<{ allow_state: ChatAllowState; mode: ChatAiMode; archive_since_ms: number }>();
    return {
      replyText: `Chat AI mode set to ${cmd.mode} (revision ${rev}).`,
      configRevision: rev,
      writesUsed,
      chatOverride: {
        chatJid: row.chat_jid,
        allowState: updatedRow?.allow_state ?? 'inherit',
        mode: cmd.mode,
        archiveSinceMs: updatedRow?.archive_since_ms ?? 0,
        updatedAt: nowMs,
      },
    };
  }

  if (cmd.type === 'mode_invalid') {
    return {
      replyText: 'Usage: !ai mode auto|serious|fun',
      configRevision: await getConfigRevision(env.DB),
      writesUsed: 0,
    };
  }

  // !ai status
  const [rev, policy, usage] = await Promise.all([
    getConfigRevision(env.DB),
    resolveChatPolicy(env.DB, env, row.chat_jid),
    env.DB.prepare(
      `SELECT d1_writes_est, ai_neurons_est, archive_events, webhook_requests FROM daily_usage WHERE day_utc = ?`,
    )
      .bind(utcDayKey(nowMs))
      .first<{
        d1_writes_est: number;
        ai_neurons_est: number;
        archive_events: number;
        webhook_requests: number;
      }>(),
  ]);

  const maxNeurons = Number(env.MAX_DAILY_AI_NEURONS ?? '8500');
  const maxD1Writes = Number(env.MAX_DAILY_D1_WRITES ?? '30000');
  const replyText = [
    `AI Status (rev ${rev}):`,
    `- AI: ${env.AI_ENABLED === 'true' ? 'enabled' : 'disabled'} | Media: ${env.AI_MEDIA_ENABLED === 'true' ? 'enabled' : 'disabled'}`,
    `- Chat: ${policy.effectiveAllowed ? 'allowed' : 'blocked'} (override=${policy.allowState}, seed=${policy.inSeed ? 'yes' : 'no'}, mode=${policy.mode})`,
    `- Today: neurons ${usage?.ai_neurons_est ?? 0}/${maxNeurons}, archive ${usage?.archive_events ?? 0}/${ASSISTANT_LIMITS.ARCHIVE_EVENTS_DAILY}, D1 writes ${usage?.d1_writes_est ?? 0}/${maxD1Writes}`,
  ].join('\n');

  return { replyText, configRevision: rev, writesUsed: 0 };
}

async function releaseExpiredPreparedUsage(
  db: D1Database,
  jobDayUtc: string,
  currentDayUtc: string,
  reservedNeurons: number,
  writesCount: number,
  nowMs: number,
): Promise<void> {
  if (reservedNeurons > 0) {
    if (jobDayUtc === currentDayUtc) {
      await reconcileUsageAfterRun(db, currentDayUtc, 0, reservedNeurons, writesCount, 0, nowMs);
      return;
    }
    await db
      .prepare(
        `UPDATE daily_usage
         SET ai_neurons_est = MAX(0, ai_neurons_est - ?),
             updated_at = ?
         WHERE day_utc = ?`,
      )
      .bind(reservedNeurons, nowMs, jobDayUtc)
      .run();
    await addD1WritesEstimate(db, currentDayUtc, writesCount + 1, nowMs);
    return;
  }
  await addD1WritesEstimate(db, currentDayUtc, writesCount, nowMs);
}

async function reconcileUsageAfterRun(
  db: D1Database,
  currentDayUtc: string,
  neuronsUsed: number,
  reservedNeurons: number,
  writesCount: number,
  reservedRunWrites: number,
  nowMs: number,
): Promise<void> {
  const neuronDelta = neuronsUsed - reservedNeurons;
  const writeDelta = writesCount + 2 - reservedRunWrites;
  if (neuronDelta !== 0 || writeDelta !== 0) {
    await db
      .prepare(
        `INSERT INTO daily_usage (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at)
         VALUES (?, 0, 0, ?, ?, 0, ?)
         ON CONFLICT(day_utc) DO UPDATE SET
           ai_neurons_est = MAX(0, daily_usage.ai_neurons_est + ?),
           d1_writes_est = MAX(0, daily_usage.d1_writes_est + ?),
           updated_at = excluded.updated_at`,
      )
      .bind(
        currentDayUtc,
        Math.max(0, writeDelta),
        Math.max(0, neuronDelta),
        nowMs,
        neuronDelta,
        writeDelta,
      )
      .run();
  }
}

export async function handleJobsRun(
  env: Env,
  body: JobsRunRequest,
  nowMs: number = Date.now(),
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const expectedInstance = expectedBridgeInstanceId(env);
  if (typeof body.instanceId !== 'string' || body.instanceId !== expectedInstance) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }
  if (
    typeof body.jobId !== 'string' ||
    !body.jobId.trim() ||
    typeof body.runToken !== 'string' ||
    !body.runToken.trim()
  ) {
    return { status: 400, payload: { ok: false, error: 'Missing jobId or runToken' } };
  }

  const jobId = body.jobId.trim();
  const runToken = body.runToken.trim();
  const existing = await env.DB.prepare(`SELECT * FROM ai_jobs WHERE id = ?`)
    .bind(jobId)
    .first<AiJobRow>();

  if (!existing) {
    return { status: 404, payload: { ok: false, error: 'Job not found' } };
  }
  if (existing.instance_id !== expectedInstance) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }
  if (existing.run_token !== runToken) {
    return { status: 403, payload: { ok: false, error: 'Invalid runToken' } };
  }

  const dayUtc = utcDayKey(nowMs);

  // Idempotent replay handling for already-completed or active jobs
  if (existing.state === 'ready') {
    const rev = await getConfigRevision(env.DB);
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'ready',
        jobId: existing.id,
        replyText: existing.reply_text ?? '',
        configRevision: rev,
      },
    };
  }
  if (existing.state === 'failed') {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'failed',
        jobId: existing.id,
        errorCode: existing.error_code ?? 'JOB_FAILED',
      },
    };
  }
  if (existing.state === 'running') {
    return {
      status: 409,
      payload: {
        ok: false,
        decision: 'running',
        jobId: existing.id,
        errorCode: 'JOB_ALREADY_RUNNING',
      },
    };
  }
  if (existing.state !== 'prepared') {
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'rejected',
        jobId: existing.id,
        errorCode: existing.error_code ?? 'JOB_NOT_PREPARED',
      },
    };
  }

  // Expiry check before claiming
  if (existing.expires_at < nowMs) {
    const expRes = await env.DB.prepare(
      `UPDATE ai_jobs SET state = 'failed', error_code = 'JOB_EXPIRED', finished_at = ?
       WHERE id = ? AND state = 'prepared' AND run_token = ?`,
    )
      .bind(nowMs, existing.id, runToken)
      .run();
    if ((expRes.meta?.changes ?? 0) === 1) {
      await releaseExpiredPreparedUsage(
        env.DB,
        existing.day_utc,
        dayUtc,
        existing.reserved_neurons,
        extractRowsWritten(expRes, 1),
        nowMs,
      );
    }
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'failed',
        jobId: existing.id,
        errorCode: 'JOB_EXPIRED',
      },
    };
  }

  // Atomically reserve execution-day D1 write headroom (12 covers reserve + claim/finish index writes + reconcile) and rollover neurons BEFORE claiming.
  const reserveRunWrites = existing.kind === 'owner_cmd' ? 0 : 12;
  const rolloverNeurons =
    existing.kind === 'owner_cmd' || existing.day_utc === dayUtc ? 0 : existing.reserved_neurons;

  if (existing.kind !== 'owner_cmd') {
    const maxD1Writes = Number(env.MAX_DAILY_D1_WRITES ?? '30000');
    const maxNeurons = Number(env.MAX_DAILY_AI_NEURONS ?? '8500');

    await env.DB.prepare(
      `INSERT OR IGNORE INTO daily_usage
        (day_utc, webhook_requests, events_ingested, d1_writes_est, ai_neurons_est, archive_events, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?)`,
    )
      .bind(dayUtc, nowMs)
      .run();

    const reserveRunRes = await env.DB.prepare(
      `UPDATE daily_usage
       SET d1_writes_est = d1_writes_est + ?,
           ai_neurons_est = ai_neurons_est + ?,
           updated_at = ?
       WHERE day_utc = ?
         AND d1_writes_est + ? <= ?
         AND (? = 0 OR ai_neurons_est + ? <= ?)`,
    )
      .bind(
        reserveRunWrites,
        rolloverNeurons,
        nowMs,
        dayUtc,
        reserveRunWrites,
        maxD1Writes,
        rolloverNeurons,
        rolloverNeurons,
        maxNeurons,
      )
      .run();

    if ((reserveRunRes.meta?.changes ?? 0) !== 1) {
      const dayUsage = await env.DB.prepare(
        `SELECT d1_writes_est, ai_neurons_est FROM daily_usage WHERE day_utc = ?`,
      )
        .bind(dayUtc)
        .first<{ d1_writes_est: number; ai_neurons_est: number }>();
      const errorCode =
        rolloverNeurons > 0 && (dayUsage?.ai_neurons_est ?? 0) + rolloverNeurons > maxNeurons
          ? 'NEURON_QUOTA_EXCEEDED'
          : 'DAILY_QUOTA_EXCEEDED';
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'rejected',
          jobId: existing.id,
          errorCode,
        },
      };
    }
  }

  // Atomic conditional claim
  const claimRes = await env.DB.prepare(
    `UPDATE ai_jobs
     SET state = 'running',
         started_at = ?
     WHERE id = ?
       AND state = 'prepared'
       AND run_token = ?
       AND expires_at >= ?`,
  )
    .bind(nowMs, existing.id, runToken, nowMs)
    .run();

  if ((claimRes.meta?.changes ?? 0) !== 1) {
    if (existing.kind !== 'owner_cmd') {
      await env.DB.prepare(
        `UPDATE daily_usage
         SET d1_writes_est = MAX(0, d1_writes_est - ?),
             ai_neurons_est = MAX(0, ai_neurons_est - ?),
             updated_at = ?
         WHERE day_utc = ?`,
      )
        .bind(Math.max(0, reserveRunWrites - 2), rolloverNeurons, nowMs, dayUtc)
        .run();
    }
    const latest = await env.DB.prepare(`SELECT state, reply_text, error_code FROM ai_jobs WHERE id = ?`)
      .bind(existing.id)
      .first<{ state: string; reply_text: string | null; error_code: string | null }>();
    return {
      status: 409,
      payload: {
        ok: false,
        decision: latest?.state ?? 'failed',
        jobId: existing.id,
        replyText: latest?.reply_text ?? undefined,
        errorCode: latest?.error_code ?? 'CLAIM_CONFLICT',
      },
    };
  }

  let runWrites = extractRowsWritten(claimRes, 1);

  if (existing.kind === 'owner_cmd') {
    try {
      const cmdOutcome = await executeOwnerCommand(env, existing, nowMs);
      runWrites += cmdOutcome.writesUsed;
      const doneRes = await env.DB.prepare(
        `UPDATE ai_jobs SET state = 'ready', reply_text = ?, finished_at = ? WHERE id = ?`,
      )
        .bind(cmdOutcome.replyText, nowMs, existing.id)
        .run();
      runWrites += extractRowsWritten(doneRes, 1);
      await addD1WritesEstimate(env.DB, dayUtc, runWrites, nowMs);

      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'ready',
          jobId: existing.id,
          replyText: cmdOutcome.replyText,
          neuronsUsed: 0,
          configRevision: cmdOutcome.configRevision,
          chatOverride: cmdOutcome.chatOverride,
        },
      };
    } catch {
      const failRes = await env.DB.prepare(
        `UPDATE ai_jobs SET state = 'failed', error_code = 'OWNER_CMD_FAILED', finished_at = ? WHERE id = ?`,
      )
        .bind(nowMs, existing.id)
        .run();
      runWrites += extractRowsWritten(failRes, 1);
      await addD1WritesEstimate(env.DB, dayUtc, runWrites, nowMs);
      return {
        status: 500,
        payload: { ok: false, decision: 'failed', jobId: existing.id, errorCode: 'OWNER_CMD_FAILED' },
      };
    }
  }

  // AI Inference (text or media)
  let savedContext: {
    chatAliases?: string[];
    quotedContext?: QuotedMessageContext;
    chatName?: string | null;
    senderName?: string | null;
    mentionedNames?: string[];
  } = {};
  if (existing.context_json) {
    try {
      savedContext = JSON.parse(existing.context_json) as typeof savedContext;
    } catch {
      savedContext = {};
    }
  }

  const policy = await resolveChatPolicy(
    env.DB,
    env,
    existing.chat_jid,
    savedContext.chatAliases,
  );
  const scope: ChatScope = {
    primaryChatJid: policy.primaryChatJid,
    chatJids: policy.aliasJids,
    isGroup: policy.isGroup,
    archiveSinceMs: policy.archiveSinceMs,
    includeLegacyMessages: existing.from_me === 1,
    labels: {
      chat: savedContext.chatName,
      sender: savedContext.senderName,
      mentioned: savedContext.mentionedNames,
    },
    nowMs,
  };

  let neuronsUsed = 0;
  try {
    // Recent completed turns also cover bridge restarts. Only owner jobs can use
    // this context, and each query is confined to the current chat's aliases.
    if (existing.from_me === 1) {
      const previous = await env.DB.prepare(
        `SELECT prompt, reply_text, finished_at FROM ai_jobs
         WHERE chat_jid IN (${policy.aliasJids.map(() => '?').join(', ')})
           AND from_me = 1 AND kind = 'text' AND state = 'ready'
           AND finished_at >= ? AND finished_at <= ?
         ORDER BY finished_at DESC LIMIT 6`,
      )
        .bind(...policy.aliasJids, Math.max(policy.archiveSinceMs, nowMs - 86_400_000), existing.created_at)
        .all<{ prompt: string | null; reply_text: string | null; finished_at: number }>();
      const turns = (previous.results ?? []).reverse().map((row) => ({
        at: new Date(row.finished_at).toISOString(),
        request: row.prompt?.slice(0, 240),
        reply: row.reply_text?.slice(0, 400),
      }));
      if (turns.length > 0) {
        savedContext.quotedContext = {
          messageId: null,
          senderName: 'Recent context from this chat',
          textContent: JSON.stringify({ previousAssistantTurns: turns, recentMessages: savedContext.quotedContext?.textContent }),
        };
      }
    }

    const senderStillAllowed = existing.from_me === 1 || !policy.isGroup ||
      env.AI_REQUIRE_GROUP_SENDER_ALLOWLIST !== 'true' ||
      (await resolveChatPolicy(env.DB, env, existing.actor_jid)).effectiveAllowed;
    const outcome =
      existing.from_me !== 1 && (!policy.effectiveAllowed || !senderStillAllowed)
        ? { ok: false as const, errorCode: 'ACCESS_REVOKED', neuronsUsed: 0 }
        : existing.kind === 'media'
        ? await (async () => {
            if (!body.media || typeof body.media !== 'object') {
              return { ok: false as const, errorCode: 'MISSING_MEDIA_PAYLOAD', neuronsUsed: 0 };
            }
            const expectedMeta = existing.attachment_meta_json
              ? (JSON.parse(existing.attachment_meta_json) as AttachmentMetadata)
              : null;
            if (expectedMeta && expectedMeta.kind !== body.media.kind) {
              return { ok: false as const, errorCode: 'MEDIA_KIND_MISMATCH', neuronsUsed: 0 };
            }
            return runMediaAssistant(
              env,
              scope,
              policy.mode,
              existing.prompt ?? '',
              body.media,
              savedContext.quotedContext,
            );
          })()
        : await runTextAssistant(
            env,
            scope,
            policy.mode,
            existing.prompt ?? '',
            savedContext.quotedContext,
          );

    neuronsUsed = outcome.neuronsUsed;

    if (!outcome.ok) {
      const failRes = await env.DB.prepare(
        `UPDATE ai_jobs SET state = 'failed', error_code = ?, finished_at = ? WHERE id = ?`,
      )
        .bind(outcome.errorCode, nowMs, existing.id)
        .run();
      runWrites += extractRowsWritten(failRes, 1);
      await reconcileUsageAfterRun(
        env.DB,
        dayUtc,
        neuronsUsed,
        existing.reserved_neurons,
        runWrites,
        reserveRunWrites,
        nowMs,
      );
      return {
        status: 200,
        payload: {
          ok: true,
          decision: 'failed',
          jobId: existing.id,
          errorCode: outcome.errorCode,
          neuronsUsed,
        },
      };
    }

    const doneRes = await env.DB.prepare(
      `UPDATE ai_jobs SET state = 'ready', reply_text = ?, finished_at = ? WHERE id = ?`,
    )
      .bind(outcome.replyText, nowMs, existing.id)
      .run();
    runWrites += extractRowsWritten(doneRes, 1);

    await reconcileUsageAfterRun(
      env.DB,
      dayUtc,
      neuronsUsed,
      existing.reserved_neurons,
      runWrites,
      reserveRunWrites,
      nowMs,
    );

    const rev = await getConfigRevision(env.DB);
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'ready',
        jobId: existing.id,
        replyText: outcome.replyText,
        neuronsUsed,
        tone: outcome.tone,
        toolsUsed: outcome.toolsUsed,
        configRevision: rev,
      },
    };
  } catch {
    const failRes = await env.DB.prepare(
      `UPDATE ai_jobs SET state = 'failed', error_code = 'AI_INFERENCE_ERROR', finished_at = ? WHERE id = ?`,
    )
      .bind(nowMs, existing.id)
      .run();
    runWrites += extractRowsWritten(failRes, 1);
    await reconcileUsageAfterRun(
      env.DB,
      dayUtc,
      neuronsUsed,
      existing.reserved_neurons,
      runWrites,
      reserveRunWrites,
      nowMs,
    );
    return {
      status: 200,
      payload: {
        ok: true,
        decision: 'failed',
        jobId: existing.id,
        errorCode: 'AI_INFERENCE_ERROR',
        neuronsUsed,
      },
    };
  }
}

export async function handleJobsStatus(
  env: Env,
  body: JobsStatusRequest,
  nowMs: number = Date.now(),
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const expectedInstance = expectedBridgeInstanceId(env);
  if (typeof body.instanceId !== 'string' || body.instanceId !== expectedInstance) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }
  if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
    return { status: 400, payload: { ok: false, error: 'Missing jobId' } };
  }

  const row = await env.DB.prepare(
    `SELECT id, instance_id, chat_jid, state, kind, reserved_neurons, reply_text, error_code, created_at, expires_at, started_at, finished_at
     FROM ai_jobs
     WHERE id = ?`,
  )
    .bind(body.jobId.trim())
    .first<{
      id: string;
      instance_id: string;
      chat_jid: string;
      state: string;
      kind: string;
      reserved_neurons: number;
      reply_text: string | null;
      error_code: string | null;
      created_at: number;
      expires_at: number;
      started_at: number | null;
      finished_at: number | null;
    }>();

  if (!row) {
    return { status: 404, payload: { ok: false, error: 'Job not found' } };
  }
  if (row.instance_id !== expectedInstance) {
    return { status: 403, payload: { ok: false, error: 'Instance mismatch' } };
  }

  const isExpiredPrepared = row.state === 'prepared' && row.expires_at < nowMs;
  const effectiveState = isExpiredPrepared ? 'failed' : row.state;
  const effectiveErrorCode = isExpiredPrepared ? 'JOB_EXPIRED' : row.error_code;

  return {
    status: 200,
    payload: {
      ok: true,
      jobId: row.id,
      chatJid: row.chat_jid,
      state: effectiveState,
      kind: row.kind,
      reservedNeurons: row.reserved_neurons,
      replyText: row.reply_text ?? undefined,
      errorCode: effectiveErrorCode ?? undefined,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      startedAt: row.started_at ?? undefined,
      finishedAt: row.finished_at ?? undefined,
    },
  };
}

export interface CleanupSummary {
  skipped: boolean;
  reason?: string;
  deletedJobs: number;
  deletedMessages: number;
  deletedCalls: number;
  deletedGroupEvents: number;
  rowsWritten: number;
}

/**
 * Hourly scheduled cleanup: purges expired `ai_jobs` (>24h) and aged `capture_v2=1`
 * archive rows (>30d) in bounded batches while staying under `MAX_DAILY_D1_WRITES`.
 */
export async function runScheduledCleanup(
  env: Env,
  nowMs: number = Date.now(),
): Promise<CleanupSummary> {
  const dayUtc = utcDayKey(nowMs);
  const maxD1Writes = Number(env.MAX_DAILY_D1_WRITES ?? '30000');

  const usage = await env.DB.prepare(`SELECT d1_writes_est FROM daily_usage WHERE day_utc = ?`)
    .bind(dayUtc)
    .first<{ d1_writes_est: number }>();
  const usedWrites = usage?.d1_writes_est ?? 0;
  const remaining = maxD1Writes - usedWrites;

  if (remaining < 200) {
    return {
      skipped: true,
      reason: 'Daily D1 write reserve nearly exhausted',
      deletedJobs: 0,
      deletedMessages: 0,
      deletedCalls: 0,
      deletedGroupEvents: 0,
      rowsWritten: 0,
    };
  }

  const perTableLimit = Math.min(200, Math.max(10, Math.floor((remaining - 100) / 24)));
  const jobsCutoff = nowMs - ASSISTANT_LIMITS.JOB_CLEANUP_AGE_MS;
  const archiveCutoff = nowMs - ASSISTANT_LIMITS.ARCHIVE_RETENTION_MS;

  let totalWrites = 0;

  const delJobs = await env.DB.prepare(
    `DELETE FROM ai_jobs
     WHERE id IN (
       SELECT id FROM ai_jobs WHERE expires_at < ? ORDER BY expires_at ASC LIMIT ?
     )`,
  )
    .bind(jobsCutoff, perTableLimit)
    .run();
  const deletedJobs = delJobs.meta?.changes ?? 0;
  totalWrites += extractRowsWritten(delJobs, deletedJobs * 4);

  const delMessages = await env.DB.prepare(
    `DELETE FROM messages
     WHERE id IN (
       SELECT id FROM messages WHERE capture_v2 = 1 AND created_at < ? ORDER BY created_at ASC LIMIT ?
     )`,
  )
    .bind(archiveCutoff, perTableLimit)
    .run();
  const deletedMessages = delMessages.meta?.changes ?? 0;
  totalWrites += extractRowsWritten(delMessages, deletedMessages * 6);

  const delCalls = await env.DB.prepare(
    `DELETE FROM calls
     WHERE id IN (
       SELECT id FROM calls WHERE capture_v2 = 1 AND created_at < ? ORDER BY created_at ASC LIMIT ?
     )`,
  )
    .bind(archiveCutoff, perTableLimit)
    .run();
  const deletedCalls = delCalls.meta?.changes ?? 0;
  totalWrites += extractRowsWritten(delCalls, deletedCalls * 4);

  const delGroupEvents = await env.DB.prepare(
    `DELETE FROM group_events
     WHERE id IN (
       SELECT id FROM group_events WHERE capture_v2 = 1 AND created_at < ? ORDER BY created_at ASC LIMIT ?
     )`,
  )
    .bind(archiveCutoff, perTableLimit)
    .run();
  const deletedGroupEvents = delGroupEvents.meta?.changes ?? 0;
  totalWrites += extractRowsWritten(delGroupEvents, deletedGroupEvents * 5);

  // Agent memory is short-lived; expired rows are safe to purge every hour.
  try {
    const delConversations = await env.DB.prepare(
      `DELETE FROM ai_conversations
       WHERE chat_jid IN (
         SELECT chat_jid FROM ai_conversations WHERE expires_at < ? ORDER BY expires_at ASC LIMIT ?
       )`,
    )
      .bind(nowMs, perTableLimit)
      .run();
    totalWrites += extractRowsWritten(delConversations, delConversations.meta?.changes ?? 0);
  } catch {
    // Migration 0003 may not be applied yet on an older database.
  }

  if (totalWrites > 0) {
    await addD1WritesEstimate(env.DB, dayUtc, totalWrites + 1, nowMs);
  }

  return {
    skipped: false,
    deletedJobs,
    deletedMessages,
    deletedCalls,
    deletedGroupEvents,
    rowsWritten: totalWrites,
  };
}

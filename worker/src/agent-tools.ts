import { displayName } from './reply-guidance';
import { searchWeb } from './web-search';
import type { ChatScope } from './assistant-tools';
import type { Env } from './types';
import type { GeminiFunctionDeclaration } from './gemini';

function truncateChars(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export interface AgentToolResult {
  ok: boolean;
  result: Record<string, unknown>;
  error?: string;
}

export interface LiveChatMessage {
  messageId?: string | null;
  senderJid?: string | null;
  senderName?: string | null;
  fromMe?: boolean | null;
  isBot?: boolean | null;
  isAssistant?: boolean | null;
  text?: string | null;
  timestampMs?: number | null;
}

export interface LiveChatContext {
  source: string;
  messages: LiveChatMessage[];
}

export const EMPTY_LIVE_CHAT: LiveChatContext = { source: 'none', messages: [] };

export interface ChatMessageForAgent {
  id: string;
  at: string;
  day: string;
  dayName: string;
  time: string;
  sender: string;
  fromMe: boolean;
  role: 'assistant' | 'user';
  triggeredAi: boolean;
  aiPrompt: boolean;
  type: string;
  text: string;
}

const AI_TRIGGER_PATTERN = /^(?:!ai|\/?@ai(?:-s)?)(?:\s|$)/i;
const DELETED_TEXT = [
  /^this message was deleted\.?$/i,
  /^you deleted this message\.?$/i,
  /^message deleted\.?$/i,
  /^deleted message\.?$/i,
];
const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const MAX_MESSAGE_CHARS = 1200;

export function assistantTimezone(env: Env): string {
  return env.ASSISTANT_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let cached = formatterCache.get(timezone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'long',
      hour12: false,
    });
    formatterCache.set(timezone, cached);
  }
  return cached;
}

export function describeTimestamp(timestampMs: number, timezone: string): { at: string; day: string; dayName: string; time: string } {
  const date = new Date(timestampMs);
  const parts = formatter(timezone).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  const day = `${value('year')}-${value('month')}-${value('day')}`;
  return {
    at: date.toISOString(),
    day,
    dayName: value('weekday'),
    time: `${value('hour')}:${value('minute')}`,
  };
}

export function normalizeReplyText(text: string): string {
  return text
    .replace(/^`?WhatsApp AI`?\s*\n?[─-]{3,}\s*\n?/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isDeletedText(text: string): boolean {
  const value = text.trim();
  if (!value) return true;
  if (/^protocol:[0-9]+$/i.test(value)) return true;
  return DELETED_TEXT.some((pattern) => pattern.test(value));
}

function isUsableMessage(message: LiveChatMessage): message is LiveChatMessage & { text: string; timestampMs: number } {
  const text = typeof message.text === 'string' ? message.text : '';
  const timestampMs = Number(message.timestampMs);
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return false;
  if (isDeletedText(text)) return false;
  return true;
}

/**
 * The single chat tool. It reads only the live WhatsApp snapshot supplied by
 * the bridge for this turn. No chat content is stored in D1.
 */
export const AGENT_TOOLS: GeminiFunctionDeclaration[] = [
  {
    name: 'get_chat',
    description:
      'Read the current WhatsApp chat from the live bridge snapshot. Returns chat type, title, participants, and messages with day names, sender names, and flags for assistant replies and AI prompts. Use query to search text, before_ms to page backwards, and call it again for more context. The snapshot is bounded to what WhatsApp/the bridge currently retains.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional case-insensitive text to search for in this chat. Leave empty for recent messages.',
        },
        before_ms: {
          type: 'integer',
          description: 'Return messages older than this Unix millisecond timestamp. Use next_before_ms from a previous get_chat call to page back.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of messages to return (1-50). Default 20.',
        },
      },
      required: [],
    },
  },
  {
    name: 'search_web',
    description: 'Search the public web with DuckDuckGo. Use for current facts, links, prices, or anything not present in this chat.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query.' },
      },
      required: ['query'],
    },
  },
];

function intArg(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

function stringArg(value: unknown, max = 128): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function toAgentMessage(
  message: LiveChatMessage & { text: string; timestampMs: number },
  scope: ChatScope,
  timezone: string,
): ChatMessageForAgent {
  const fromMe = Boolean(message.fromMe);
  const isAssistant = message.isBot === true || message.isAssistant === true || message.senderName === 'Assistant';
  const text = isAssistant ? normalizeReplyText(message.text) : message.text;
  const selfName = displayName(scope.labels?.sender) || 'The account owner';
  return {
    id: String(message.messageId ?? ''),
    ...describeTimestamp(message.timestampMs, timezone),
    sender: isAssistant ? 'Assistant' : fromMe ? selfName : displayName(message.senderName) ?? (scope.isGroup ? 'Unnamed participant' : 'Other participant'),
    fromMe,
    role: isAssistant ? 'assistant' : 'user',
    triggeredAi: !isAssistant && AI_TRIGGER_PATTERN.test(text.trim()),
    aiPrompt: !isAssistant && AI_TRIGGER_PATTERN.test(text.trim()),
    type: 'text',
    text: truncateChars(text, MAX_MESSAGE_CHARS),
  };
}

export async function getChatTool(
  env: Env,
  scope: ChatScope,
  live: LiveChatContext,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  const timezone = assistantTimezone(env);
  const query = stringArg(args.query, 120).toLowerCase();
  const beforeMs = intArg(args.before_ms, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = intArg(args.limit, 20, 1, 50);

  const usable = live.messages
    .filter(isUsableMessage)
    .filter((message) => (beforeMs > 0 ? message.timestampMs < beforeMs : true))
    .filter((message) => (query ? message.text.toLowerCase().includes(query) : true))
    .sort((a, b) => a.timestampMs - b.timestampMs);

  const page = usable.slice(-limit);
  const nextBeforeMs = usable.length > page.length ? page[0]?.timestampMs ?? null : null;
  const messages = page.map((message) => toAgentMessage(message, scope, timezone));

  const participants = [...new Set(
    live.messages
      .filter((message) => !message.fromMe && message.senderName && message.senderName !== 'Assistant')
      .map((message) => displayName(message.senderName))
      .filter((name): name is string => Boolean(name) && (!scope.isGroup || name !== scope.labels?.chat)),
  )].slice(0, 25);
  const mentioned = (scope.labels?.mentioned ?? []).filter((name) => typeof name === 'string' && name.trim()).slice(0, 10);
  const now = describeTimestamp(scope.nowMs, timezone);

  return {
    ok: true,
    result: {
      chat: {
        title: displayName(scope.labels?.chat) || null,
        type: scope.isGroup ? 'group' : 'direct',
        titleIsLabelNotPerson: true,
        participants,
        mentioned,
      },
      now,
      timezone,
      source: live.source,
      live_message_count: usable.length,
      messages,
      ...(nextBeforeMs ? { next_before_ms: nextBeforeMs } : {}),
      ...(usable.length === 0
        ? { note: 'The live WhatsApp snapshot for this chat is empty. It is not stored in D1.' }
        : {}),
    },
  };
}

export async function runAgentTool(
  env: Env,
  scope: ChatScope,
  live: LiveChatContext,
  name: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult> {
  if (name === 'get_chat') return getChatTool(env, scope, live, args);
  if (name === 'search_web') {
    const query = stringArg(args.query, 200);
    if (!query) return { ok: false, result: {}, error: 'A non-empty query is required.' };
    const lookup = await searchWeb(query, { maxResults: 3, maxResponseBytes: 96 * 1024 });
    if (!lookup.results.length) {
      return { ok: true, result: { query, results: [], note: lookup.ok ? 'No usable results.' : 'Web search is temporarily unavailable.' } };
    }
    return {
      ok: true,
      result: {
        query,
        results: lookup.results.map((entry) => ({
          title: truncateChars(entry.title, 120),
          url: entry.url,
          snippet: truncateChars(entry.snippet, 400),
        })),
      },
    };
  }
  return { ok: false, result: {}, error: `Unknown tool: ${name}` };
}

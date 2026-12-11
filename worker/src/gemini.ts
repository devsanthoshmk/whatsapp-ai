import type { Env } from './types';

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface GeminiFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

export interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown> };
  /**
   * Gemini 3 emits an opaque signature alongside each function call. It must
   * be echoed back verbatim on the next turn or the API rejects the request
   * with INVALID_ARGUMENT ("missing a thought_signature").
   */
  thoughtSignature?: string;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiResult {
  text: string;
  functionCalls: GeminiFunctionCall[];
  /** Model parts exactly as returned, including thoughtSignature, for replay. */
  rawParts: GeminiPart[];
  finishReason: string;
  usage?: { promptTokens?: number; candidateTokens?: number; totalTokens?: number };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        functionCall?: { name?: string; args?: unknown; id?: string };
        thoughtSignature?: string;
      }>;
    };
    finishReason?: string;
  }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
  error?: { code?: number; status?: string; message?: string };
}

export function geminiModel(env: Env): string {
  return env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
}

/**
 * Minimal, edge-safe Gemini client. Uses the public Generative Language REST
 * API so the Worker stays dependency-free and bundle-size friendly.
 */
export async function generateGemini(
  env: Env,
  request: {
    system: string;
    contents: GeminiContent[];
    tools?: GeminiFunctionDeclaration[];
    maxOutputTokens?: number;
    temperature?: number;
    timeoutMs?: number;
  },
): Promise<GeminiResult> {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured.');

  const fetcher = env.GEMINI_FETCH ?? fetch;
  const model = geminiModel(env);
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: request.system }] },
    contents: request.contents,
    generationConfig: {
      maxOutputTokens: request.maxOutputTokens ?? 700,
      temperature: request.temperature ?? 0.9,
    },
  };
  if (request.tools?.length) {
    body.tools = [{ functionDeclarations: request.tools }];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }

  let response: Response;
  try {
    response = await fetcher(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(request.timeoutMs ?? 25_000),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'failed';
    throw new Error(`Gemini request ${reason}.`);
  }

  const payload = (await response.json().catch(() => null)) as GeminiResponse | null;
  if (!response.ok) {
    const status = payload?.error?.status ?? String(response.status);
    const detail = payload?.error?.message ? `: ${payload.error.message.slice(0, 300)}` : '';
    throw new Error(`Gemini HTTP ${status}${detail}`);
  }
  if (payload?.error) throw new Error(`Gemini error ${payload.error.status ?? 'unknown'}.`);

  const candidate = payload?.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const text = parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('').trim();
  const rawParts: GeminiPart[] = parts.map((part) => {
    const mapped: GeminiPart = {};
    if (typeof part.text === 'string') mapped.text = part.text;
    if (part.functionCall?.name) {
      mapped.functionCall = {
        name: part.functionCall.name,
        args: part.functionCall.args && typeof part.functionCall.args === 'object'
          ? (part.functionCall.args as Record<string, unknown>)
          : {},
        ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
      };
    }
    if (part.thoughtSignature) mapped.thoughtSignature = part.thoughtSignature;
    return mapped;
  });
  const functionCalls = parts
    .filter((part) => part.functionCall?.name)
    .map((part) => ({
      name: String(part.functionCall?.name),
      args: part.functionCall?.args && typeof part.functionCall.args === 'object'
        ? (part.functionCall.args as Record<string, unknown>)
        : {},
    }));

  return {
    text,
    functionCalls,
    rawParts,
    finishReason: candidate?.finishReason ?? 'STOP',
    usage: payload?.usageMetadata
      ? {
          promptTokens: payload.usageMetadata.promptTokenCount,
          candidateTokens: payload.usageMetadata.candidatesTokenCount,
          totalTokens: payload.usageMetadata.totalTokenCount,
        }
      : undefined,
  };
}

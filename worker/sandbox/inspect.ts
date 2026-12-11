import { extractToolCalls } from '../src/assistant-tools';
import type { AssistantToolTrace } from '../src/types';

export type ModelTrace = {
  kind: 'model';
  model: string;
  request: Record<string, unknown>;
  durationMs: number;
  response?: ReturnType<typeof summarizeResponse>;
  error?: string;
};

export type TraceEvent = ModelTrace | ({ kind: 'tool' } & AssistantToolTrace) | {
  kind: 'bridge';
  step: string;
  status: number;
  decision?: string;
  errorCode?: string;
  tone?: string;
  neuronsUsed?: number;
  durationMs: number;
};

export function summarizeResponse(result: unknown) {
  const gemini = result as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string; functionCall?: { name?: string; args?: unknown } }> };
      finishReason?: string;
    }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
  } | null;
  if (Array.isArray(gemini?.candidates)) {
    const candidate = gemini.candidates[0];
    const parts = candidate?.content?.parts ?? [];
    return {
      content: parts.map((part) => part.text ?? '').join('').trim(),
      finishReason: candidate?.finishReason,
      usage: gemini.usageMetadata,
      toolCalls: parts
        .filter((part) => part.functionCall?.name)
        .map((part) => ({ name: String(part.functionCall?.name), arguments: part.functionCall?.args ?? {} })),
    };
  }
  const output = result as {
    response?: unknown; text?: unknown; usage?: unknown; finish_reason?: unknown;
    reasoning_summary?: unknown; thinking_tokens?: number;
    choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; reasoning_summary?: unknown } }>;
  } | null;
  const choice = output?.choices?.[0];
  return {
    content: choice?.message?.content ?? output?.response ?? output?.text,
    finishReason: choice?.finish_reason ?? output?.finish_reason,
    usage: output?.usage,
    thinkingTokens: output?.thinking_tokens,
    reasoningSummary: choice?.message?.reasoning_summary ?? output?.reasoning_summary,
    toolCalls: extractToolCalls(result),
  };
}

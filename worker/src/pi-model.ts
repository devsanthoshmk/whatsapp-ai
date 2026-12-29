import type { AssistantMessage, JsonObject, ToolCall, TranscriptContext } from '@earendil-works/pi-ai'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { MAX_OUTPUT_TOKENS } from './ai.ts'
import { AI_TIMEOUT_MS } from './config.ts'
import { PI_MODEL } from './pi-contract.ts'
import { MAX_EXECUTE_OPS, MAX_EXECUTE_PLAN_BYTES } from './pi-execute.ts'
import type { AiBinding } from './types.ts'

/** Bounded serialized model request: prompts, reference data, skill context and tool schemas. */
export const MAX_MODEL_REQUEST_BYTES = 12_288

function text(content: string | readonly { type: string; text?: string }[]): string {
  return typeof content === 'string' ? content :
    content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

function functionCall(call: ToolCall) {
  return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }
}

/**
 * Reject provider control-token markup that leaked into an ordinary text answer. Granite
 * can emit its raw `<|tool_call>...<tool_call|>` syntax as content instead of a tool call;
 * that markup must fail the stage rather than become a WhatsApp reply.
 */
export function hasModelControlMarkup(text: string): boolean {
  return /<\s*\|?\s*(?:tool_(?:call|response)|start_of_turn|end_of_turn)\b|\b(?:tool_(?:call|response)|start_of_turn|end_of_turn)\s*\|?\s*>/i.test(text)
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function validToolArguments(name: string, args: Record<string, unknown>): boolean {
  const keys = Object.keys(args)
  if (name === 'load_skill') {
    return keys.length === 1 && keys[0] === 'name' && typeof args.name === 'string' &&
      args.name.length >= 1 && args.name.length <= 64
  }
  if (name === 'execute') {
    if (keys.length !== 1 || keys[0] !== 'ops' || !Array.isArray(args.ops)) return false
    if (args.ops.length < 1 || args.ops.length > MAX_EXECUTE_OPS) return false
    if (new TextEncoder().encode(JSON.stringify(args)).length > MAX_EXECUTE_PLAN_BYTES) return false
    return args.ops.every(op => {
      const entry = record(op)
      return entry !== undefined && typeof entry.id === 'string' && typeof entry.tool === 'string' &&
        Object.keys(entry).every(key => ['id', 'tool', 'args', 'refs'].includes(key))
    })
  }
  return false
}

export function preparePiModel(
  context: Pick<TranscriptContext, 'messages'>, instructions: string, allowed: readonly string[], request: string, reference?: object,
) {
  const results = context.messages.filter(message => message.role === 'toolResult')
  const publicResults = context.messages.some(message => message.role === 'assistant' &&
    message.content.some(block => block.type === 'toolCall' && block.name === 'execute' &&
      Array.isArray(block.arguments.ops) &&
      block.arguments.ops.some(op => {
        const tool = record(op)?.tool
        return tool === 'public.search' || tool === 'public.read'
      }) && results.some(result => result.toolCallId === block.id)))
  if (publicResults) {
    allowed = []
    instructions += ' Answer the original request now from the tool results supplied as reference data. Cite the URL of any public source you use.'
    reference = {
      ...reference,
      toolResults: results.map(result => text(result.content)),
    }
  }
  const tools = getCurrentTools(context.messages).filter(tool => allowed.includes(tool.name)).map(tool => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))
  if (tools.length !== allowed.length) throw new Error('pi_tools_mismatch')
  const userContent = reference ? JSON.stringify({ request, reference }) : request
  const messages: object[] = [{ role: 'system', content: instructions }]
  for (const message of context.messages) {
    if (message.role === 'user') {
      messages.push({ role: 'user', content: userContent })
    }
    if (publicResults) continue
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'toolCall').map(functionCall)
      messages.push({ role: 'assistant', content: text(message.content), ...(calls.length && { tool_calls: calls }) })
    }
    if (message.role === 'toolResult') {
      messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: text(message.content) })
    }
  }
  return { instructions, request, reference, userContent, messages, tools, hasToolTranscript: results.length > 0 && !publicResults }
}

export type PreparedPiModel = ReturnType<typeof preparePiModel>

export async function runPiModel(
  binding: AiBinding, prepared: PreparedPiModel, reserve: (neurons: number) => Promise<void>,
): Promise<AssistantMessage['content']> {
  const { messages, tools } = prepared
  const body = {
    messages, max_completion_tokens: MAX_OUTPUT_TOKENS, store: false, temperature: 0.4,
    chat_template_kwargs: { enable_thinking: false },
    ...(tools.length && { tools, tool_choice: 'auto', parallel_tool_calls: false }),
  }
  const bytes = new TextEncoder().encode(JSON.stringify(body)).length
  if (bytes > MAX_MODEL_REQUEST_BYTES) {
    throw new Error('pi_prompt_rejected')
  }
  await reserve(gemmaNeurons(bytes))
  return runCompletion(binding, body, tools)
}

// Budget one input token per serialized byte plus model-side chat template overhead.
function gemmaNeurons(bytes: number): number {
  return Math.ceil(((bytes + 1_024) * 9_091 + MAX_OUTPUT_TOKENS * 27_273) / 1_000_000)
}

async function runCompletion(
  binding: AiBinding, body: object, tools: readonly { function: { name: string } }[],
): Promise<AssistantMessage['content']> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('pi_model_timeout')), AI_TIMEOUT_MS)
    })
    const result = record(await Promise.race([binding.run(PI_MODEL, body), timeout]))
    const choice = Array.isArray(result?.choices) ? record(result.choices[0]) : undefined
    const message = record(choice?.message)
    const calls = message?.tool_calls
    if (Array.isArray(calls) && calls.length) {
      if (calls.length !== 1) throw new Error('pi_tool_call_rejected')
      const call = record(calls[0])
      const fn = record(call?.function)
      const declaration = tools.find(tool => tool.function.name === fn?.name)
      if (call?.type !== 'function' || typeof call.id !== 'string' || !/^[\w-]{1,96}$/.test(call.id) ||
        !declaration || typeof fn?.arguments !== 'string' ||
        fn.arguments.length > MAX_EXECUTE_PLAN_BYTES + 256) {
        throw new Error('pi_tool_call_rejected')
      }
      const args = record(JSON.parse(fn.arguments))
      if (!args || !validToolArguments(declaration.function.name, args)) {
        throw new Error('pi_tool_call_rejected')
      }
      return [{ type: 'toolCall', id: call.id, name: declaration.function.name, arguments: args as JsonObject }]
    }
    const answer = message?.content ?? choice?.text ?? result?.response
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 16_000 ||
      hasModelControlMarkup(answer)) throw new Error('pi_invalid_model_output')
    return [{ type: 'text', text: answer }]
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

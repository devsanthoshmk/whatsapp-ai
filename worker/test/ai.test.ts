import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AiCallError, MAX_OUTPUT_TOKENS, buildPrompt, createAiRunner, estimateNeurons,
} from '../src/ai.ts'
import type { AiBinding } from '../src/types.ts'

function binding(response: unknown): AiBinding & { calls: unknown[] } {
  const calls: unknown[] = []
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input })
      return response
    },
  }
}

test('estimates neurons from the published granite rates', () => {
  assert.equal(estimateNeurons(0, 0), 1)
  assert.equal(estimateNeurons(1_000, 100), 3)
  assert.equal(estimateNeurons(1_000_000, 0), 1542)
  assert.equal(estimateNeurons(0, 1_000_000), 10158)
})

test('builds a bounded two-message prompt and refuses empty text', () => {
  assert.equal(buildPrompt('   '), null)
  const prompt = buildPrompt('  hello  ')
  assert.ok(prompt)
  assert.equal(prompt.messages.length, 2)
  assert.equal(prompt.messages[0]?.role, 'system')
  assert.equal(prompt.messages[1]?.content, 'hello')
  assert.equal(prompt.chars, (prompt.messages[0]?.content.length ?? 0) + 5)
  const capped = buildPrompt('x'.repeat(5000))
  assert.ok(capped)
  assert.equal(capped.messages[1]?.content.length, 2000)
})

test('one model call returns text and measured usage', async () => {
  const ai = binding({
    response: 'Hi there.',
    usage: { prompt_tokens: 20, completion_tokens: 3 },
  })
  const runner = createAiRunner(ai, 100)
  const result = await runner.run({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hello' }],
    promptChars: 5,
  })
  assert.deepEqual(result, {
    text: 'Hi there.',
    inputTokens: 20,
    outputTokens: 3,
    neurons: 1,
  })
  assert.equal(ai.calls.length, 1)
  const call = ai.calls[0] as { model: string; input: Record<string, unknown> }
  assert.equal(call.model, 'test-model')
  assert.equal(call.input.max_tokens, MAX_OUTPUT_TOKENS)
  assert.equal(call.input.temperature, 0.4)
  assert.ok(!('tools' in call.input))
})

test('accepts the OpenAI-style chat completion body and its measured neurons', async () => {
  const ai = binding({
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from granite.' } }],
    usage: { prompt_tokens: 20, completion_tokens: 4, neurons: 0.19 },
  })
  const runner = createAiRunner(ai, 100)
  const result = await runner.run({
    model: 'test-model',
    messages: [{ role: 'user', content: 'hello' }],
    promptChars: 5,
  })
  assert.deepEqual(result, {
    text: 'Hello from granite.',
    inputTokens: 20,
    outputTokens: 4,
    neurons: 1,
  })
})

test('missing usage falls back to a character estimate', async () => {
  const runner = createAiRunner(binding({ response: 'y'.repeat(40) }), 100)
  const result = await runner.run({
    model: 'test-model',
    messages: [{ role: 'user', content: 'x'.repeat(200) }],
    promptChars: 200,
  })
  assert.equal(result.inputTokens, 50)
  assert.equal(result.outputTokens, 10)
  assert.equal(result.neurons, 1)
})

test('an empty, malformed or oversized response is a model failure', async () => {
  for (const response of [
    null,
    {},
    { response: '   ' },
    { response: 42 },
    { response: 'x'.repeat(16_001) },
    { choices: [] },
    { choices: [{ message: { content: 42 } }] },
  ]) {
    const runner = createAiRunner(binding(response), 100)
    await assert.rejects(
      runner.run({ model: 'm', messages: [], promptChars: 1 }),
      (error: unknown) => error instanceof AiCallError && error.code === 'ai_failed',
    )
  }
})

test('a rejected binding call is a model failure, not an unhandled rejection', async () => {
  const runner = createAiRunner({
    async run() {
      throw new Error('binding exploded with private text')
    },
  }, 100)
  await assert.rejects(
    runner.run({ model: 'm', messages: [], promptChars: 1 }),
    (error: unknown) => error instanceof AiCallError && error.code === 'ai_failed',
  )
})

test('a model call past the timeout yields ai_timeout', async () => {
  const runner = createAiRunner({ run: () => new Promise(() => {}) }, 15)
  await assert.rejects(
    runner.run({ model: 'm', messages: [], promptChars: 1 }),
    (error: unknown) => error instanceof AiCallError && error.code === 'ai_timeout',
  )
})

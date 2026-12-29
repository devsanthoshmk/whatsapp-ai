import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { MAX_DELIVERY_ATTEMPTS, consumeMessages } from './consumer.ts'
import type { QueueMessage, ReceiptWriter, WorkHandoff } from './consumer.ts'
import type { HandoffEnvelope } from './handoff.ts'
import type { ReceiptInput, RecordResult } from './receipts.ts'
import { capturingLogger, encode, envelope, receivedEvents } from './test-support.ts'

function queueMessage(raw: Uint8Array<ArrayBuffer>, attempts: number) {
  const dispositions: ('ack' | 'retry')[] = []
  const delays: (number | undefined)[] = []
  const message: QueueMessage = {
    body: raw,
    attempts,
    ack: () => dispositions.push('ack'),
    retry: options => {
      dispositions.push('retry')
      delays.push(options?.delaySeconds)
    },
  }
  return { message, dispositions, delays }
}

function memoryReceipts(
  decide?: (input: ReceiptInput, call: number) => RecordResult | Error | undefined,
): ReceiptWriter & { rows: Map<string, ReceiptInput>; calls: number } {
  const rows = new Map<string, ReceiptInput>()
  const receipts = {
    rows,
    calls: 0,
    async record(input: ReceiptInput) {
      receipts.calls++
      const decided = decide?.(input, receipts.calls)
      if (decided instanceof Error) throw decided
      if (decided) return decided
      const existing = rows.get(input.id)
      if (!existing) {
        rows.set(input.id, input)
        return 'recorded' as const
      }
      return existing.digest === input.digest ? 'duplicate' as const : 'conflict' as const
    },
  }
  return receipts
}

function validBody(event: keyof typeof receivedEvents = 'upsert') {
  const fixture = receivedEvents[event]
  return encode(envelope(fixture.event, fixture.data))
}

test('records one receipt per supported event and acknowledges only then', async () => {
  for (const fixture of Object.values(receivedEvents)) {
    const { message, dispositions } = queueMessage(
      encode(envelope(fixture.event, fixture.data)), 1,
    )
    const receipts = memoryReceipts()
    const { logger, lines } = capturingLogger()
    await consumeMessages([message], receipts, undefined, logger)
    assert.deepEqual(dispositions, ['ack'], fixture.event)
    assert.equal(receipts.rows.size, 1)
    assert.deepEqual(lines.map(line => ({ at: line.at, ...line.fields })), [
      { at: 'event_delivered', name: fixture.event, items: fixture.items },
    ])
  }
})

test('acknowledges a duplicate delivery without changing the receipt', async () => {
  const raw = validBody()
  const receipts = memoryReceipts()
  const first = queueMessage(raw, 1)
  await consumeMessages([first.message], receipts)
  const second = queueMessage(new Uint8Array(raw), 2)
  const { logger, lines } = capturingLogger()
  await consumeMessages([second.message], receipts, undefined, logger)
  assert.deepEqual(first.dispositions, ['ack'])
  assert.deepEqual(second.dispositions, ['ack'])
  assert.equal(receipts.rows.size, 1)
  assert.deepEqual(lines.map(line => line.at), ['event_duplicate'])
})

test('retries a conflicting body and reports exhaustion on the final attempt', async () => {
  const raw = validBody('reaction')
  const receipts = memoryReceipts(() => 'conflict')
  const { logger, lines } = capturingLogger()
  for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
    const { message, dispositions } = queueMessage(raw, attempt)
    await consumeMessages([message], receipts, undefined, logger)
    assert.deepEqual(dispositions, ['retry'], `attempt ${attempt}`)
  }
  assert.deepEqual(lines.map(line => line.at), [
    'event_conflict', 'event_conflict', 'event_conflict', 'event_conflict',
    'event_retry_exhausted',
  ])
  assert.equal(lines.at(-1)?.fields.attempt, MAX_DELIVERY_ATTEMPTS)
  assert.equal(receipts.rows.size, 0)
})

test('retries receipt write failures without losing the message', async () => {
  const receipts = memoryReceipts(() => new Error('synthetic durable object failure'))
  const { logger, lines } = capturingLogger()
  for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
    const { message, dispositions } = queueMessage(validBody('update'), attempt)
    await consumeMessages([message], receipts, undefined, logger)
    assert.deepEqual(dispositions, ['retry'])
  }
  assert.deepEqual(lines.map(line => line.at), [
    'receipt_failed', 'receipt_failed', 'receipt_failed', 'receipt_failed',
    'event_retry_exhausted',
  ])
})

test('retries malformed signed bodies instead of doing downstream work', async () => {
  const raw = encode({ version: 1, id: 'x', event: 'messages.upsert', receivedAt: 1, data: {} })
  const receipts = memoryReceipts()
  const { logger, lines } = capturingLogger()
  for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
    const { message, dispositions } = queueMessage(raw, attempt)
    await consumeMessages([message], receipts, undefined, logger)
    assert.deepEqual(dispositions, ['retry'])
  }
  assert.equal(receipts.calls, 0)
  assert.deepEqual(lines.filter(line => line.at === 'queue_message_invalid')
    .map(line => line.fields.code), Array(MAX_DELIVERY_ATTEMPTS).fill('invalid_envelope'))
  assert.equal(lines.at(-1)?.at, 'event_retry_exhausted')
})

test('keeps batch members independent', async () => {
  const receipts = memoryReceipts(input =>
    input.event === 'messages.upsert' ? 'conflict' : undefined)
  const conflict = queueMessage(validBody('upsert'), 1)
  const good = queueMessage(validBody('deleteAll'), 1)
  const broken = queueMessage(new Uint8Array([0xff]), 1)
  await consumeMessages([conflict.message, good.message, broken.message], receipts)
  assert.deepEqual(conflict.dispositions, ['retry'])
  assert.deepEqual(good.dispositions, ['ack'])
  assert.deepEqual(broken.dispositions, ['retry'])
  assert.equal(receipts.rows.size, 1)
})

test('a second consumer run over the same store treats redelivery as a duplicate', async () => {
  const raw = validBody('receipt')
  const receipts = memoryReceipts()
  const original = queueMessage(raw, 1)
  await consumeMessages([original.message], receipts)
  assert.deepEqual(original.dispositions, ['ack'])

  // Simulates a restart: the in-memory store stands in for the durable object's SQLite.
  const redelivered = queueMessage(new Uint8Array(raw), 1)
  const { logger, lines } = capturingLogger()
  await consumeMessages([redelivered.message], receipts, undefined, logger)
  assert.deepEqual(redelivered.dispositions, ['ack'])
  assert.deepEqual(lines.map(line => line.at), ['event_duplicate'])
})

test('the final attempt matches the configured max_retries', () => {
  for (const config of ['wrangler.toml', 'wrangler.harness.toml', 'wrangler.live.toml']) {
    const toml = readFileSync(new URL(config, import.meta.url), 'utf8')
    const retries = /^\s*max_retries\s*=\s*(\d+)\s*$/m.exec(toml)?.[1]
    assert.ok(retries, config)
    assert.equal(MAX_DELIVERY_ATTEMPTS, Number(retries) + 1, config)
  }
})

test('hands the normalized envelope to WORK after the receipt and acks only on success', async () => {
  const raw = validBody('upsert')
  const expectedId = (JSON.parse(new TextDecoder().decode(raw)) as { id: string }).id
  const receipts = memoryReceipts()
  const calls: HandoffEnvelope[] = []
  const work: WorkHandoff = {
    async handoff(input) {
      calls.push(input)
      return { ok: true, status: 200, jobs: 2 }
    },
  }
  const { message, dispositions } = queueMessage(raw, 1)
  const { logger, lines } = capturingLogger()
  await consumeMessages([message], receipts, work, logger)

  assert.deepEqual(dispositions, ['ack'])
  assert.equal(receipts.rows.size, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.envelopeId, expectedId)
  assert.equal(calls[0]?.sessionId, 'synthetic-test-session')
  assert.equal(calls[0]?.itemCount, 2)
  assert.equal(calls[0]?.items.length, 2)
  assert.deepEqual(lines.map(line => ({ at: line.at, ...line.fields })), [
    { at: 'event_delivered', name: 'messages.upsert', items: 2, jobs: 2 },
  ])
})

test('retries a failed WORK handoff without losing the durable receipt', async () => {
  const raw = validBody('upsert')
  const receipts = memoryReceipts()
  let calls = 0
  const work: WorkHandoff = {
    async handoff() {
      calls++
      return { ok: false, status: 503, code: 'work_unavailable', jobs: 0 }
    },
  }
  const { logger, lines } = capturingLogger()
  for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
    const { message, dispositions } = queueMessage(raw, attempt)
    await consumeMessages([message], receipts, work, logger)
    assert.deepEqual(dispositions, ['retry'], `attempt ${attempt}`)
  }
  assert.equal(calls, MAX_DELIVERY_ATTEMPTS)
  assert.equal(receipts.rows.size, 1)
  assert.deepEqual(lines.filter(line => line.at === 'work_handoff_failed')
    .map(line => line.fields.status), Array(MAX_DELIVERY_ATTEMPTS).fill(503))
  assert.equal(lines.at(-1)?.at, 'event_retry_exhausted')
})

test('a work_incomplete handoff asks for a delayed retry', async () => {
  const raw = validBody('upsert')
  const receipts = memoryReceipts()
  const work: WorkHandoff = {
    async handoff() {
      return {
        ok: false, status: 200, code: 'work_incomplete', jobs: 0, retryAfterSeconds: 30,
      }
    },
  }
  const { message, dispositions, delays } = queueMessage(raw, 1)
  const { logger, lines } = capturingLogger()
  await consumeMessages([message], receipts, work, logger)

  assert.deepEqual(dispositions, ['retry'])
  assert.deepEqual(delays, [30])
  assert.equal(receipts.rows.size, 1)
  assert.deepEqual(lines.map(line => ({ at: line.at, ...line.fields })), [{
    at: 'work_handoff_failed', status: 200, code: 'work_incomplete', attempt: 1,
  }])
})

test('a failed chunk does not strand the remaining chunks', async () => {
  const raw = encode(envelope('messages.upsert', {
    type: 'notify',
    messages: Array.from({ length: 6 }, (_, index) => ({
      key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'chunk-' + index },
    })),
  }))
  const receipts = memoryReceipts()
  const calls: number[] = []
  const work: WorkHandoff = {
    async handoff(input) {
      calls.push(input.items.length)
      return input.items.length === 5
        ? { ok: false, status: 503, code: 'work_unreachable', jobs: 0 }
        : { ok: true, status: 200, jobs: input.items.length }
    },
  }
  const { message, dispositions } = queueMessage(raw, 1)
  const { logger, lines } = capturingLogger()
  await consumeMessages([message], receipts, work, logger)

  assert.deepEqual(dispositions, ['retry'])
  assert.deepEqual(calls, [5, 1])
  assert.equal(receipts.rows.size, 1)
  assert.deepEqual(lines.map(line => ({ at: line.at, ...line.fields })), [{
    at: 'work_handoff_failed', status: 503, code: 'work_unreachable', attempt: 1,
  }])
})

test('the logged failure follows the longest resource retry delay across chunks', async () => {
  const raw = encode(envelope('messages.upsert', {
    type: 'notify',
    messages: Array.from({ length: 6 }, (_, index) => ({
      key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'delay-' + index },
    })),
  }))
  const receipts = memoryReceipts()
  const work: WorkHandoff = {
    async handoff(input) {
      return input.items.length === 5
        ? {
            ok: false, status: 200, code: 'work_incomplete', jobs: 0,
            retryAfterSeconds: 30,
          }
        : {
            ok: false, status: 429, code: 'pi_resource_budget', jobs: 0,
            retryAfterSeconds: 3600,
          }
    },
  }
  const { message, dispositions, delays } = queueMessage(raw, 1)
  const { logger, lines } = capturingLogger()
  await consumeMessages([message], receipts, work, logger)

  assert.deepEqual(dispositions, ['retry'])
  assert.deepEqual(delays, [3600])
  assert.deepEqual(lines.map(line => ({ at: line.at, ...line.fields })), [{
    at: 'work_handoff_failed', status: 429, code: 'pi_resource_budget', attempt: 1,
  }])
})

test('a duplicate receipt still hands off, so a crash after the receipt recovers', async () => {
  const raw = validBody('upsert')
  const receipts = memoryReceipts()
  const calls: HandoffEnvelope[] = []
  const work: WorkHandoff = {
    async handoff(input) {
      calls.push(input)
      return { ok: true, status: 200, jobs: 1 }
    },
  }
  const first = queueMessage(raw, 1)
  await consumeMessages([first.message], receipts, work)
  assert.deepEqual(first.dispositions, ['ack'])

  const second = queueMessage(new Uint8Array(raw), 1)
  const { logger, lines } = capturingLogger()
  await consumeMessages([second.message], receipts, work, logger)
  assert.deepEqual(second.dispositions, ['ack'])
  assert.equal(calls.length, 2)
  assert.deepEqual(lines.map(line => line.at), ['event_duplicate'])
  assert.equal(lines[0]?.fields.jobs, 1)
})

test('does not call WORK when the binding is absent', async () => {
  const receipts = memoryReceipts()
  const { message, dispositions } = queueMessage(validBody('reaction'), 1)
  await consumeMessages([message], receipts)
  assert.deepEqual(dispositions, ['ack'])
  assert.equal(receipts.rows.size, 1)
})

import assert from 'node:assert/strict'
import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { cases } from './harness-fixtures.ts'
import type { Observation, Scenario } from './harness-fixtures.ts'

interface Status {
  observations: Observation[]
  receipt: boolean
}

const target = process.argv[2]
const webhookKey = process.env.WEBHOOK_KEY ?? ''
const token = process.env.HARNESS_TOKEN ?? ''
assert.ok(target, 'Provide a base URL')
assert.ok(/^[0-9a-f]{64}$/.test(webhookKey) && /^[0-9a-f]{64}$/.test(token),
  'Set WEBHOOK_KEY and HARNESS_TOKEN to 64 lowercase hex characters each')
const base = new URL(target)
assert.ok(base.protocol === 'https:' ||
  (base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)),
'Use HTTPS or local loopback')

const timeoutSeconds = Number(process.env.HARNESS_TIMEOUT_SECONDS ?? 120)
assert.ok(Number.isInteger(timeoutSeconds) && timeoutSeconds >= 10 && timeoutSeconds <= 600,
  'HARNESS_TIMEOUT_SECONDS must be an integer between 10 and 600')

function fixture(scenario: Scenario) {
  const id = randomUUID()
  const body = JSON.stringify({
    version: 1,
    id,
    event: 'messages.upsert',
    receivedAt: Date.now(),
    sessionId: 'synthetic-queue-harness',
    simulatedQueueFault: scenario,
    data: {
      type: 'notify',
      messages: Array.from({ length: randomInt(1, 5) }, () => ({
        key: { id: `synthetic-${randomUUID()}` },
      })),
    },
  })
  return { id, body }
}

function post(
  event: ReturnType<typeof fixture>,
  { badSignature = false, authorization = token } = {},
): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', webhookKey).update(`v1.${timestamp}.${event.id}.${event.body}`).digest('hex')
  return fetch(new URL('/events', base), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${authorization}`,
      'content-type': 'application/json',
      'x-bridge-timestamp': timestamp,
      'x-bridge-event-id': event.id,
      'x-bridge-signature': badSignature ? '0'.repeat(64) : signature,
    },
    body: event.body,
  })
}

async function status(id: string): Promise<Status> {
  const response = await fetch(new URL(`/__harness/status/${id}`, base), {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}` },
  })
  assert.equal(response.status, 200, 'Status endpoint')
  return await response.json() as Status
}

function complete(scenario: Scenario, state: Status): boolean {
  const dispositions = state.observations.map(entry => entry.disposition)
  const fault = cases[scenario]
  if ('recover' in fault && !fault.recover) return dispositions.includes('dead-letter')
  return dispositions.filter(disposition => disposition === 'ack').length >= (scenario === 'success' ? 2 : 1)
}

function verify(scenario: Scenario, state: Status): void {
  const fault = cases[scenario]
  const retries = state.observations.filter(entry => entry.disposition === 'retry')
  if ('recover' in fault && !fault.recover) {
    assert.equal(state.receipt, false, `${scenario}: no success receipt`)
    assert.deepEqual(retries.map(entry => entry.attempt), [1, 2, 3, 4], `${scenario}: bounded delivery attempts`)
    assert.ok(retries.every(entry => entry.status === fault.status), `${scenario}: simulated status`)
    assert.equal(state.observations.filter(entry => entry.disposition === 'dead-letter').length, 1)
  } else {
    assert.ok(state.receipt, `${scenario}: success receipt`)
    if ('status' in fault) {
      assert.deepEqual(retries, [{ attempt: 1, disposition: 'retry', status: fault.status }])
      assert.ok(state.observations.some(entry => entry.attempt === 2 && entry.disposition === 'ack'))
    }
    if (scenario === 'incomplete-after-effect') {
      assert.deepEqual(state.observations, [
        { attempt: 1, disposition: 'incomplete' },
        { attempt: 2, disposition: 'ack' },
      ])
    }
  }
}

async function run(scenarios: Scenario[]): Promise<void> {
  const pending = new Map(scenarios.map(scenario => [scenario, fixture(scenario)]))
  for (const [scenario, event] of pending) {
    assert.equal((await post(event)).status, 202, `${scenario}: queue acceptance`)
    if (scenario === 'success') assert.equal((await post(event)).status, 202, 'Duplicate queue acceptance')
  }

  const deadline = Date.now() + timeoutSeconds * 1000
  let interval = 250
  const lastSeen = new Map<Scenario, Status>()
  while (pending.size && Date.now() < deadline) {
    for (const [scenario, event] of pending) {
      const state = await status(event.id)
      lastSeen.set(scenario, state)
      if (complete(scenario, state)) {
        verify(scenario, state)
        pending.delete(scenario)
        console.log(`${scenario}: ${JSON.stringify(state)}`)
      }
    }
    if (pending.size) await pause(interval)
    interval = Math.min(interval * 2, 3000)
  }
  assert.equal(pending.size, 0, `Timed out waiting for ${JSON.stringify(
    [...pending.keys()].map(scenario => [scenario, lastSeen.get(scenario)]),
  )}`)
}

const unauthorized = await fetch(new URL(`/__harness/status/${randomUUID()}`, base), {
  redirect: 'error',
  signal: AbortSignal.timeout(10_000),
})
assert.equal(unauthorized.status, 401)
const rejected = fixture('success')
assert.equal((await post(rejected, { authorization: '' })).status, 401)
assert.equal((await post(rejected, { badSignature: true })).status, 401)
assert.deepEqual(await status(rejected.id), { observations: [], receipt: false })
console.log('Unauthorized and tampered webhook requests rejected without a receipt')

const scenarios = Object.keys(cases) as Scenario[]
await run(scenarios.filter(scenario => scenario !== 'incomplete-after-effect'))
// Isolate the thrown batch so its retries cannot change another scenario's attempt count.
await run(['incomplete-after-effect'])

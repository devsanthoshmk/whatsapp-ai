import type { QueueBytes } from './webhook.ts'

export const cases = {
  success: {},
  'http-429': { status: 429, recover: true },
  'http-500': { status: 500, recover: true },
  'http-503': { status: 503, recover: true },
  'http-504': { status: 504, recover: true },
  'resource-exhaustion': { status: 507, recover: true },
  'permanent-400': { status: 400, recover: false },
  'permanent-507': { status: 507, recover: false },
  'incomplete-after-effect': {},
} as const

export type Scenario = keyof typeof cases

export interface Observation {
  attempt: number
  disposition: 'ack' | 'retry' | 'incomplete' | 'dead-letter'
  status?: number
}

export function readScenario(raw: QueueBytes): Scenario | undefined {
  try {
    const input = JSON.parse(new TextDecoder().decode(raw))
    if (typeof input.simulatedQueueFault !== 'string' || !Object.hasOwn(cases, input.simulatedQueueFault)) return
    if (input.sessionId !== 'synthetic-queue-harness' ||
      Object.keys(input).some(key => !['version', 'id', 'event', 'receivedAt', 'sessionId', 'data', 'simulatedQueueFault'].includes(key)) ||
      Object.keys(input.data).some(key => !['type', 'messages'].includes(key)) ||
      input.data.messages.length < 1 || input.data.messages.length > 4 ||
      !input.data.messages.every((message: { key: { id: string } }) =>
        Object.keys(message).length === 1 &&
        Object.keys(message.key).length === 1 &&
        typeof message.key.id === 'string' &&
        /^synthetic-[0-9a-f-]{36}$/.test(message.key.id),
      )) return
    return input.simulatedQueueFault as Scenario
  } catch {
    return
  }
}

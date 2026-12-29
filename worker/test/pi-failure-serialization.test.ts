import assert from 'node:assert/strict'
import { test } from 'node:test'
import { serializePiFailure, type PiFailure } from '../src/pi-failure.ts'

test('Pi diagnostics preserve normal detail and bound oversized Unicode diagnostics', () => {
  const failure: PiFailure = {
    stage: 'model', provider: 'workers-ai', turn: 2, code: 'pi_model_timeout',
    message: 'The inference request timed out.',
  }
  assert.deepEqual(JSON.parse(serializePiFailure(failure)), failure)
  const oversized = serializePiFailure({
    ...failure,
    primary: { provider: 'google-gemma', code: 'pi_google_unavailable', message: '🙂'.repeat(125) },
  })
  assert.ok(Buffer.byteLength(oversized) <= 512)
  assert.deepEqual(JSON.parse(oversized), {
    stage: 'model', provider: 'workers-ai', turn: 2, code: 'pi_model_timeout',
    message: 'The full diagnostic exceeded the storage limit.',
  })
})

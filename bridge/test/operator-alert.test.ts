import type { AnyMessageContent, WASocket } from '@whiskeysockets/baileys'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApi } from '../src/api.js'
import { openStore } from '../src/store.js'

const self = '111111111111@s.whatsapp.net'
const other = '222222222222@s.whatsapp.net'
const alert = '*Chat Assist operator alert*\nTrigger: @AI https://example.invalid/private'
const token = 'test-token'

test('reserved alert text reaches only the current socket’s exact canonical phone JID', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-alert-'))
  const store = openStore(join(directory, 'state.sqlite'), Buffer.alloc(32, 5))
  t.after(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  let socketUser: { id: string } | undefined = { id: '111111111111:2@s.whatsapp.net' }
  const sent: { jid: string; content: AnyMessageContent }[] = []
  const socket = {
    get user() { return socketUser },
    async sendMessage(jid: string, content: AnyMessageContent, options?: { messageId?: string }) {
      sent.push({ jid, content })
      return {
        key: { remoteJid: jid, fromMe: true, id: options?.messageId ?? 'OUTGOING' },
        message: { conversation: 'text' in content ? content.text : alert },
      }
    },
  } as unknown as WASocket
  const api = createApi({ token, store, socket: () => socket, status: () => 'open' })
  let count = 0
  const post = async (name: string, body: unknown, id = `operator-alert-test-${++count}`) => api.request(
    '/v1/operations/messages.' + name, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'idempotency-key': id,
      },
      body: JSON.stringify(body),
    },
  )
  async function denied(response: Response) {
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'operation_not_allowed' })
  }

  for (const jid of [other, '111111111111:2@s.whatsapp.net', '111111111111@lid',
    '111111111111@hosted', '111111111111@g.us']) {
    await denied(await post('text', { jid, text: alert }))
  }
  for (const user of [undefined, { id: '111111111111@lid' }, { id: self + '\n' }, { id: other }]) {
    socketUser = user
    await denied(await post('text', { jid: self, text: alert }))
  }
  assert.deepEqual(sent, [])

  const id = 'operator-alert-released'
  await denied(await post('text', { jid: self, text: alert }, id))
  socketUser = { id: '111111111111:5@s.whatsapp.net' }
  const accepted = await post('text', { jid: self, text: alert }, id)
  assert.equal(accepted.status, 200)
  const { result: { key } } = await accepted.json() as { result: {
    key: { remoteJid: string; fromMe: boolean; id: string }
  } }
  assert.match(key.id, /^3EB0CA55A157[A-F0-9]{28}$/)
  assert.deepEqual(sent[0], { jid: self, content: { text: alert, mentions: undefined, linkPreview: null } })
  assert.equal((await post('text', { jid: self, text: alert }, id)).status, 200)

  await denied(await post('edit', { key: { ...key, remoteJid: other }, text: alert }))
  await denied(await post('forward', { jid: other, key }))
  assert.equal(sent.length, 1)

  assert.equal((await post('text', { jid: other, text: 'Ordinary reply' })).status, 200)
  assert.deepEqual(sent[1], { jid: other, content: { text: 'Ordinary reply', mentions: undefined } })
})

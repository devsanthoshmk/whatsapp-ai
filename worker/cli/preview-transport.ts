import { request } from 'node:http'
import type { Readable } from 'node:stream'

export const PREVIEW_PATH = '/v1/pi/preview/'
export const MAX_PREVIEW_BYTES = 64 * 1024
export type PreviewAction = 'sessions' | 'events' | 'results'

export async function readBytes(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk)
    length += bytes.length
    if (length > limit) throw new Error('body_too_large')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

export function previewRequest(socketPath: string, token: string, action: PreviewAction, body: unknown) {
  const payload = JSON.stringify(body)
  return new Promise<{ status: number; value: unknown }>((resolve, reject) => {
    const req = request({
      socketPath,
      path: PREVIEW_PATH + action,
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      signal: AbortSignal.timeout(25_000),
    }, async response => {
      try {
        const raw = await readBytes(response, MAX_PREVIEW_BYTES)
        resolve({ status: response.statusCode ?? 0, value: raw.length ? JSON.parse(raw.toString()) : null })
      } catch {
        reject(new Error('invalid_response'))
      }
    })
    req.on('error', reject)
    req.end(payload)
  })
}

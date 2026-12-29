import { fileURLToPath } from 'node:url'
import { MAX_PREVIEW_BYTES, PREVIEW_PATH } from './preview-transport.ts'
import type { PreviewAction } from './preview-transport.ts'

interface PreviewResponseBody {
  cancel(): Promise<void>
  getReader(): {
    read(): Promise<{ done: true } | { done: false; value: Uint8Array }>
    cancel(): Promise<void>
    releaseLock(): void
  }
}

interface WorkBinding {
  fetch(url: string, init: {
    method: 'POST'
    headers: Record<string, string>
    body: string
    redirect: 'manual'
    signal: AbortSignal
  }): Promise<{ status: number; body: PreviewResponseBody | null }>
}

export async function requestPreviewBinding(work: WorkBinding, token: string, action: PreviewAction, body: unknown) {
  const payload = JSON.stringify(body)
  if (Buffer.byteLength(payload) > MAX_PREVIEW_BYTES) throw new Error('body_too_large')
  const response = await work.fetch('https://work.internal' + PREVIEW_PATH + action, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: payload,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw new Error('unexpected_redirect')
  }
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        const { value } = chunk
        length += value.byteLength
        if (length > MAX_PREVIEW_BYTES) throw new Error('body_too_large')
        chunks.push(value)
      }
    } finally {
      await reader.cancel()
      reader.releaseLock()
    }
  }
  return { status: response.status, value: length ? JSON.parse(Buffer.concat(chunks).toString()) as unknown : null }
}

export async function hostedPreviewRequest(token: string, action: PreviewAction, body: unknown) {
  process.env.WRANGLER_LOG = 'none'
  process.env.WRANGLER_LOG_SANITIZE = 'true'
  const { getPlatformProxy } = await import('wrangler')
  const proxy = await getPlatformProxy<{ WORK: WorkBinding }>({
    configPath: fileURLToPath(new URL('../wrangler.preview.toml', import.meta.url)),
    envFiles: [],
    persist: false,
    remoteBindings: true,
  })
  try {
    return await requestPreviewBinding(proxy.env.WORK, token, action, body)
  } finally {
    await proxy.dispose()
  }
}

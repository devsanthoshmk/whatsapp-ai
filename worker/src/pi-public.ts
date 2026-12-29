/**
 * Public research tools: Tavily Free search and a bounded page read.
 *
 * Only validated public queries reach the search provider, and only URLs returned by a
 * search in the same `execute` plan may be read. Both tools return untrusted reference data;
 * they never receive chat scope, history, conversation state or identifiers.
 */
export const TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
export const PUBLIC_QUERY_MAX_CHARS = 100
export const PUBLIC_SEARCH_MAX_RESULTS = 3
export const PUBLIC_SEARCH_TITLE_CHARS = 120
export const PUBLIC_SEARCH_SNIPPET_CHARS = 400
export const PUBLIC_SEARCH_RESPONSE_BYTES = 16_384
export const PUBLIC_READ_MAX_BYTES = 32_768
export const PUBLIC_READ_TEXT_CHARS = 2000
export const PUBLIC_URL_MAX_CHARS = 300
export const PUBLIC_FETCH_TIMEOUT_MS = 3500

export interface PublicSearchResult {
  title: string
  url: string
  content: string
}

export type PublicErrorCode =
  | 'invalid_query'
  | 'invalid_url'
  | 'unavailable'
  | 'quota'
  | 'too_large'
  | 'unsupported_type'

export function publicQuery(input: string): boolean {
  const trimmed = input.trim()
  // Require an explicit public topic. Exclude URLs, addresses and long numeric identifiers.
  return trimmed.length >= 2 && trimmed.length <= PUBLIC_QUERY_MAX_CHARS &&
    /\p{L}/u.test(trimmed) &&
    /^[\p{L}\p{M}\p{N} .,'’()?\-]+$/u.test(trimmed) &&
    !/\d(?:[ .()-]*\d){6}/.test(trimmed)
}

function clean(value: string, max: number): string {
  return Array.from(value.replace(/[\p{Cc}\s]+/gu, ' ').trim()).slice(0, max).join('')
}

/** Validate an outbound public URL: HTTPS, public DNS host, no credentials, port or IP literal. */
export function validatePublicUrl(raw: string): string | null {
  if (raw.length > PUBLIC_URL_MAX_CHARS) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return null
  if (!host.includes('.') ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host)) {
    return null
  }
  if (/(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp)$/.test(host)) return null
  url.hash = ''
  return url.toString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** One bounded Tavily basic search. The API key is sent only in the Authorization header. */
export async function searchPublic(
  query: string, apiKey: string | undefined, keyless = false,
): Promise<{ ok: true; results: PublicSearchResult[] } | { ok: false; code: PublicErrorCode }> {
  if (!publicQuery(query)) return { ok: false, code: 'invalid_query' }
  const key = apiKey?.trim()
  if (key ? key.length > 512 : !keyless) return { ok: false, code: 'unavailable' }
  let response: Response
  try {
    response = await fetch(TAVILY_SEARCH_URL, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(PUBLIC_FETCH_TIMEOUT_MS),
      headers: {
        ...(key ? { authorization: 'Bearer ' + key } : { 'x-tavily-access-mode': 'keyless' }),
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        query: query.trim(),
        topic: 'general',
        search_depth: 'basic',
        max_results: PUBLIC_SEARCH_MAX_RESULTS,
        include_answer: false,
        include_raw_content: false,
        include_images: false,
      }),
    })
  } catch {
    return { ok: false, code: 'unavailable' }
  }
  if (!response.ok) {
    await response.body?.cancel()
    return { ok: false, code: response.status === 429 || response.status === 432 ? 'quota' : 'unavailable' }
  }
  if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    return { ok: false, code: 'unsupported_type' }
  }
  let text: string
  try {
    text = await readBoundedText(response.body, PUBLIC_SEARCH_RESPONSE_BYTES)
  } catch (error) {
    return { ok: false, code: error instanceof Error && error.message === 'too_large' ? 'too_large' : 'unavailable' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: 'unavailable' }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) return { ok: false, code: 'unavailable' }
  const results: PublicSearchResult[] = []
  for (const entry of parsed.results.slice(0, PUBLIC_SEARCH_MAX_RESULTS)) {
    if (!isRecord(entry) || typeof entry.title !== 'string' || typeof entry.url !== 'string' ||
      typeof entry.content !== 'string') continue
    const url = validatePublicUrl(entry.url)
    if (!url) continue
    const title = clean(entry.title, PUBLIC_SEARCH_TITLE_CHARS)
    const content = clean(entry.content, PUBLIC_SEARCH_SNIPPET_CHARS)
    if (!title || !content) continue
    results.push({ title, url, content })
  }
  return { ok: true, results }
}

async function readBoundedText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if (total + value.byteLength > limit) throw new Error('too_large')
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(joined)
}

/** Strip tags and decode the common entities, bounded. */
export function extractPublicText(html: string): string {
  const withoutBlocks = html
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
  const text = withoutBlocks
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
  return clean(text, PUBLIC_READ_TEXT_CHARS)
}

/** Fetch and bound one page. Redirects are refused; only public text content types are read. */
export async function readPublicUrl(
  rawUrl: string,
): Promise<{ ok: true; url: string; text: string } | { ok: false; code: PublicErrorCode }> {
  const url = validatePublicUrl(rawUrl)
  if (!url) return { ok: false, code: 'invalid_url' }
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(PUBLIC_FETCH_TIMEOUT_MS),
      headers: {
        accept: 'text/html, text/plain;q=0.9, application/json;q=0.8',
        'user-agent': 'ChatAssist/1.0 (public research)',
      },
    })
  } catch {
    return { ok: false, code: 'unavailable' }
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    return { ok: false, code: 'unavailable' }
  }
  if (!response.ok) {
    await response.body?.cancel()
    return { ok: false, code: 'unavailable' }
  }
  const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (!['text/html', 'application/xhtml+xml', 'text/plain', 'application/json'].includes(type)) {
    await response.body?.cancel()
    return { ok: false, code: 'unsupported_type' }
  }
  let body: string
  try {
    body = await readBoundedText(response.body, PUBLIC_READ_MAX_BYTES)
  } catch (error) {
    return { ok: false, code: error instanceof Error && error.message === 'too_large' ? 'too_large' : 'unavailable' }
  }
  const text = type === 'text/plain' || type === 'application/json'
    ? clean(body, PUBLIC_READ_TEXT_CHARS)
    : extractPublicText(body)
  if (!text) return { ok: false, code: 'unavailable' }
  return { ok: true, url, text }
}

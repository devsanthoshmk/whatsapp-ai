/**
 * Bounded, SSRF-safe web search using fixed official DuckDuckGo endpoints.
 *
 * Security & architecture boundaries:
 * - Only connects to two hardcoded official DuckDuckGo HTTPS endpoints:
 *   1. `https://api.duckduckgo.com/` (Instant Answer JSON API)
 *   2. `https://html.duckduckgo.com/html/` (HTML search fallback, only if step 1 yields 0 results)
 * - Enforces `redirect: 'manual'` and rejects all 3xx/opaque redirects.
 * - Enforces hard time (`AbortController` deadline) and response byte limits (streaming cap).
 * - Does NOT fetch arbitrary third-party result URLs for page text extraction:
 *   Standard Web `fetch()` in Cloudflare Workers does not provide pre-connect DNS resolution
 *   with socket-level IP pinning (nor TLS SNI pinning to a verified IP), leaving third-party
 *   page fetches exposed to DNS rebinding (TOCTOU) and runtime-dependent private/metadata SSRF
 *   and redirect risks. Consequently, this module returns sanitized search snippets and source
 *   URLs only, and explicitly surfaces `pageTextExtracted: false` with `pageExtractionGap`.
 */

export const DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT = 'https://api.duckduckgo.com/';
export const DUCKDUCKGO_HTML_ENDPOINT = 'https://html.duckduckgo.com/html/';

export const WEB_SEARCH_LIMITS = {
  MIN_QUERY_CHARS: 1,
  MAX_QUERY_CHARS: 256,
  DEFAULT_MAX_RESULTS: 5,
  MIN_MAX_RESULTS: 1,
  MAX_MAX_RESULTS: 10,
  DEFAULT_TIMEOUT_MS: 5000,
  MIN_TIMEOUT_MS: 100,
  MAX_TIMEOUT_MS: 10_000,
  DEFAULT_MAX_RESPONSE_BYTES: 256 * 1024, // 256 KiB
  MIN_MAX_RESPONSE_BYTES: 1024,
  MAX_MAX_RESPONSE_BYTES: 512 * 1024, // 512 KiB
  MAX_TITLE_CHARS: 160,
  MAX_SNIPPET_CHARS: 400,
  MAX_URL_CHARS: 1024,
  MAX_STEPS: 2,
} as const;

export const PAGE_EXTRACTION_GAP_EXPLANATION =
  'Public page text extraction is disabled: Worker fetch() lacks socket-level DNS IP pinning, so third-party URL fetches cannot robustly prevent DNS rebinding (TOCTOU), redirect, and private/metadata SSRF risks; returning DuckDuckGo search snippets and sanitized source URLs instead.';

export type WebSearchSource = 'duckduckgo_instant_answer' | 'duckduckgo_html';

export type WebSearchErrorCode =
  | 'INVALID_QUERY'
  | 'TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'REDIRECT_BLOCKED'
  | 'CHALLENGE_BLOCKED'
  | 'UPSTREAM_ERROR'
  | 'INVALID_RESPONSE';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  source: WebSearchSource;
}

export interface WebSearchResponse {
  ok: boolean;
  query: string;
  engine: 'duckduckgo';
  stepsUsed: number;
  results: WebSearchResultItem[];
  pageTextExtracted: false;
  pageExtractionGap: string;
  errorCode?: WebSearchErrorCode;
  error?: string;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  type?: string;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: 'manual' | 'error' | 'follow';
    signal?: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface WebSearchOptions {
  maxResults?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  /** Optional fetch implementation for deterministic unit tests; endpoints remain fixed. */
  fetchImpl?: FetchLike;
}

interface DuckDuckGoTopic {
  FirstURL?: unknown;
  Text?: unknown;
  Topics?: unknown;
}

interface DuckDuckGoInstantAnswerPayload {
  Heading?: unknown;
  AbstractText?: unknown;
  AbstractURL?: unknown;
  AbstractSource?: unknown;
  Definition?: unknown;
  DefinitionURL?: unknown;
  DefinitionSource?: unknown;
  Results?: unknown;
  RelatedTopics?: unknown;
}

const INTERNAL_HOST_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.localdomain',
  '.arpa',
  '.lan',
  '.home',
  '.corp',
  '.intranet',
] as const;

const ALLOWED_WEB_PORTS = new Set(['', '80', '443', '8080', '8443']);

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.trunc(raw), min), max);
}

/**
 * Truncate text at Unicode code-point boundaries without splitting surrogate pairs.
 */
function truncateCodePoints(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) return '';
  let out = '';
  let count = 0;
  for (const ch of text) {
    if (count + 1 > maxChars) break;
    out += ch;
    count++;
  }
  return out;
}

function cleanText(raw: string, maxChars: number): string {
  // Strip ASCII control characters and collapse whitespace before bounding length.
  const normalized = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCodePoints(normalized, maxChars);
}

function parseIpv4Bytes(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isDisallowedIpv4Bytes(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Hextets(rawHost: string): number[] | null {
  const unbracketed =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  // Strip zone identifier if present (and treat zoned addresses as local/disallowed anyway)
  const zoneIdx = unbracketed.indexOf('%');
  if (zoneIdx !== -1) return null;

  const doubleColonParts = unbracketed.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (seg === '') return [];
    const tokens = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        // Dotted-quad tail is only valid at the very end of the IPv6 address.
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Bytes(tok);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSegment(doubleColonParts[0]);
  if (!left) return null;

  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSegment(doubleColonParts[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6(rawHost: string): boolean {
  // Reject any zoned IPv6 literal immediately.
  if (rawHost.includes('%')) return true;
  const h = parseIpv6Hextets(rawHost);
  if (!h) {
    // If it looked like an IPv6 literal (contains ':') but failed parsing, fail closed.
    return rawHost.includes(':');
  }

  const isZeroPrefix = (count: number): boolean => {
    for (let i = 0; i < count; i++) {
      if (h[i] !== 0) return false;
    }
    return true;
  };

  // Unspecified :: and loopback ::1
  if (isZeroPrefix(7) && (h[7] === 0 || h[7] === 1)) return true;

  // IPv4-compatible ::/96 (deprecated)
  if (isZeroPrefix(6)) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (isZeroPrefix(5) && h[5] === 0xffff) {
    const a = (h[6] >> 8) & 0xff;
    const b = h[6] & 0xff;
    const c = (h[7] >> 8) & 0xff;
    const d = h[7] & 0xff;
    return isDisallowedIpv4Bytes(a, b, c, d);
  }

  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && (isZeroPrefix(6) || h[2] === 0x0001)) return true;

  // Discard prefix 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;

  // Teredo 2001::/32, BMWG 2001:2::/48, Documentation 2001:db8::/32, 6to4 2002::/16
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return true;
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  if (h[0] === 0x2002) return true;

  // Unique Local Address fc00::/7 (fc00..fdff)
  if ((h[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10, deprecated site-local fec0::/10, multicast ff00::/8
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  if ((h[0] & 0xff00) === 0xff00) return true;

  // Outside global unicast 2000::/3
  if ((h[0] & 0xe000) !== 0x2000) return true;

  return false;
}

/**
 * Validate and normalize a source URL returned by DuckDuckGo so downstream callers
 * never receive `javascript:`, credentialed URLs, internal hostnames, or private/reserved IPs.
 */
export function sanitizePublicSourceUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  let candidate = rawUrl.trim();
  if (!candidate || candidate.length > WEB_SEARCH_LIMITS.MAX_URL_CHARS) return null;

  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!ALLOWED_WEB_PORTS.has(parsed.port)) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return null;

  // Reject localhost, internal suffixes, and single-label internal hostnames.
  if (host === 'localhost' || host === 'instance-data') return null;
  for (const suffix of INTERNAL_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return null;
  }

  if (host.startsWith('[') || host.includes(':')) {
    if (isDisallowedIpv6(host)) return null;
  } else {
    const ipv4 = parseIpv4Bytes(host);
    if (ipv4) {
      if (isDisallowedIpv4Bytes(ipv4[0], ipv4[1], ipv4[2], ipv4[3])) {
        return null;
      }
    } else if (!host.includes('.')) {
      return null;
    }
  }

  const normalized = parsed.toString();
  if (normalized.length > WEB_SEARCH_LIMITS.MAX_URL_CHARS) return null;
  return normalized;
}

/**
 * Unwrap DuckDuckGo `/l/?uddg=...` redirect wrapper links purely locally (no HTTP fetch).
 * Rejects DuckDuckGo internal ad/tracker links such as `/y.js`.
 */
function resolveDuckDuckGoHref(rawHref: string): string | null {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return null;

  const normalized = decoded.startsWith('//')
    ? `https:${decoded}`
    : decoded.startsWith('/')
      ? `https://duckduckgo.com${decoded}`
      : decoded;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) {
    if (parsed.pathname === '/y.js' || parsed.pathname.startsWith('/y.js')) {
      return null;
    }
    if (parsed.pathname === '/l/' || parsed.pathname === '/l') {
      const target = parsed.searchParams.get('uddg');
      if (!target) return null;
      return sanitizePublicSourceUrl(target);
    }
  }

  return sanitizePublicSourceUrl(normalized);
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]{1,8}|[a-zA-Z]{2,10});/g, (full, entity: string) => {
    if (entity.startsWith('#')) {
      const isHex = entity[1]?.toLowerCase() === 'x';
      const numStr = isHex ? entity.slice(2) : entity.slice(1);
      const code = Number.parseInt(numStr, isHex ? 16 : 10);
      // Reject invalid Unicode scalar values and ASCII control chars.
      if (!Number.isFinite(code) || code < 0x20 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return ' ';
      }
      return String.fromCodePoint(code);
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]{0,1024}>/g, ' '));
}

function splitTitleAndSnippet(text: string, fallbackTitle: string): { title: string; snippet: string } {
  const cleaned = cleanText(text, WEB_SEARCH_LIMITS.MAX_SNIPPET_CHARS);
  const sepIdx = cleaned.indexOf(' - ');
  if (sepIdx > 0 && sepIdx <= 100) {
    return {
      title: cleanText(cleaned.slice(0, sepIdx), WEB_SEARCH_LIMITS.MAX_TITLE_CHARS),
      snippet: cleaned,
    };
  }
  return {
    title: cleanText(fallbackTitle || cleaned, WEB_SEARCH_LIMITS.MAX_TITLE_CHARS),
    snippet: cleaned,
  };
}

function addUniqueResult(
  results: WebSearchResultItem[],
  seenUrls: Set<string>,
  candidate: WebSearchResultItem,
  maxResults: number,
): boolean {
  if (results.length >= maxResults) return false;
  if (!candidate.url || !candidate.snippet || !candidate.title) return false;
  if (seenUrls.has(candidate.url)) return false;
  seenUrls.add(candidate.url);
  results.push(candidate);
  return true;
}

function parseInstantAnswerResults(
  payload: DuckDuckGoInstantAnswerPayload,
  maxResults: number,
): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  if (typeof payload.AbstractText === 'string' && typeof payload.AbstractURL === 'string') {
    const url = sanitizePublicSourceUrl(payload.AbstractURL);
    const snippet = cleanText(payload.AbstractText, WEB_SEARCH_LIMITS.MAX_SNIPPET_CHARS);
    if (url && snippet) {
      const heading = typeof payload.Heading === 'string' ? payload.Heading : '';
      const source = typeof payload.AbstractSource === 'string' ? payload.AbstractSource : '';
      addUniqueResult(
        results,
        seenUrls,
        {
          title: cleanText(heading || source || 'DuckDuckGo Instant Answer', WEB_SEARCH_LIMITS.MAX_TITLE_CHARS),
          url,
          snippet,
          source: 'duckduckgo_instant_answer',
        },
        maxResults,
      );
    }
  }

  if (typeof payload.Definition === 'string' && typeof payload.DefinitionURL === 'string') {
    const url = sanitizePublicSourceUrl(payload.DefinitionURL);
    const snippet = cleanText(payload.Definition, WEB_SEARCH_LIMITS.MAX_SNIPPET_CHARS);
    if (url && snippet) {
      const defSource = typeof payload.DefinitionSource === 'string' ? payload.DefinitionSource : '';
      const heading = typeof payload.Heading === 'string' ? payload.Heading : '';
      addUniqueResult(
        results,
        seenUrls,
        {
          title: cleanText(defSource || heading || 'Definition', WEB_SEARCH_LIMITS.MAX_TITLE_CHARS),
          url,
          snippet,
          source: 'duckduckgo_instant_answer',
        },
        maxResults,
      );
    }
  }

  const pushTopicList = (items: unknown, fallbackTitle: string, depth: number) => {
    if (!Array.isArray(items) || results.length >= maxResults) return;
    for (const rawItem of items) {
      if (results.length >= maxResults) break;
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as DuckDuckGoTopic;

      if (typeof item.FirstURL === 'string' && typeof item.Text === 'string') {
        const url = sanitizePublicSourceUrl(item.FirstURL);
        if (url) {
          const { title, snippet } = splitTitleAndSnippet(item.Text, fallbackTitle);
          addUniqueResult(
            results,
            seenUrls,
            { title, url, snippet, source: 'duckduckgo_instant_answer' },
            maxResults,
          );
        }
      } else if (depth < 1 && Array.isArray(item.Topics)) {
        pushTopicList(item.Topics, fallbackTitle, depth + 1);
      }
    }
  };

  pushTopicList(payload.Results, 'DuckDuckGo Result', 0);
  pushTopicList(payload.RelatedTopics, 'Related Topic', 0);

  return results;
}

function getHtmlAttribute(tagAttrs: string, attrName: string): string | null {
  // Attribute values may be double-quoted, single-quoted, or unquoted; linear bounded scan.
  const pattern = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  );
  const match = pattern.exec(tagAttrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function hasClassToken(tagAttrs: string, className: string): boolean {
  const cls = getHtmlAttribute(tagAttrs, 'class');
  if (!cls) return false;
  return cls.split(/\s+/).includes(className);
}

function isChallengeHtml(status: number, html: string): boolean {
  if (status === 202 || status === 403 || status === 429) return true;
  const lower = html.toLowerCase();
  return (
    lower.includes('anomaly-modal') ||
    lower.includes('bots use duckduckgo') ||
    lower.includes('g-recaptcha') ||
    lower.includes('cf-challenge') ||
    lower.includes('challenge-platform')
  );
}

function parseDuckDuckGoHtmlResults(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  // Locate result title anchors linearly without nested-quantifier backtracking.
  const anchorRegex = /<a\b([^>]{0,2048})>([\s\S]*?)<\/a>/gi;
  const titleAnchors: Array<{ index: number; endIndex: number; attrs: string; innerHtml: string }> = [];

  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const attrs = match[1];
    if (hasClassToken(attrs, 'result__a')) {
      titleAnchors.push({
        index: match.index,
        endIndex: anchorRegex.lastIndex,
        attrs,
        innerHtml: match[2],
      });
    }
  }

  for (let i = 0; i < titleAnchors.length && results.length < maxResults; i++) {
    const anchor = titleAnchors[i];

    // Check the nearest enclosing result container before this anchor for ad markers.
    const lookbehindStart = Math.max(0, anchor.index - 500);
    const contextBefore = html.slice(lookbehindStart, anchor.index);
    const containerIdx = Math.max(
      contextBefore.lastIndexOf('results_links'),
      contextBefore.lastIndexOf('<div'),
    );
    const containerSnippet = containerIdx !== -1 ? contextBefore.slice(containerIdx) : contextBefore;
    if (/\b(?:result--ad|badge--ad)\b/i.test(containerSnippet)) {
      continue;
    }

    const rawHref = getHtmlAttribute(anchor.attrs, 'href');
    if (!rawHref) continue;
    const url = resolveDuckDuckGoHref(rawHref);
    if (!url) continue;

    const title = cleanText(stripHtmlTags(anchor.innerHtml), WEB_SEARCH_LIMITS.MAX_TITLE_CHARS);
    if (!title) continue;

    // Look ahead only up to the next result anchor (or 4 KiB) for the matching snippet.
    const nextAnchorStart =
      i + 1 < titleAnchors.length
        ? titleAnchors[i + 1].index
        : Math.min(html.length, anchor.endIndex + 4096);
    const segment = html.slice(anchor.endIndex, Math.min(nextAnchorStart, anchor.endIndex + 4096));

    const snippetRegex = /<(a|div|span)\b([^>]{0,1024})>([\s\S]*?)<\/\1>/gi;
    let snippet = '';
    let snipMatch: RegExpExecArray | null;
    while ((snipMatch = snippetRegex.exec(segment)) !== null) {
      if (hasClassToken(snipMatch[2], 'result__snippet')) {
        snippet = cleanText(stripHtmlTags(snipMatch[3]), WEB_SEARCH_LIMITS.MAX_SNIPPET_CHARS);
        break;
      }
    }

    if (!snippet) {
      snippet = title;
    }

    addUniqueResult(
      results,
      seenUrls,
      {
        title,
        url,
        snippet,
        source: 'duckduckgo_html',
      },
      maxResults,
    );
  }

  return results;
}

async function readBoundedResponseText(
  response: FetchResponseLike,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; errorCode: 'RESPONSE_TOO_LARGE'; error: string }> {
  const rawLength = response.headers.get('content-length');
  if (rawLength && /^\d+$/.test(rawLength.trim())) {
    const declared = Number(rawLength.trim());
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        errorCode: 'RESPONSE_TOO_LARGE',
        error: `Upstream response Content-Length (${declared} bytes) exceeds limit (${maxBytes} bytes).`,
      };
    }
  }

  if (!response.body) {
    const text = await response.text();
    const byteLength = new TextEncoder().encode(text).byteLength;
    if (byteLength > maxBytes) {
      return {
        ok: false,
        errorCode: 'RESPONSE_TOO_LARGE',
        error: `Upstream response size (${byteLength} bytes) exceeds limit (${maxBytes} bytes).`,
      };
    }
    return { ok: true, text };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          errorCode: 'RESPONSE_TOO_LARGE',
          error: `Upstream response exceeded maximum size limit (${maxBytes} bytes).`,
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(combined) };
}

type StepFetchOutcome =
  | { ok: true; status: number; text: string }
  | { ok: false; errorCode: WebSearchErrorCode; error: string };

async function fetchFixedDuckDuckGoEndpoint(
  url: string,
  acceptHeader: string,
  remainingMs: number,
  maxBytes: number,
  fetchImpl: FetchLike,
  externalSignal?: AbortSignal,
): Promise<StepFetchOutcome> {
  if (externalSignal?.aborted) {
    return { ok: false, errorCode: 'TIMEOUT', error: 'Web search request was aborted.' };
  }
  if (remainingMs <= 0) {
    return { ok: false, errorCode: 'TIMEOUT', error: 'Web search time budget exhausted.' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, remainingMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: acceptHeader,
        'User-Agent': 'whatsapp-ai-worker/1.0',
      },
      redirect: 'manual',
      signal: controller.signal,
    });

    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        errorCode: 'REDIRECT_BLOCKED',
        error: `Blocked HTTP redirect (${response.status}) from DuckDuckGo endpoint.`,
      };
    }

    if (response.status === 202 || response.status === 403 || response.status === 429) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        errorCode: 'CHALLENGE_BLOCKED',
        error: `DuckDuckGo returned status ${response.status} (rate limit or anti-bot challenge).`,
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        errorCode: 'UPSTREAM_ERROR',
        error: `DuckDuckGo returned HTTP ${response.status}.`,
      };
    }

    const bodyRes = await readBoundedResponseText(response, maxBytes);
    if (!bodyRes.ok) {
      return bodyRes;
    }

    return { ok: true, status: response.status, text: bodyRes.text };
  } catch (err) {
    if (timedOut || controller.signal.aborted) {
      return {
        ok: false,
        errorCode: 'TIMEOUT',
        error: 'DuckDuckGo search request timed out.',
      };
    }
    return {
      ok: false,
      errorCode: 'UPSTREAM_ERROR',
      error: err instanceof Error ? err.message : 'DuckDuckGo fetch failed.',
    };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Search the web via fixed official DuckDuckGo endpoints (at most 2 bounded HTTP lookups:
 * Instant Answer API first, then DuckDuckGo HTML search if Instant Answer yields 0 results).
 */
export async function searchWeb(
  query: string,
  options: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  const cleanedQuery = typeof query === 'string' ? query.replace(/\s+/g, ' ').trim() : '';

  if (
    cleanedQuery.length < WEB_SEARCH_LIMITS.MIN_QUERY_CHARS ||
    cleanedQuery.length > WEB_SEARCH_LIMITS.MAX_QUERY_CHARS
  ) {
    return {
      ok: false,
      query: truncateCodePoints(cleanedQuery, WEB_SEARCH_LIMITS.MAX_QUERY_CHARS),
      engine: 'duckduckgo',
      stepsUsed: 0,
      results: [],
      pageTextExtracted: false,
      pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
      errorCode: 'INVALID_QUERY',
      error: `Query must be between ${WEB_SEARCH_LIMITS.MIN_QUERY_CHARS} and ${WEB_SEARCH_LIMITS.MAX_QUERY_CHARS} characters.`,
    };
  }

  const maxResults = clampInt(
    options.maxResults,
    WEB_SEARCH_LIMITS.DEFAULT_MAX_RESULTS,
    WEB_SEARCH_LIMITS.MIN_MAX_RESULTS,
    WEB_SEARCH_LIMITS.MAX_MAX_RESULTS,
  );
  const timeoutMs = clampInt(
    options.timeoutMs,
    WEB_SEARCH_LIMITS.DEFAULT_TIMEOUT_MS,
    WEB_SEARCH_LIMITS.MIN_TIMEOUT_MS,
    WEB_SEARCH_LIMITS.MAX_TIMEOUT_MS,
  );
  const maxResponseBytes = clampInt(
    options.maxResponseBytes,
    WEB_SEARCH_LIMITS.DEFAULT_MAX_RESPONSE_BYTES,
    WEB_SEARCH_LIMITS.MIN_MAX_RESPONSE_BYTES,
    WEB_SEARCH_LIMITS.MAX_MAX_RESPONSE_BYTES,
  );

  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
  const deadlineMs = Date.now() + timeoutMs;

  // Step 1: Fixed official DuckDuckGo Instant Answer JSON API
  let step1Failure: { errorCode: WebSearchErrorCode; error: string } | null = null;
  const iaParams = new URLSearchParams({
    q: cleanedQuery,
    format: 'json',
    no_html: '1',
    skip_disambig: '1',
    no_redirect: '1',
  });
  const iaUrl = `${DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT}?${iaParams.toString()}`;
  const iaBytesLimit = Math.min(maxResponseBytes, 128 * 1024);

  const step1 = await fetchFixedDuckDuckGoEndpoint(
    iaUrl,
    'application/json',
    deadlineMs - Date.now(),
    iaBytesLimit,
    fetchImpl,
    options.signal,
  );

  let stepsUsed = 1;

  if (step1.ok) {
    try {
      const parsed = JSON.parse(step1.text) as DuckDuckGoInstantAnswerPayload;
      if (parsed && typeof parsed === 'object') {
        const iaResults = parseInstantAnswerResults(parsed, maxResults);
        if (iaResults.length > 0) {
          return {
            ok: true,
            query: cleanedQuery,
            engine: 'duckduckgo',
            stepsUsed,
            results: iaResults,
            pageTextExtracted: false,
            pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
          };
        }
      } else {
        step1Failure = {
          errorCode: 'INVALID_RESPONSE',
          error: 'DuckDuckGo Instant Answer returned a non-object JSON payload.',
        };
      }
    } catch {
      step1Failure = {
        errorCode: 'INVALID_RESPONSE',
        error: 'DuckDuckGo Instant Answer returned malformed JSON.',
      };
    }
  } else {
    if (step1.errorCode === 'REDIRECT_BLOCKED' || step1.errorCode === 'CHALLENGE_BLOCKED') {
      return {
        ok: false,
        query: cleanedQuery,
        engine: 'duckduckgo',
        stepsUsed,
        results: [],
        pageTextExtracted: false,
        pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
        errorCode: step1.errorCode,
        error: step1.error,
      };
    }
    step1Failure = { errorCode: step1.errorCode, error: step1.error };
  }

  // Stop early if aborted or no meaningful time remains for Step 2.
  const remainingMs = deadlineMs - Date.now();
  if (options.signal?.aborted || remainingMs <= 25) {
    return {
      ok: false,
      query: cleanedQuery,
      engine: 'duckduckgo',
      stepsUsed,
      results: [],
      pageTextExtracted: false,
      pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
      errorCode: step1Failure?.errorCode ?? 'TIMEOUT',
      error: step1Failure?.error ?? 'Web search time budget exhausted before fallback lookup.',
    };
  }

  // Step 2: Fixed official DuckDuckGo HTML search fallback (never beyond 2 steps).
  const htmlParams = new URLSearchParams({
    q: cleanedQuery,
    kl: 'wt-wt',
  });
  const htmlUrl = `${DUCKDUCKGO_HTML_ENDPOINT}?${htmlParams.toString()}`;

  const step2 = await fetchFixedDuckDuckGoEndpoint(
    htmlUrl,
    'text/html',
    remainingMs,
    maxResponseBytes,
    fetchImpl,
    options.signal,
  );
  stepsUsed = 2;

  if (!step2.ok) {
    return {
      ok: false,
      query: cleanedQuery,
      engine: 'duckduckgo',
      stepsUsed,
      results: [],
      pageTextExtracted: false,
      pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
      errorCode: step2.errorCode,
      error: step2.error,
    };
  }

  if (isChallengeHtml(step2.status, step2.text)) {
    return {
      ok: false,
      query: cleanedQuery,
      engine: 'duckduckgo',
      stepsUsed,
      results: [],
      pageTextExtracted: false,
      pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
      errorCode: 'CHALLENGE_BLOCKED',
      error: 'DuckDuckGo HTML endpoint returned an anti-bot challenge; not bypassing.',
    };
  }

  const htmlResults = parseDuckDuckGoHtmlResults(step2.text, maxResults);

  return {
    ok: true,
    query: cleanedQuery,
    engine: 'duckduckgo',
    stepsUsed,
    results: htmlResults,
    pageTextExtracted: false,
    pageExtractionGap: PAGE_EXTRACTION_GAP_EXPLANATION,
  };
}

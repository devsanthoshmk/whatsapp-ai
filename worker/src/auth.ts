const REPLAY_WINDOW_MS = 5 * 60 * 1000;
const encoder = new TextEncoder();

/**
 * Constant-time string comparison for HMAC signatures and bearer tokens.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.length !== bb.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

async function computeHmacSha256Hex(secret: string, message: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const bytes = typeof message === 'string' ? encoder.encode(message) : message;
  const sigBuf = await crypto.subtle.sign('HMAC', key, bytes);
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyHmacRequest(
  signedPayload: string | Uint8Array,
  timestampHeader: string | null,
  signatureHeader: string | null,
  secret: string,
  nowMs: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!secret) {
    return { ok: false, reason: 'WEBHOOK_SECRET not configured' };
  }
  if (!timestampHeader || !signatureHeader) {
    return { ok: false, reason: 'Missing signature headers' };
  }
  const trimmedTs = timestampHeader.trim();
  const ts = /^\d+$/.test(trimmedTs) ? Number(trimmedTs) : NaN;
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > REPLAY_WINDOW_MS) {
    return { ok: false, reason: 'Timestamp out of replay window' };
  }
  if (!signatureHeader.startsWith('sha256=')) {
    return { ok: false, reason: 'Unsupported signature scheme' };
  }

  const expectedHex = await computeHmacSha256Hex(secret, signedPayload);
  if (!timingSafeEqual(signatureHeader.slice('sha256='.length).toLowerCase(), expectedHex)) {
    return { ok: false, reason: 'Invalid HMAC signature' };
  }
  return { ok: true };
}

/**
 * Verifies Phase 1 X-Webhook-Timestamp (within ±5 minutes) and X-Webhook-Signature
 * formatted as `sha256=<hex(HMAC_SHA256(secret, `${timestamp}.${rawBody}`))>`.
 */
export async function verifyWebhookSignature(
  rawBody: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  secret: string,
  nowMs: number = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return verifyHmacRequest(
    `${timestampHeader ?? ''}.${rawBody}`,
    timestampHeader,
    signatureHeader,
    secret,
    nowMs,
  );
}

/**
 * Verifies Phase 2 Bridge V2 signature over exact raw request bytes:
 * `v2\n<METHOD>\n<pathname>\n<timestampHeader>\n` + rawBytes with ±5 min replay window.
 */
export async function verifyBridgeV2Signature(
  method: string,
  pathname: string,
  rawBody: string | Uint8Array,
  timestampHeader: string | null,
  signatureHeader: string | null,
  secret: string,
  nowMs: number = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const prefixBytes = encoder.encode(
    `v2\n${method.toUpperCase()}\n${pathname}\n${timestampHeader ?? ''}\n`,
  );
  const bodyBytes = typeof rawBody === 'string' ? encoder.encode(rawBody) : rawBody;
  const canonical = new Uint8Array(prefixBytes.byteLength + bodyBytes.byteLength);
  canonical.set(prefixBytes, 0);
  canonical.set(bodyBytes, prefixBytes.byteLength);
  return verifyHmacRequest(canonical, timestampHeader, signatureHeader, secret, nowMs);
}

export function verifyBearerToken(authHeader: string | null, expectedToken: string): boolean {
  if (!expectedToken || !authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  return timingSafeEqual(authHeader.slice('Bearer '.length).trim(), expectedToken);
}

export type ReadBodyResult =
  | { ok: true; rawBytes: Uint8Array; rawBody: string; byteLength: number }
  | { ok: false; status: number; error: string };

/**
 * Rejects compressed payloads (Content-Encoding) and reads request body while
 * strictly enforcing a raw UTF-8 byte ceiling without modifying raw bytes.
 */
export async function readRawBodyWithByteCap(
  request: Request,
  maxBytes: number,
): Promise<ReadBodyResult> {
  const contentEncoding = request.headers.get('Content-Encoding');
  if (contentEncoding && contentEncoding.trim().toLowerCase() !== 'identity') {
    return { ok: false, status: 415, error: 'Compressed request bodies are not supported' };
  }

  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return { ok: false, status: 413, error: `Payload too large (max ${maxBytes} bytes)` };
    }
  }

  if (!request.body) {
    return { ok: true, rawBytes: new Uint8Array(0), rawBody: '', byteLength: 0 };
  }

  const reader = request.body.getReader();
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
        return { ok: false, status: 413, error: `Payload too large (max ${maxBytes} bytes)` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let rawBody: string;
  try {
    rawBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(merged);
  } catch {
    return { ok: false, status: 400, error: 'Invalid UTF-8 request body' };
  }

  return {
    ok: true,
    rawBytes: merged,
    rawBody,
    byteLength: totalBytes,
  };
}

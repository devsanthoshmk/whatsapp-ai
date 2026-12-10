/**
 * Constant-time string comparison for HMAC signatures and bearer tokens.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

/**
 * Verifies X-Webhook-Timestamp (within ±5 minutes) and X-Webhook-Signature
 * formatted as `sha256=<hex(HMAC_SHA256(secret, `${timestamp}.${rawBody}`))>`.
 */
export async function verifyWebhookSignature(
  rawBody: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  secret: string,
  nowMs: number = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!secret) {
    return { ok: false, reason: 'WEBHOOK_SECRET not configured' };
  }
  if (!timestampHeader || !signatureHeader) {
    return { ok: false, reason: 'Missing signature headers' };
  }
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 5 * 60 * 1000) {
    return { ok: false, reason: 'Timestamp out of replay window' };
  }
  if (!signatureHeader.startsWith('sha256=')) {
    return { ok: false, reason: 'Unsupported signature scheme' };
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestampHeader}.${rawBody}`));
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  if (!timingSafeEqual(signatureHeader.slice('sha256='.length).toLowerCase(), expectedHex)) {
    return { ok: false, reason: 'Invalid HMAC signature' };
  }
  return { ok: true };
}

export function verifyBearerToken(authHeader: string | null, expectedToken: string): boolean {
  if (!expectedToken || !authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  return timingSafeEqual(authHeader.slice('Bearer '.length).trim(), expectedToken);
}

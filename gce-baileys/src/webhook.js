import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Computes V2 HMAC-SHA256 signature over `v2\nPOST\n${pathname}\n${timestamp}\n${rawBody}`.
 */
export function signWebhookV2({ webhookSecret, pathname, timestamp, rawBody }) {
  const canonical = `v2\nPOST\n${pathname}\n${timestamp}\n${rawBody}`;
  const hmac = crypto.createHmac('sha256', webhookSecret);
  hmac.update(canonical);
  return `sha256=${hmac.digest('hex')}`;
}

/**
 * Sends a signed V2 JSON POST request to a Cloudflare Worker `/bridge/v2/*` endpoint.
 */
export async function postSignedV2Json({
  url,
  webhookSecret,
  body,
  timeoutMs = 15_000,
  fetchFn = fetch,
  nowFn = Date.now,
}) {
  const parsedUrl = new URL(url);
  const rawBody = JSON.stringify(body);
  const timestamp = String(nowFn());
  const signature = signWebhookV2({
    webhookSecret,
    pathname: parsedUrl.pathname,
    timestamp,
    rawBody,
  });

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': signature,
    },
    body: rawBody,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await res.text().catch(() => '');
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }

  return {
    ok: res.ok,
    status: res.status,
    rawText,
    data,
  };
}

/**
 * Signed HMAC-SHA256 webhook dispatcher with batching and an on-disk retry queue
 * so transient Worker or network blips never drop WhatsApp events.
 */
export class WebhookDispatcher {
  constructor({ webhookUrl, webhookSecret, instanceId, queueFile, logger, maxBatchSize = 20, flushIntervalMs = 750 }) {
    this.webhookUrl = webhookUrl;
    this.webhookSecret = webhookSecret;
    this.instanceId = instanceId;
    this.queueFile = queueFile;
    this.logger = logger;
    this.maxBatchSize = maxBatchSize;
    this.flushIntervalMs = flushIntervalMs;
    this.buffer = [];
    this.flushing = false;
    this.timer = null;
  }

  async init() {
    await fs.mkdir(path.dirname(this.queueFile), { recursive: true });
    try {
      const raw = await fs.readFile(this.queueFile, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          this.buffer.push(JSON.parse(line));
        } catch {
          // Skip malformed queue lines rather than blocking startup
        }
      }
      if (this.buffer.length > 0) {
        this.logger.info({ count: this.buffer.length }, 'Loaded queued webhook events from disk');
        this.scheduleFlush(100);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.logger.warn({ err }, 'Could not read webhook retry queue');
      }
    }
  }

  enqueue(events) {
    if (!Array.isArray(events) || events.length === 0) return;
    this.buffer.push(...events);
    // Cap in-memory queue to protect 1 GB e2-micro RAM
    if (this.buffer.length > 2000) {
      this.buffer.splice(0, this.buffer.length - 2000);
    }
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    } else {
      this.scheduleFlush(this.flushIntervalMs);
    }
  }

  scheduleFlush(delayMs) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delayMs);
  }

  sign(timestamp, rawBody) {
    const hmac = crypto.createHmac('sha256', this.webhookSecret);
    hmac.update(`${timestamp}.${rawBody}`);
    return `sha256=${hmac.digest('hex')}`;
  }

  async persistBuffer() {
    const tmpPath = `${this.queueFile}.tmp`;
    const body = this.buffer.slice(-500).map((e) => JSON.stringify(e)).join('\n');
    await fs.writeFile(tmpPath, body ? `${body}\n` : '', 'utf8');
    await fs.rename(tmpPath, this.queueFile);
  }

  async flush() {
    if (this.flushing || this.buffer.length === 0) return;
    this.flushing = true;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.slice(0, this.maxBatchSize);
        const rawBody = JSON.stringify({
          source: 'baileys-gce',
          instanceId: this.instanceId,
          sentAtMs: Date.now(),
          events: batch,
        });
        const timestamp = String(Date.now());
        const signature = this.sign(timestamp, rawBody);

        const res = await fetch(this.webhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-timestamp': timestamp,
            'x-webhook-signature': signature,
          },
          body: rawBody,
          signal: AbortSignal.timeout(10000),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Webhook HTTP ${res.status}: ${text.slice(0, 200)}`);
        }

        this.logger.info(
          {
            count: batch.length,
            eventTypes: batch.map((e) => e.eventType),
          },
          'Delivered webhook batch to Cloudflare Worker',
        );
        this.buffer.splice(0, batch.length);
      }
      await this.persistBuffer();
    } catch (err) {
      this.logger.warn({ err: err?.message ?? String(err), queued: this.buffer.length }, 'Webhook delivery failed; retaining queue');
      await this.persistBuffer().catch(() => {});
      this.scheduleFlush(5000);
    } finally {
      this.flushing = false;
    }
  }
}

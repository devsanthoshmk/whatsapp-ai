import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DUCKDUCKGO_HTML_ENDPOINT,
  DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT,
  PAGE_EXTRACTION_GAP_EXPLANATION,
  sanitizePublicSourceUrl,
  searchWeb,
  type FetchLike,
} from '../src/web-search';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('sanitizePublicSourceUrl', () => {
  it('accepts valid public http/https URLs and normalizes protocol-relative URLs', () => {
    expect(sanitizePublicSourceUrl('https://developers.cloudflare.com/workers/')).toBe(
      'https://developers.cloudflare.com/workers/',
    );
    expect(sanitizePublicSourceUrl('//example.com/docs?a=1')).toBe('https://example.com/docs?a=1');
    expect(sanitizePublicSourceUrl('https://172.32.0.1/status')).toBe('https://172.32.0.1/status');
    expect(sanitizePublicSourceUrl('https://[2606:4700:4700::1111]/dns-query')).toBe(
      'https://[2606:4700:4700::1111]/dns-query',
    );
  });

  it('rejects unsafe schemes, credentials, internal hostnames, non-web ports, and private/reserved IPs', () => {
    const unsafe = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'https://user:pass@example.com/',
      'https://example.com:6379/',
      'http://localhost:8787/',
      'http://sub.localhost/api',
      'http://printer.local/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://redis/',
      'http://127.0.0.1/',
      'http://0.0.0.0/',
      'http://10.0.0.5/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://0x7f000001/',
      'http://2130706433/',
      'http://[::1]/',
      'http://[::]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://[fd12:3456:789a::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[2001:db8::1]/',
    ];

    for (const candidate of unsafe) {
      expect(sanitizePublicSourceUrl(candidate), candidate).toBeNull();
    }
  });
});

describe('searchWeb', () => {
  it('rejects empty and overlong queries without making network calls', async () => {
    const fetchMock = vi.fn<FetchLike>();

    const emptyRes = await searchWeb('   ', { fetchImpl: fetchMock });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.errorCode).toBe('INVALID_QUERY');
    expect(emptyRes.stepsUsed).toBe(0);
    expect(emptyRes.pageTextExtracted).toBe(false);
    expect(emptyRes.pageExtractionGap).toBe(PAGE_EXTRACTION_GAP_EXPLANATION);
    expect(fetchMock).not.toHaveBeenCalled();

    const longRes = await searchWeb('a'.repeat(300), { fetchImpl: fetchMock });
    expect(longRes.ok).toBe(false);
    expect(longRes.errorCode).toBe('INVALID_QUERY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses fixed official DuckDuckGo Instant Answer API first and stops at step 1 when results exist', async () => {
    const calls: Array<{ url: string; redirect?: string }> = [];
    const fetchMock: FetchLike = async (url, init) => {
      calls.push({ url, redirect: init?.redirect });
      return new Response(
        JSON.stringify({
          Heading: 'Cloudflare Workers',
          AbstractText: 'Cloudflare Workers provides a serverless execution environment.',
          AbstractURL: 'https://developers.cloudflare.com/workers/',
          AbstractSource: 'Cloudflare Docs',
          Results: [
            {
              FirstURL: 'https://workers.cloudflare.com/',
              Text: 'Workers Home - Build serverless applications',
            },
          ],
          RelatedTopics: [
            {
              FirstURL: 'http://169.254.169.254/latest/meta-data/',
              Text: 'Should be filtered out as SSRF URL',
            },
            {
              Name: 'Docs',
              Topics: [
                {
                  FirstURL: 'https://developers.cloudflare.com/workers/runtime-apis/fetch/',
                  Text: 'Fetch API - Make outbound HTTP requests\u0007',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await searchWeb('cloudflare workers', { fetchImpl: fetchMock, maxResults: 5 });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('duckduckgo');
    expect(res.stepsUsed).toBe(1);
    expect(res.pageTextExtracted).toBe(false);
    expect(res.pageExtractionGap).toContain('DNS rebinding');
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(`${DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT}?`)).toBe(true);
    expect(calls[0].url).toContain('no_redirect=1');
    expect(calls[0].redirect).toBe('manual');

    expect(res.results).toEqual([
      {
        title: 'Cloudflare Workers',
        url: 'https://developers.cloudflare.com/workers/',
        snippet: 'Cloudflare Workers provides a serverless execution environment.',
        source: 'duckduckgo_instant_answer',
      },
      {
        title: 'Workers Home',
        url: 'https://workers.cloudflare.com/',
        snippet: 'Workers Home - Build serverless applications',
        source: 'duckduckgo_instant_answer',
      },
      {
        title: 'Fetch API',
        url: 'https://developers.cloudflare.com/workers/runtime-apis/fetch/',
        snippet: 'Fetch API - Make outbound HTTP requests',
        source: 'duckduckgo_instant_answer',
      },
    ]);
  });

  it('falls back to fixed DuckDuckGo HTML search (bounded step 2), unwraps uddg URLs locally, and skips ads/unsafe URLs', async () => {
    const calledUrls: string[] = [];
    const htmlPage = `
      <!doctype html>
      <html>
        <body>
          <div class="result results_links results_links_deep result--ad">
            <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Sponsored Ad</a>
            <a class="result__snippet" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Buy now</a>
          </div>
          <div class="result results_links results_links_deep web-result">
            <h2 class="result__title">
              <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.typescriptlang.org%2Fdocs%2F&amp;rut=123">TypeScript &amp; Docs</a>
            </h2>
            <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.typescriptlang.org%2Fdocs%2F">Typed <b>JavaScript</b> at any scale &mdash; official docs.</a>
          </div>
          <div class="result results_links results_links_deep web-result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1%3A8080%2Fadmin">Local SSRF Link</a>
            <div class="result__snippet">Should be dropped</div>
          </div>
          <div class="result results_links results_links_deep web-result">
            <a class="result__a" href="https://nodejs.org/en">Node.js &#39;Official&#39; Site</a>
            <div class="result__snippet">Run JavaScript everywhere.</div>
          </div>
        </body>
      </html>
    `;

    const fetchMock: FetchLike = async (url, init) => {
      calledUrls.push(url);
      expect(init?.redirect).toBe('manual');
      if (url.startsWith(DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT)) {
        return new Response(
          JSON.stringify({ AbstractText: '', AbstractURL: '', Results: [], RelatedTopics: [] }),
          { status: 200 },
        );
      }
      if (url.startsWith(DUCKDUCKGO_HTML_ENDPOINT)) {
        return new Response(htmlPage, { status: 200 });
      }
      throw new Error(`Unexpected outbound fetch to non-DuckDuckGo URL: ${url}`);
    };

    const res = await searchWeb('typescript docs', { fetchImpl: fetchMock, maxResults: 5 });

    expect(res.ok).toBe(true);
    expect(res.stepsUsed).toBe(2);
    expect(res.pageTextExtracted).toBe(false);
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[0].startsWith(DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT)).toBe(true);
    expect(calledUrls[1].startsWith(DUCKDUCKGO_HTML_ENDPOINT)).toBe(true);

    expect(res.results).toEqual([
      {
        title: 'TypeScript & Docs',
        url: 'https://www.typescriptlang.org/docs/',
        snippet: 'Typed JavaScript at any scale — official docs.',
        source: 'duckduckgo_html',
      },
      {
        title: "Node.js 'Official' Site",
        url: 'https://nodejs.org/en',
        snippet: 'Run JavaScript everywhere.',
        source: 'duckduckgo_html',
      },
    ]);
  });

  it('blocks HTTP redirects rather than following them', async () => {
    const fetchMock: FetchLike = async (_url, init) => {
      expect(init?.redirect).toBe('manual');
      return {
        ok: false,
        status: 302,
        type: 'opaqueredirect',
        headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
        body: null,
        text: async () => '',
      };
    };

    const res = await searchWeb('redirect test', { fetchImpl: fetchMock });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('REDIRECT_BLOCKED');
    expect(res.stepsUsed).toBe(1);
    expect(res.results).toEqual([]);
  });

  it('enforces bounded response size via Content-Length and streaming reader cancellation', async () => {
    // Case 1: Content-Length header exceeds limit
    const headerFetch: FetchLike = async () =>
      new Response('{"AbstractText":"ok"}', {
        status: 200,
        headers: { 'content-length': '999999' },
      });

    const headerRes = await searchWeb('oversized header', {
      fetchImpl: headerFetch,
      maxResponseBytes: 1024,
    });
    expect(headerRes.ok).toBe(false);
    expect(headerRes.errorCode).toBe('RESPONSE_TOO_LARGE');

    // Case 2: Streaming body exceeds limit without Content-Length
    let cancelled = false;
    const streamFetch: FetchLike = async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(600).fill(65));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    };

    const streamRes = await searchWeb('oversized stream', {
      fetchImpl: streamFetch,
      maxResponseBytes: 1024,
    });
    expect(streamRes.ok).toBe(false);
    expect(streamRes.errorCode).toBe('RESPONSE_TOO_LARGE');
    expect(cancelled).toBe(true);
  });

  it('enforces bounded timeout via AbortSignal', async () => {
    const slowFetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });

    const res = await searchWeb('slow query', {
      fetchImpl: slowFetch,
      timeoutMs: 100,
    });

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('TIMEOUT');
    expect(res.stepsUsed).toBe(1);
  });

  it('fails closed without bypassing when DuckDuckGo returns an anti-bot challenge', async () => {
    const challengeFetch: FetchLike = async (url) => {
      if (url.startsWith(DUCKDUCKGO_INSTANT_ANSWER_ENDPOINT)) {
        return new Response(JSON.stringify({ Results: [], RelatedTopics: [] }), { status: 200 });
      }
      return new Response(
        '<html><body><div class="anomaly-modal">Bots use DuckDuckGo too</div></body></html>',
        { status: 202 },
      );
    };

    const res = await searchWeb('challenge query', { fetchImpl: challengeFetch });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('CHALLENGE_BLOCKED');
    expect(res.stepsUsed).toBe(2);
    expect(res.results).toEqual([]);
  });

  it('supports single-argument searchWeb(query) using global fetch for parent integration', async () => {
    const globalFetchMock = vi.fn<FetchLike>(async () =>
      new Response(
        JSON.stringify({
          Heading: 'Vitest',
          AbstractText: 'Next generation testing framework powered by Vite.',
          AbstractURL: 'https://vitest.dev/',
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', globalFetchMock);

    const res = await searchWeb('vitest');
    expect(res.ok).toBe(true);
    expect(res.results[0]).toEqual({
      title: 'Vitest',
      url: 'https://vitest.dev/',
      snippet: 'Next generation testing framework powered by Vite.',
      source: 'duckduckgo_instant_answer',
    });
    expect(globalFetchMock).toHaveBeenCalledTimes(1);
  });
});

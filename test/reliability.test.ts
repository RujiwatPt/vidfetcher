import { describe, expect, it } from 'bun:test';
import { app } from '../src/server.ts';
import { normalizeInputUrl, isPrivateHost, UrlValidationError } from '../src/services/url-utils.ts';
import { rewriteHlsPlaylist } from '../src/services/proxy-service.ts';
import { ExtractorUtils } from '../src/extractors/base.ts';
import { VideoExtractionPipeline } from '../src/extractors/pipeline.ts';
import { parseJsonLd } from '../src/extractors/jsonld-extractor.ts';

const originalFetch = globalThis.fetch;

async function withMock<T>(mock: (...args: any[]) => any, fn: () => Promise<T>): Promise<T> {
  globalThis.fetch = mock as any;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

function post(body: unknown, query = '') {
  return app.fetch(
    new Request('http://localhost:3000/api/fetch' + query, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    })
  );
}

describe('URL normalization', () => {
  it('adds https:// when the scheme is missing', () => {
    expect(normalizeInputUrl('example.com/watch').href).toBe('https://example.com/watch');
  });

  it('strips quotes, angle brackets, whitespace and zero-width characters', () => {
    expect(normalizeInputUrl('  "<https://example.com/a>" ').href).toBe('https://example.com/a');
    expect(normalizeInputUrl('\u200Bhttps://example.com/b').href).toBe('https://example.com/b');
  });

  it('handles scheme-relative URLs and drops fragments', () => {
    expect(normalizeInputUrl('//example.com/x#frag').href).toBe('https://example.com/x');
  });

  it('rejects non-http schemes, credentials, spaces and junk', () => {
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com/a', 'https://u:p@example.com/', 'exa mple.com', 'hello']) {
      expect(throws(() => normalizeInputUrl(bad))).toBe(true);
    }
    expect(throws(() => normalizeInputUrl(42))).toBe(true);
    expect(UrlValidationError).toBeDefined();
  });

  it('detects private and loopback hosts', () => {
    for (const h of ['http://localhost/', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://192.168.0.1/', 'http://172.16.5.5/', 'http://169.254.169.254/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://printer.local/']) {
      expect(isPrivateHost(new URL(h))).toBe(true);
    }
    for (const h of ['https://example.com/', 'https://8.8.8.8/', 'https://172.15.0.1/']) {
      expect(isPrivateHost(new URL(h))).toBe(false);
    }
  });
});

describe('API validation and errors', () => {
  it('returns 400 JSON for null bodies and non-string urls', async () => {
    let res = await post('null');
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_BODY');

    res = await post({ url: 5 });
    expect(res.status).toBe(400);
    expect((await res.json()).success).toBe(false);
  });

  it('returns 400 INVALID_JSON for malformed JSON', async () => {
    const res = await post('{nope');
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_JSON');
  });

  it('blocks private addresses with 400', async () => {
    const res = await post({ url: 'http://127.0.0.1:8080/admin' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PRIVATE_ADDRESS_BLOCKED');
  });

  it('returns 405 for unsupported methods and 404 JSON for unknown API routes', async () => {
    let res = await app.fetch(new Request('http://localhost:3000/api/fetch', { method: 'PUT' }));
    expect(res.status).toBe(405);
    res = await app.fetch(new Request('http://localhost:3000/api/probe', { method: 'POST' }));
    expect(res.status).toBe(405);
    res = await app.fetch(new Request('http://localhost:3000/api/nope'));
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('NOT_FOUND');
  });

  it('adds CORS headers to API responses, including errors', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('normalizes scheme-less input before fetching', async () => {
    let seen = '';
    globalThis.fetch = (async (input: any) => {
      seen = typeof input === 'string' ? input : input.url;
      return new Response('<html><title>T</title><video src="/v.mp4"></video></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }) as any;
    const res = await post({ url: 'normalize-test.example/page' }, '?refresh=1');
    expect(res.status).toBe(200);
    expect(seen).toBe('https://normalize-test.example/page');
    const data = await res.json();
    expect(data.videos[0].url).toBe('https://normalize-test.example/v.mp4');
  });

  it('returns the media itself when the URL is a direct video file', async () => {
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0, 0, 0, 24]), { status: 200, headers: { 'content-type': 'video/mp4' } })) as any;
    const res = await post({ url: 'https://direct.example/movie.mp4' }, '?refresh=1');
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.videos.length).toBe(1);
    expect(data.videos[0].format).toBe('mp4');
    expect(data.videos[0].sourceType).toBe('direct_url');
  });

  it('maps upstream 404 and 403 to structured errors', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 404, statusText: 'Not Found' })) as any;
    let res = await post({ url: 'https://missing.example/x' }, '?refresh=1');
    expect(res.status).toBe(502);
    let data = await res.json();
    expect(data.code).toBe('PAGE_NOT_FOUND');
    expect(data.upstreamStatus).toBe(404);

    globalThis.fetch = (async () => new Response('denied', { status: 403 })) as any;
    res = await post({ url: 'https://denied.example/x' }, '?refresh=1');
    data = await res.json();
    expect(data.code).toBe('ACCESS_DENIED');
  });

  it('retries transient upstream errors with backoff and then succeeds', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls < 3) return new Response('busy', { status: 503 });
      return new Response('<video src="https://retry.example/a.mp4"></video>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }) as any;
    const res = await post({ url: 'https://retry.example/page' }, '?refresh=1');
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
  });

  it('gives up after retries on persistent 503', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('busy', { status: 503 });
    }) as any;
    const res = await post({ url: 'https://down.example/page' }, '?refresh=1');
    expect(res.status).toBe(502);
    expect(calls).toBe(3);
  });

  it('reports timeouts as 504 UPSTREAM_TIMEOUT', async () => {
    globalThis.fetch = (async () => {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      throw e;
    }) as any;
    const res = await post({ url: 'https://slow.example/page' }, '?refresh=1');
    expect(res.status).toBe(504);
    expect((await res.json()).code).toBe('UPSTREAM_TIMEOUT');
  });

  it('rejects oversized pages', async () => {
    globalThis.fetch = (async () =>
      new Response('<html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-length': String(50 * 1024 * 1024) }
      })) as any;
    const res = await post({ url: 'https://huge.example/page' }, '?refresh=1');
    expect((await res.json()).code).toBe('RESPONSE_TOO_LARGE');
  });

  it('caches successful extractions briefly and honours refresh=1', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('<video src="https://cache.example/a.mp4"></video>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }) as any;
    await post({ url: 'https://cache.example/page' }, '?refresh=1');
    const second = await post({ url: 'https://cache.example/page' });
    expect(second.headers.get('X-Cache')).toBe('HIT');
    expect((await second.json()).cached).toBe(true);
    expect(calls).toBe(1);
    await post({ url: 'https://cache.example/page' }, '?refresh=1');
    expect(calls).toBe(2);
  });
});

describe('Proxy and probe hardening', () => {
  it('blocks proxying private addresses', async () => {
    const res = await app.fetch(
      new Request('http://localhost:3000/api/proxy?url=' + encodeURIComponent('http://169.254.169.254/latest/meta-data'))
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PRIVATE_ADDRESS_BLOCKED');
  });

  it('rewrites relative and absolute HLS URIs through the proxy', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio/eng.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000',
      'v/720.m3u8',
      '#EXTINF:4,',
      'https://cdn.example/abs/seg1.ts',
      '#EXT-X-KEY:METHOD=AES-128,URI="../key.bin"',
      ''
    ].join('\n');

    globalThis.fetch = (async () =>
      new Response(playlist, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })) as any;

    const res = await app.fetch(
      new Request(
        'http://localhost:3000/api/proxy?url=' +
          encodeURIComponent('https://cdn.example/hls/master.m3u8') +
          '&referer=' +
          encodeURIComponent('https://site.example/watch')
      )
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example/hls/v/720.m3u8'));
    expect(text).toContain('URI="/api/proxy?url=' + encodeURIComponent('https://cdn.example/hls/audio/eng.m3u8'));
    expect(text).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example/abs/seg1.ts'));
    expect(text).toContain(encodeURIComponent('https://cdn.example/key.bin'));
    expect(text).toContain('referer=' + encodeURIComponent('https://site.example/watch'));
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('forwards range requests and returns upstream errors as JSON', async () => {
    let rangeSeen: string | null = null;
    globalThis.fetch = (async (_input: any, init?: any) => {
      rangeSeen = new Headers(init?.headers).get('range');
      return new Response('xx', {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1/10' }
      });
    }) as any;
    let res = await app.fetch(
      new Request('http://localhost:3000/api/proxy?url=' + encodeURIComponent('https://cdn.example/a.mp4'), {
        headers: { Range: 'bytes=0-1' }
      })
    );
    expect(res.status).toBe(206);
    expect(rangeSeen as any).toBe('bytes=0-1');

    globalThis.fetch = (async () => new Response('gone', { status: 403, statusText: 'Forbidden' })) as any;
    res = await app.fetch(new Request('http://localhost:3000/api/proxy?url=' + encodeURIComponent('https://cdn.example/b.mp4')));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('UPSTREAM_HTTP_ERROR');
  });

  it('probe reports invalid and private URLs without throwing', async () => {
    let res = await app.fetch(new Request('http://localhost:3000/api/probe?url=' + encodeURIComponent('javascript:alert(1)')));
    expect(res.status).toBe(200);
    let data = await res.json();
    expect(data.isPlayable).toBe(false);
    expect(data.error).toBeTruthy();

    res = await app.fetch(new Request('http://localhost:3000/api/probe?url=' + encodeURIComponent('http://localhost/')));
    data = await res.json();
    expect(data.error).toContain('private');
  });

  it('rewriteHlsPlaylist leaves comments untouched', () => {
    const out = rewriteHlsPlaylist('#EXTM3U\n#EXT-X-VERSION:3\nseg.ts\n', 'https://x.example/p/list.m3u8');
    expect(out).toContain('#EXT-X-VERSION:3');
    expect(out).toContain(encodeURIComponent('https://x.example/p/seg.ts'));
  });
});

describe('Parser robustness', () => {
  it('decodes HTML entities in URLs', () => {
    expect(ExtractorUtils.resolveUrl('/v.mp4?a=1&amp;b=2', 'https://example.com/')).toBe('https://example.com/v.mp4?a=1&b=2');
  });

  it('rejects blob:, file: and mailto: URLs', () => {
    expect(ExtractorUtils.resolveUrl('blob:https://example.com/uuid', 'https://example.com/')).toBeNull();
    expect(ExtractorUtils.resolveUrl('file:///tmp/a.mp4', 'https://example.com/')).toBeNull();
  });

  it('parses JSON-LD wrapped in HTML comments or with trailing commas', () => {
    expect(parseJsonLd('<!-- {"a":1} -->')).toEqual({ a: 1 });
    expect(parseJsonLd('{"a":1,}')).toEqual({ a: 1 });
    expect(parseJsonLd('{bad')).toBeUndefined();
  });

  it('extracts VideoObject contentUrl given as an array and commented JSON-LD', async () => {
    const html = `
      <script type="application/ld+json"><!--
      {"@type":"VideoObject","name":"Array video","contentUrl":["https://cdn.example/one.mp4","https://cdn.example/two.webm"],}
      --></script>`;
    const result = await new VideoExtractionPipeline().process(html, 'https://example.com/', 'https://example.com/', 200);
    const urls = result.videos.map((v) => v.url);
    expect(urls).toContain('https://cdn.example/one.mp4');
    expect(urls).toContain('https://cdn.example/two.webm');
    expect(result.warnings).toEqual([]);
  });

  it('keeps working when one extractor throws', async () => {
    const throwing = {
      name: 'Broken',
      extract() {
        throw new Error('boom');
      }
    };
    const ok = {
      name: 'OK',
      extract() {
        return [
          {
            id: 'x',
            url: 'https://example.com/a.mp4',
            originalUrl: 'a.mp4',
            sourceType: 'anchor_link' as const,
            format: 'mp4' as const,
            confidence: 50,
            context: '',
            isDirectStream: true
          }
        ];
      }
    };
    const result = await new VideoExtractionPipeline([throwing, ok]).process('<html></html>', 'https://example.com/', 'https://example.com/', 200);
    expect(result.videos.length).toBe(1);
    expect(result.warnings[0]).toContain('Broken failed');
  });
});

describe('Page title', () => {
  it('ignores <title> elements inside inline SVG and decodes entities', async () => {
    const html = `<html><head><title>&lt;video&gt; embed - MDN</title></head><body>
      <svg><title>MDN</title></svg><svg><title>Mozilla</title></svg></body></html>`;
    const result = await new VideoExtractionPipeline().process(html, 'https://example.com/', 'https://example.com/', 200);
    expect(result.metadata.title).toBe('<video> embed - MDN');
  });
});

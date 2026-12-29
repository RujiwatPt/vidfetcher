import { VideoExtractionPipeline } from './extractors/pipeline.ts';
import { ExtractorUtils } from './extractors/base.ts';
import { HttpClient, UpstreamError } from './services/http-client.ts';
import { ProbeService } from './services/probe-service.ts';
import { ProxyService } from './services/proxy-service.ts';
import { UrlValidationError, assertPublicUrl, normalizeInputUrl } from './services/url-utils.ts';
import type { VideoCandidate } from './types/video.ts';

const pipeline = new VideoExtractionPipeline();
const PORT = Number(process.env.PORT) || 3000;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, Accept',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition',
  'Access-Control-Max-Age': '86400'
};

const MAX_BODY_BYTES = 16 * 1024;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 100;

interface CacheEntry {
  expires: number;
  payload: unknown;
}
const extractionCache = new Map<string, CacheEntry>();

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function jsonError(error: string, status: number, code: string, extra?: Record<string, unknown>): Response {
  return Response.json({ success: false, error, code, ...(extra || {}) }, { status });
}

function methodNotAllowed(allowed: string): Response {
  const res = jsonError(`Method not allowed. Use ${allowed}.`, 405, 'METHOD_NOT_ALLOWED');
  res.headers.set('Allow', `${allowed}, OPTIONS`);
  return res;
}

function cacheGet(key: string): unknown | undefined {
  const entry = extractionCache.get(key);
  if (!entry) return undefined;
  if (entry.expires < Date.now()) {
    extractionCache.delete(key);
    return undefined;
  }
  return entry.payload;
}

function cacheSet(key: string, payload: unknown): void {
  if (extractionCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = extractionCache.keys().next().value;
    if (oldest !== undefined) extractionCache.delete(oldest);
  }
  extractionCache.set(key, { expires: Date.now() + CACHE_TTL_MS, payload });
}

/** Builds a result for URLs that point straight at a media file or manifest. */
function directMediaResult(requestedUrl: string, finalUrl: string, statusCode: number, contentType?: string) {
  const format = ExtractorUtils.inferFormat(finalUrl, contentType);
  const video: VideoCandidate = {
    id: ExtractorUtils.generateCandidateId(finalUrl, 'direct_url'),
    url: finalUrl,
    originalUrl: requestedUrl,
    sourceType: 'direct_url',
    format: format === 'unknown' ? 'mp4' : format,
    mimeType: contentType?.split(';')[0]?.trim(),
    title: ExtractorUtils.extractTitleFromUrl(finalUrl),
    confidence: 100,
    context: 'The URL points directly to a media file or stream manifest',
    isDirectStream: true
  };
  return {
    success: true,
    metadata: {
      requestedUrl,
      finalUrl,
      title: video.title || new URL(finalUrl).hostname,
      siteName: new URL(finalUrl).hostname,
      statusCode,
      contentType,
      fetchedAt: new Date().toISOString()
    },
    videos: [video],
    stats: {
      totalFound: 1,
      directPlayable: 1,
      hlsStreams: video.format === 'm3u8' ? 1 : 0,
      dashStreams: video.format === 'mpd' ? 1 : 0,
      embeds: 0,
      scanDurationMs: 0
    },
    rawInspector: { videoElements: [], metaTags: [], jsonLdObjects: [], iframes: [], scriptMatches: [] }
  };
}

async function handleFetch(req: Request, url: URL): Promise<Response> {
  let rawUrl: unknown;

  if (req.method === 'GET') {
    rawUrl = url.searchParams.get('url') ?? '';
  } else if (req.method === 'POST') {
    const declared = Number(req.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return jsonError('Request body is too large', 413, 'BODY_TOO_LARGE');
    }
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) {
      return jsonError('Request body is too large', 413, 'BODY_TOO_LARGE');
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // Allow form submissions and plain-text bodies as a fallback
      const ct = req.headers.get('content-type') || '';
      if (ct.includes('application/x-www-form-urlencoded')) {
        body = { url: new URLSearchParams(text).get('url') ?? '' };
      } else {
        return jsonError('Invalid JSON payload', 400, 'INVALID_JSON');
      }
    }
    if (typeof body === 'string') {
      rawUrl = body;
    } else if (body && typeof body === 'object' && !Array.isArray(body)) {
      rawUrl = (body as { url?: unknown }).url ?? '';
    } else {
      return jsonError('Request body must be a JSON object like {"url": "https://..."}', 400, 'INVALID_BODY');
    }
  } else {
    return methodNotAllowed('POST, GET');
  }

  if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === 'string' && !rawUrl.trim())) {
    return jsonError('Target URL is required', 400, 'URL_REQUIRED');
  }

  let target: URL;
  try {
    target = normalizeInputUrl(rawUrl);
    assertPublicUrl(target);
  } catch (err) {
    if (err instanceof UrlValidationError) return jsonError(err.message, err.status, err.code);
    return jsonError('Invalid URL', 400, 'INVALID_URL');
  }

  const noCache = url.searchParams.get('refresh') === '1';
  const cacheKey = target.href;
  if (!noCache) {
    const cached = cacheGet(cacheKey);
    if (cached) {
      const res = Response.json({ ...(cached as object), cached: true });
      res.headers.set('X-Cache', 'HIT');
      return res;
    }
  }

  try {
    const pageData = await HttpClient.fetchPage(target);

    let payload: Record<string, unknown>;
    if (pageData.isMedia) {
      payload = directMediaResult(target.href, pageData.finalUrl, pageData.statusCode, pageData.contentType);
    } else {
      const extraction = await pipeline.process(
        pageData.html,
        target.href,
        pageData.finalUrl,
        pageData.statusCode,
        pageData.contentType
      );
      payload = {
        success: true,
        metadata: extraction.metadata,
        videos: extraction.videos,
        stats: extraction.stats,
        rawInspector: extraction.rawInspector,
        warnings: extraction.warnings
      };
    }

    cacheSet(cacheKey, payload);
    const res = Response.json({ ...payload, cached: false });
    res.headers.set('X-Cache', 'MISS');
    return res;
  } catch (err: unknown) {
    if (err instanceof UrlValidationError) return jsonError(err.message, err.status, err.code);
    if (err instanceof UpstreamError) {
      return jsonError(err.message, err.status, err.code, err.upstreamStatus ? { upstreamStatus: err.upstreamStatus } : undefined);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/Invalid URL provided|Only HTTP/.test(msg)) return jsonError(msg, 400, 'INVALID_URL');
    return jsonError(msg, 502, 'UPSTREAM_ERROR');
  }
}

async function handleProbe(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed('GET');
  const videoUrl = url.searchParams.get('url');
  const referer = url.searchParams.get('referer') || undefined;
  if (!videoUrl || !videoUrl.trim()) {
    return jsonError('Video URL is required', 400, 'URL_REQUIRED');
  }
  const probeResult = await ProbeService.probeUrl(videoUrl, referer);
  return Response.json(probeResult);
}

async function handleProxy(req: Request, url: URL): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed('GET');
  const videoUrl = url.searchParams.get('url');
  const referer = url.searchParams.get('referer') || undefined;
  const filename = url.searchParams.get('filename') || undefined;
  const isDownload = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';

  if (!videoUrl || !videoUrl.trim()) {
    return jsonError('Video URL query parameter is required', 400, 'URL_REQUIRED');
  }

  return await ProxyService.proxyStream(videoUrl, req, referer, filename, isDownload);
}

export const app = {
  async fetch(req: Request): Promise<Response> {
    return withCors(await route(req));
  }
};

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  try {
    if (path === '/api/health') {
      return Response.json({
        status: 'ok',
        uptime: typeof process !== 'undefined' && typeof process.uptime === 'function' ? process.uptime() : 0,
        timestamp: new Date().toISOString()
      });
    }

    if (path === '/api/fetch') {
      return await handleFetch(req, url);
    }

    if (path === '/api/probe') {
      return await handleProbe(req, url);
    }

    if (path === '/api/proxy') {
      return await handleProxy(req, url);
    }

    if (path.startsWith('/api/')) {
      return jsonError('Unknown API endpoint', 404, 'NOT_FOUND');
    }

    // Static file serving for Frontend (Bun runtime fallback)
    if (typeof Bun !== 'undefined' && typeof Bun.file === 'function') {
      const staticFiles: Record<string, string> = {
        '/': 'text/html; charset=utf-8',
        '/index.html': 'text/html; charset=utf-8',
        '/app.css': 'text/css; charset=utf-8',
        '/app.js': 'application/javascript; charset=utf-8',
        '/favicon.svg': 'image/svg+xml',
        '/favicon.ico': 'image/svg+xml'
      };
      const ct = staticFiles[path];
      if (ct) {
        const filePath = path === '/' || path === '/favicon.ico' ? (path === '/' ? './public/index.html' : './public/favicon.svg') : `./public${path}`;
        const file = Bun.file(filePath);
        if (await file.exists()) {
          return new Response(file, { headers: { 'Content-Type': ct } });
        }
      }
    }

    return new Response('Not Found', { status: 404 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonError(`Internal Server Error: ${msg}`, 500, 'INTERNAL_ERROR');
  }
}

// Start server when run directly under Bun
if (import.meta.main && typeof Bun !== 'undefined' && typeof Bun.serve === 'function') {
  const server = Bun.serve({
    port: PORT,
    fetch: app.fetch
  });

  console.log(`Video Fetcher running at http://localhost:${server.port}`);
}

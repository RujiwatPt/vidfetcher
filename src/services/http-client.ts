import { UrlValidationError, assertPublicUrl, normalizeInputUrl } from './url-utils.ts';

export interface FetchPageResult {
  html: string;
  finalUrl: string;
  statusCode: number;
  contentType?: string;
  /** True when the URL itself is a media file / manifest rather than an HTML page. */
  isMedia?: boolean;
  /** Number of upstream attempts made (including retries). */
  attempts?: number;
}

export interface FetchPageOptions {
  timeoutMs?: number;
  maxRetries?: number;
  maxBytes?: number;
  /** Base backoff delay in ms (tests can set 0). */
  retryDelayMs?: number;
}

/** Error carrying an HTTP status and machine-readable code for API responses. */
export class UpstreamError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly upstreamStatus?: number;

  constructor(message: string, status: number, code: string, upstreamStatus?: number) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB of HTML is plenty; protects Worker memory
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

export function buildBrowserHeaders(url: URL, accept: string): Headers {
  return new Headers({
    'User-Agent': USER_AGENT,
    Accept: accept,
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Upgrade-Insecure-Requests': '1',
    Referer: `${url.protocol}//${url.host}/`
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isMediaContentType(contentType: string | undefined, url: string): boolean {
  const ct = (contentType || '').toLowerCase().split(';')[0]!.trim();
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return true;
  if (ct.includes('mpegurl') || ct.includes('dash+xml')) return true;
  if ((ct === 'application/octet-stream' || ct === 'binary/octet-stream' || ct === '') && /\.(mp4|webm|m3u8|mpd|mov|mkv|ogv|ogg)(\?|$)/i.test(url)) {
    return true;
  }
  return false;
}

function isHtmlLike(contentType: string | undefined): boolean {
  const ct = (contentType || '').toLowerCase();
  if (!ct) return true;
  return (
    ct.includes('html') ||
    ct.includes('xml') ||
    ct.includes('text/plain') ||
    ct.includes('json') ||
    ct.includes('javascript')
  );
}

/** Reads a response body as text, enforcing a byte cap and honouring the declared charset. */
async function readTextLimited(response: Response, maxBytes: number, contentType?: string): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new UpstreamError(
      `The page is too large to analyze (${Math.round(declared / 1024 / 1024)} MB, limit ${Math.round(maxBytes / 1024 / 1024)} MB)`,
      502,
      'RESPONSE_TOO_LARGE'
    );
  }

  const chunks: Uint8Array[] = [];
  let total = 0;

  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new UpstreamError(
              `The page is too large to analyze (limit ${Math.round(maxBytes / 1024 / 1024)} MB)`,
              502,
              'RESPONSE_TOO_LARGE'
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock?.();
    }
  }

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }

  let charset = contentType?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1];
  if (!charset) {
    // Sniff <meta charset> from the first bytes
    const head = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, 2048));
    charset =
      head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1] ||
      head.match(/<\?xml[^>]+encoding\s*=\s*["']([\w-]+)/i)?.[1];
  }

  try {
    return new TextDecoder(charset || 'utf-8', { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
}

function parseRetryAfter(response: Response): number | undefined {
  const ra = response.headers.get('retry-after');
  if (!ra) return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return Math.min(Math.max(secs * 1000, 0), 5000);
  const date = Date.parse(ra);
  if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), 5000);
  return undefined;
}

export class HttpClient {
  /**
   * Fetches a page with timeout, bounded retries with backoff for transient failures,
   * redirect validation, response size limits and charset-aware decoding.
   */
  public static async fetchPage(url: string | URL, options: FetchPageOptions | number = {}): Promise<FetchPageResult> {
    const opts: FetchPageOptions = typeof options === 'number' ? { timeoutMs: options } : options;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const retryDelayMs = opts.retryDelayMs ?? 400;

    const targetUrl = url instanceof URL ? url : normalizeInputUrl(url);
    assertPublicUrl(targetUrl);

    let lastError: UpstreamError | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        const backoff = retryDelayMs * Math.pow(2, attempt - 1) + Math.random() * retryDelayMs * 0.25;
        await sleep(backoff);
      }

      try {
        const result = await this.executeFetch(targetUrl, timeoutMs, maxBytes);
        result.attempts = attempt + 1;
        return result;
      } catch (err: unknown) {
        if (err instanceof UrlValidationError) throw err;
        const upstream = err instanceof UpstreamError ? err : this.wrapNetworkError(err, targetUrl);
        lastError = upstream;
        const retryable = upstream.code === 'NETWORK_ERROR' || upstream.code === 'UPSTREAM_RETRYABLE';
        if (!retryable || attempt === maxRetries) {
          throw upstream;
        }
      }
    }

    throw lastError ?? new UpstreamError('Failed to fetch page', 502, 'UPSTREAM_ERROR');
  }

  private static wrapNetworkError(err: unknown, url: URL): UpstreamError {
    const msg = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : '';
    if (name === 'AbortError' || name === 'TimeoutError' || /abort/i.test(msg)) {
      return new UpstreamError(`The website ${url.hostname} took too long to respond`, 504, 'UPSTREAM_TIMEOUT');
    }
    if (/too many redirects/i.test(msg)) {
      return new UpstreamError('The website redirected too many times', 502, 'TOO_MANY_REDIRECTS');
    }
    return new UpstreamError(`Could not reach ${url.hostname}: ${msg}`, 502, 'NETWORK_ERROR');
  }

  private static async executeFetch(targetUrl: URL, timeoutMs: number, maxBytes: number): Promise<FetchPageResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetch(targetUrl.href, {
        method: 'GET',
        headers: buildBrowserHeaders(
          targetUrl,
          'text/html,application/xhtml+xml,application/xml;q=0.9,application/vnd.apple.mpegurl,*/*;q=0.8'
        ),
        signal: controller.signal,
        redirect: 'follow'
      });

      const finalUrl = response.url || targetUrl.href;

      // Guard against redirects that land on private addresses
      try {
        assertPublicUrl(new URL(finalUrl));
      } catch (e) {
        await response.body?.cancel().catch(() => {});
        throw e;
      }

      if (!response.ok && response.status !== 304) {
        await response.body?.cancel().catch(() => {});
        const status = response.status;
        if (RETRYABLE_STATUS.has(status)) {
          const err = new UpstreamError(
            `The website returned a temporary error (HTTP ${status} ${response.statusText})`.trim(),
            502,
            'UPSTREAM_RETRYABLE',
            status
          );
          const wait = parseRetryAfter(response);
          if (wait) await sleep(wait);
          throw err;
        }
        if (status === 404 || status === 410) {
          throw new UpstreamError(`The page was not found (HTTP ${status})`, 502, 'PAGE_NOT_FOUND', status);
        }
        if (status === 401 || status === 403 || status === 451) {
          throw new UpstreamError(
            `The website refused access (HTTP ${status}). It may require a login or block automated requests.`,
            502,
            'ACCESS_DENIED',
            status
          );
        }
        throw new UpstreamError(
          `Failed to fetch page, HTTP status: ${status} ${response.statusText}`.trim(),
          502,
          'UPSTREAM_HTTP_ERROR',
          status
        );
      }

      const contentType = response.headers.get('content-type') || undefined;

      if (isMediaContentType(contentType, finalUrl)) {
        await response.body?.cancel().catch(() => {});
        return { html: '', finalUrl, statusCode: response.status, contentType, isMedia: true };
      }

      if (!isHtmlLike(contentType)) {
        await response.body?.cancel().catch(() => {});
        throw new UpstreamError(
          `The URL returned ${contentType} content, which is not a web page or video`,
          415,
          'UNSUPPORTED_CONTENT_TYPE'
        );
      }

      const html = await readTextLimited(response, maxBytes, contentType);
      return { html, finalUrl, statusCode: response.status, contentType };
    } catch (err: unknown) {
      if (timedOut && !(err instanceof UpstreamError)) {
        throw new UpstreamError(`The website ${targetUrl.hostname} took too long to respond`, 504, 'UPSTREAM_TIMEOUT');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}

import { USER_AGENT } from './http-client.ts';
import { UrlValidationError, assertPublicUrl, normalizeInputUrl } from './url-utils.ts';

const CONNECT_TIMEOUT_MS = 20000;
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;

export class ProxyService {
  /**
   * Proxies a media stream request, supporting range seeking and forced file download.
   * HLS playlists are rewritten so that variant playlists, segments, keys and init maps
   * are also fetched through the proxy (otherwise relative URIs resolve against /api/ and playback fails).
   */
  public static async proxyStream(
    videoUrl: string,
    req: Request,
    referer?: string,
    forcedFilename?: string,
    isDownload?: boolean
  ): Promise<Response> {
    let parsedUrl: URL;
    try {
      parsedUrl = normalizeInputUrl(videoUrl);
      assertPublicUrl(parsedUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid media URL';
      return jsonError(msg, err instanceof UrlValidationError ? err.status : 400, err instanceof UrlValidationError ? err.code : 'INVALID_URL');
    }

    const upstreamHeaders = new Headers({
      'User-Agent': USER_AGENT,
      Accept: '*/*'
    });

    const safeReferer = sanitizeReferer(referer);
    if (safeReferer) {
      upstreamHeaders.set('Referer', safeReferer);
      try {
        upstreamHeaders.set('Origin', new URL(safeReferer).origin);
      } catch {
        // ignore
      }
    }

    const clientRange = req.headers.get('range');
    if (clientRange && /^bytes=/.test(clientRange)) {
      upstreamHeaders.set('Range', clientRange);
    }
    const ifRange = req.headers.get('if-range');
    if (ifRange) upstreamHeaders.set('If-Range', ifRange);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
    // Abort upstream if the client disconnects
    req.signal?.addEventListener?.('abort', () => controller.abort());

    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(parsedUrl.href, {
        method: 'GET',
        headers: upstreamHeaders,
        redirect: 'follow',
        signal: controller.signal
      });
    } catch (err: unknown) {
      clearTimeout(timer);
      const name = err instanceof Error ? err.name : '';
      if (name === 'AbortError') {
        return jsonError('The media server took too long to respond', 504, 'UPSTREAM_TIMEOUT');
      }
      const msg = err instanceof Error ? err.message : String(err);
      return jsonError(`Proxy error: ${msg}`, 502, 'PROXY_ERROR');
    }
    clearTimeout(timer);

    const effectiveUrl = upstreamRes.url || parsedUrl.href;
    try {
      assertPublicUrl(new URL(effectiveUrl));
    } catch {
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError('Requests to local or private network addresses are not allowed', 400, 'PRIVATE_ADDRESS_BLOCKED');
    }

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      await upstreamRes.body?.cancel().catch(() => {});
      return jsonError(
        `Upstream CDN returned status ${upstreamRes.status}: ${upstreamRes.statusText}`.trim(),
        upstreamRes.status >= 400 && upstreamRes.status <= 599 ? upstreamRes.status : 502,
        'UPSTREAM_HTTP_ERROR'
      );
    }

    const responseHeaders = new Headers();
    const copyHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'last-modified',
      'etag',
      'cache-control'
    ];
    for (const h of copyHeaders) {
      const val = upstreamRes.headers.get(h);
      if (val) responseHeaders.set(h, val);
    }

    if (!responseHeaders.has('content-type')) {
      responseHeaders.set('content-type', guessContentType(effectiveUrl));
    }

    responseHeaders.set('Access-Control-Allow-Origin', '*');
    responseHeaders.set('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
    responseHeaders.set(
      'Access-Control-Expose-Headers',
      'Content-Range, Content-Length, Accept-Ranges, Content-Disposition'
    );
    responseHeaders.set('X-Content-Type-Options', 'nosniff');

    const contentType = responseHeaders.get('content-type');
    const isPlaylist = isHlsPlaylist(contentType, effectiveUrl);

    if (isDownload) {
      const filename = forcedFilename
        ? this.sanitizeFilename(forcedFilename, contentType)
        : this.sanitizeFilename(new URL(effectiveUrl).pathname, contentType);
      responseHeaders.set('Content-Disposition', contentDisposition(filename));
    }

    if (isPlaylist && upstreamRes.status === 200) {
      const buf = await upstreamRes.arrayBuffer();
      if (buf.byteLength <= MAX_PLAYLIST_BYTES) {
        const text = new TextDecoder('utf-8').decode(buf);
        if (text.trimStart().startsWith('#EXTM3U')) {
          const rewritten = rewriteHlsPlaylist(text, effectiveUrl, safeReferer);
          responseHeaders.delete('content-length');
          responseHeaders.delete('content-range');
          responseHeaders.set('content-type', 'application/vnd.apple.mpegurl');
          responseHeaders.set('cache-control', 'no-store');
          return new Response(rewritten, { status: 200, headers: responseHeaders });
        }
        return new Response(buf, { status: 200, headers: responseHeaders });
      }
      return new Response(buf, { status: 200, headers: responseHeaders });
    }

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: responseHeaders
    });
  }

  public static sanitizeFilename(path: string, contentType?: string | null): string {
    const raw = path.split('?')[0] || 'video';
    const segments = raw.split('/').filter(Boolean);
    const last = segments.pop() || 'video';
    let clean = last.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[._]+/, '').trim();
    if (!clean) clean = 'video';
    clean = clean.slice(0, 120);

    const hasExt = /\.(mp4|webm|m3u8|mpd|mov|ogg|ogv|mkv|ts|flv|avi|m4s|m4v)$/i.test(clean);
    if (!hasExt) {
      const ext = this.extensionFromMime(contentType);
      clean = `${clean}.${ext}`;
    }
    return clean;
  }

  private static extensionFromMime(contentType?: string | null): string {
    const lower = (contentType || '').toLowerCase();
    if (lower.includes('mpegurl') || lower.includes('x-mpegurl')) return 'm3u8';
    if (lower.includes('dash+xml')) return 'mpd';
    if (lower.includes('webm')) return 'webm';
    if (lower.includes('ogg')) return 'ogg';
    if (lower.includes('quicktime')) return 'mov';
    return 'mp4';
  }
}

function contentDisposition(filename: string): string {
  // ASCII fallback plus RFC 5987 encoded name
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  if (ascii === filename) return `attachment; filename="${ascii}"`;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function guessContentType(url: string): string {
  const lower = url.toLowerCase();
  if (/\.m3u8(\?|$)/.test(lower)) return 'application/vnd.apple.mpegurl';
  if (/\.mpd(\?|$)/.test(lower)) return 'application/dash+xml';
  if (/\.webm(\?|$)/.test(lower)) return 'video/webm';
  if (/\.ts(\?|$)/.test(lower)) return 'video/mp2t';
  if (/\.m4s(\?|$)/.test(lower)) return 'video/iso.segment';
  return 'video/mp4';
}

function isHlsPlaylist(contentType: string | null, url: string): boolean {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('mpegurl')) return true;
  if (/\.m3u8(\?|$)/i.test(url) && !ct.startsWith('video/mp4')) return true;
  return false;
}

export function sanitizeReferer(referer?: string): string | undefined {
  if (!referer) return undefined;
  try {
    const u = new URL(referer);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {
    // ignore invalid referer
  }
  return undefined;
}

function proxied(absolute: string, referer?: string): string {
  let out = `/api/proxy?url=${encodeURIComponent(absolute)}`;
  if (referer) out += `&referer=${encodeURIComponent(referer)}`;
  return out;
}

/**
 * Rewrites an HLS playlist so every URI (variant playlists, segments, EXT-X-KEY, EXT-X-MAP,
 * EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF, EXT-X-PART, etc.) points back at the proxy,
 * resolved against the playlist's final upstream URL.
 */
export function rewriteHlsPlaylist(playlist: string, playlistUrl: string, referer?: string): string {
  const resolve = (uri: string): string => {
    try {
      const abs = new URL(uri.trim(), playlistUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return uri;
      return proxied(abs.href, referer);
    } catch {
      return uri;
    }
  };

  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]*)"/g, (_m, uri: string) => `URI="${resolve(uri)}"`);
      }
      return resolve(trimmed);
    })
    .join('\n');
}

function jsonError(message: string, status: number, code: string): Response {
  return new Response(JSON.stringify({ success: false, error: message, code }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

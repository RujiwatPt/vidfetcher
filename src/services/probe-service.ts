import type { ProbeResult } from '../types/video.ts';
import { USER_AGENT } from './http-client.ts';
import { assertPublicUrl, normalizeInputUrl } from './url-utils.ts';
import { sanitizeReferer } from './proxy-service.ts';

const PROBE_TIMEOUT_MS = 12000;

export class ProbeService {
  /**
   * Probes a candidate URL via HEAD or ranged GET to check responsiveness, Content-Type, and size.
   * Never throws: failures are reported in the result's `error` field.
   */
  public static async probeUrl(videoUrl: string, referer?: string): Promise<ProbeResult> {
    let target: URL;
    try {
      target = normalizeInputUrl(videoUrl);
      assertPublicUrl(target);
    } catch (err) {
      return this.failure(videoUrl, err instanceof Error ? err.message : 'Invalid URL', 'Invalid URL');
    }

    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: '*/*'
    };

    const safeReferer = sanitizeReferer(referer);
    if (safeReferer) headers['Referer'] = safeReferer;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

    try {
      // 1. Try HEAD request
      let response = await fetch(target.href, {
        method: 'HEAD',
        headers,
        redirect: 'follow',
        signal: controller.signal
      }).catch((err) => {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        return null;
      });

      // If HEAD is rejected, unsupported, or hides the length, try a ranged GET
      if (
        !response ||
        response.status === 405 ||
        response.status === 501 ||
        response.status === 403 ||
        response.status === 400 ||
        (response.ok && !response.headers.get('content-length') && !response.headers.get('content-type'))
      ) {
        response = await fetch(target.href, {
          method: 'GET',
          headers: { ...headers, Range: 'bytes=0-1024' },
          redirect: 'follow',
          signal: controller.signal
        });
      }

      // Do not download the body (servers that ignore Range would stream the whole file)
      await response.body?.cancel().catch(() => {});

      if (response.url) {
        try {
          assertPublicUrl(new URL(response.url));
        } catch {
          return this.failure(videoUrl, 'Requests to local or private network addresses are not allowed', 'Blocked');
        }
      }

      const resHeaders: Record<string, string> = {};
      response.headers.forEach((val, key) => {
        resHeaders[key.toLowerCase()] = val;
      });
      // Avoid leaking cookies to API consumers
      delete resHeaders['set-cookie'];

      const contentType = resHeaders['content-type'];
      const rawLength = resHeaders['content-length'];
      const contentRange = resHeaders['content-range'];
      const acceptRanges = resHeaders['accept-ranges'] === 'bytes' || Boolean(contentRange);

      let contentLength: number | undefined;

      if (contentRange) {
        const parts = contentRange.split('/');
        if (parts[1] && parts[1] !== '*') {
          const total = parseInt(parts[1], 10);
          if (!isNaN(total)) contentLength = total;
        }
      }

      // For a 206 partial response, Content-Length is the chunk size, not the file size
      if (contentLength === undefined && rawLength && response.status !== 206) {
        const parsed = parseInt(rawLength, 10);
        if (!isNaN(parsed)) contentLength = parsed;
      }

      const formattedSize = contentLength !== undefined ? this.formatBytes(contentLength) : undefined;
      const isPlayable = response.ok || response.status === 206;

      return {
        url: videoUrl,
        finalUrl: response.url || target.href,
        status: response.status,
        statusText: response.statusText,
        contentType,
        contentLength,
        formattedSize,
        acceptRanges,
        isPlayable,
        headers: resHeaders
      };
    } catch (err: unknown) {
      const name = err instanceof Error ? err.name : '';
      const msg = err instanceof Error ? err.message : String(err);
      if (name === 'AbortError') {
        return this.failure(videoUrl, 'The media server took too long to respond', 'Timeout');
      }
      return this.failure(videoUrl, msg, 'Network Error');
    } finally {
      clearTimeout(timer);
    }
  }

  private static failure(url: string, error: string, statusText: string): ProbeResult {
    return {
      url,
      status: 0,
      statusText,
      acceptRanges: false,
      isPlayable: false,
      headers: {},
      error
    };
  }

  public static formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    const val = parseFloat((bytes / Math.pow(k, i)).toFixed(2));
    return `${val} ${sizes[i]}`;
  }
}

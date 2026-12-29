/**
 * Input URL validation/normalization and SSRF guards shared by the fetch, probe and proxy endpoints.
 */

export class UrlValidationError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(message: string, code = 'INVALID_URL', status = 400) {
    super(message);
    this.name = 'UrlValidationError';
    this.code = code;
    this.status = status;
  }
}

const MAX_URL_LENGTH = 4096;

/**
 * Normalizes user-supplied page URLs:
 * - trims whitespace, surrounding quotes and angle brackets (common when copying from chat/markdown)
 * - strips zero-width characters
 * - adds https:// when the scheme is missing ("example.com/watch")
 * - upgrades scheme-relative URLs ("//example.com/x")
 * - rejects non-http(s) schemes, embedded credentials and over-long input
 */
export function normalizeInputUrl(raw: unknown): URL {
  if (typeof raw !== 'string') {
    throw new UrlValidationError('Target URL must be a string', 'INVALID_URL');
  }

  let value = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();

  // Strip wrapping quotes / angle brackets repeatedly (e.g. "<https://x>", "'https://x'")
  let changed = true;
  while (changed && value.length >= 2) {
    changed = false;
    const first = value[0];
    const last = value[value.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === '<' && last === '>') ||
      (first === '\u201c' && last === '\u201d')
    ) {
      value = value.slice(1, -1).trim();
      changed = true;
    }
  }

  if (!value) {
    throw new UrlValidationError('Target URL is required', 'URL_REQUIRED');
  }

  if (value.length > MAX_URL_LENGTH) {
    throw new UrlValidationError('Target URL is too long', 'URL_TOO_LONG');
  }

  if (/\s/.test(value)) {
    throw new UrlValidationError('Target URL must not contain spaces', 'INVALID_URL');
  }

  if (value.startsWith('//')) {
    value = 'https:' + value;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    // No scheme: assume https
    value = 'https://' + value.replace(/^\/+/, '');
  } else if (/^https?:(?!\/\/)/i.test(value)) {
    // "https:example.com" -> "https://example.com"
    value = value.replace(/^(https?):/i, '$1://');
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new UrlValidationError(`Invalid URL provided: "${raw}"`, 'INVALID_URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UrlValidationError('Only HTTP and HTTPS URLs are supported', 'UNSUPPORTED_PROTOCOL');
  }

  if (!parsed.hostname) {
    throw new UrlValidationError(`Invalid URL provided: "${raw}"`, 'INVALID_URL');
  }

  if (parsed.username || parsed.password) {
    throw new UrlValidationError('URLs containing credentials are not supported', 'CREDENTIALS_NOT_ALLOWED');
  }

  // A bare hostname without a dot (other than localhost / IPs) is almost certainly a typo
  const host = parsed.hostname.toLowerCase();
  if (!host.includes('.') && host !== 'localhost' && !host.startsWith('[')) {
    throw new UrlValidationError(`Invalid host in URL: "${parsed.hostname}"`, 'INVALID_URL');
  }

  parsed.hash = '';
  return parsed;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function inRange(n: number, cidrBase: string, bits: number): boolean {
  const base = ipv4ToInt(cidrBase)!;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((base & mask) >>> 0);
}

function isPrivateIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  return (
    inRange(n, '0.0.0.0', 8) ||
    inRange(n, '10.0.0.0', 8) ||
    inRange(n, '100.64.0.0', 10) ||
    inRange(n, '127.0.0.0', 8) ||
    inRange(n, '169.254.0.0', 16) ||
    inRange(n, '172.16.0.0', 12) ||
    inRange(n, '192.0.0.0', 24) ||
    inRange(n, '192.168.0.0', 16) ||
    inRange(n, '198.18.0.0', 15) ||
    inRange(n, '224.0.0.0', 3)
  );
}

/**
 * Returns true when the URL points at a loopback, private, link-local or otherwise internal host.
 * Used to stop the server being abused as a proxy into private networks (SSRF).
 */
export function isPrivateHost(url: URL): boolean {
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }

  if (isPrivateIpv4(host)) return true;

  // IPv6
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true; // unique local fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // link local fe80::/10
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped && mapped[1] && isPrivateIpv4(mapped[1])) return true;
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16);
      const lo = parseInt(mappedHex[2]!, 16);
      const v4 = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
      if (isPrivateIpv4(v4)) return true;
    }
  }

  return false;
}

export function assertPublicUrl(url: URL): void {
  if (isPrivateHost(url)) {
    throw new UrlValidationError(
      'Requests to local or private network addresses are not allowed',
      'PRIVATE_ADDRESS_BLOCKED',
      400
    );
  }
}

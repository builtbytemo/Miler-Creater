import dns from 'dns/promises';
import { isIP } from 'net';
import { getMaxMediaFileSizeBytes } from './constants';

export class SsrfValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfValidationError';
  }
}

export interface SafeExternalFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Optional DNS lookup override for deterministic unit testing. */
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  /** Optional fetch override for deterministic unit testing. */
  fetchFn?: typeof fetch;
}

export interface SafeExternalFetchResult {
  buffer: Buffer;
  finalUrl: string;
  contentType: string | null;
  suggestedFilename: string | null;
}

/**
 * Returns true if an IPv4 address belongs to loopback, private, link-local,
 * carrier-grade NAT, multicast, or reserved ranges.
 */
export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts;

  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4+)

  return false;
}

/**
 * Returns true if an IPv6 address is loopback, unspecified, link-local,
 * unique local (ULA), multicast, or an IPv4-mapped blocked IPv4 address.
 */
export function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');

  if (ip === '::' || ip === '::1') return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
  const v4MappedDotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4MappedDotted) {
    return isBlockedIpv4(v4MappedDotted[1]);
  }
  const v4MappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4MappedHex) {
    const hi = Number.parseInt(v4MappedHex[1], 16);
    const lo = Number.parseInt(v4MappedHex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(dotted);
  }

  // Unique Local Addresses (fc00::/7 -> fc.. or fd..)
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  // Link-local (fe80::/10 -> fe8, fe9, fea, feb)
  if (/^fe[89ab]/.test(ip)) return true;
  // Multicast (ff00::/8)
  if (ip.startsWith('ff')) return true;

  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const version = isIP(clean);
  if (version === 4) return isBlockedIpv4(clean);
  if (version === 6) return isBlockedIpv6(clean);
  return true; // Reject unparseable IPs fail-closed
}

/**
 * Validates that a URL is strictly HTTPS, has no embedded credentials,
 * and resolves exclusively to public non-reserved IP addresses.
 */
export async function validateExternalHttpsUrl(
  rawUrl: string,
  dnsLookup: (hostname: string) => Promise<Array<{ address: string; family: number }>> = (h) =>
    dns.lookup(h, { all: true })
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfValidationError('Invalid URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new SsrfValidationError('Only HTTPS URLs are permitted for external media import.');
  }

  if (parsed.username || parsed.password) {
    throw new SsrfValidationError('URLs with embedded credentials are not permitted.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new SsrfValidationError('Target hostname is not permitted.');
  }

  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  if (isIP(cleanHost)) {
    if (isBlockedIpAddress(cleanHost)) {
      throw new SsrfValidationError('Target IP address is in a blocked private or reserved range.');
    }
    return parsed;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dnsLookup(hostname);
  } catch {
    throw new SsrfValidationError(`Failed to resolve target hostname "${hostname}".`);
  }

  if (!addresses || addresses.length === 0) {
    throw new SsrfValidationError(`Target hostname "${hostname}" did not resolve to any IP address.`);
  }

  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw new SsrfValidationError(
        'Target hostname resolves to a blocked private, loopback, or link-local IP address.'
      );
    }
  }

  return parsed;
}

function parseFilenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;\s]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      // fall through
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
  return plainMatch ? plainMatch[1].trim() : null;
}

function parseFilenameFromUrlPath(url: URL): string | null {
  const seg = url.pathname.split('/').filter(Boolean).pop();
  if (!seg) return null;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Fetches an external HTTPS image safely with SSRF protection, redirect validation,
 * timeout enforcement, and streaming byte-limit checks.
 */
export async function fetchExternalImageSafely(
  rawUrl: string,
  options: SafeExternalFetchOptions = {}
): Promise<SafeExternalFetchResult> {
  const maxBytes = options.maxBytes ?? getMaxMediaFileSizeBytes();
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRedirects = options.maxRedirects ?? 3;
  const fetchFn = options.fetchFn ?? fetch;

  let currentUrl = await validateExternalHttpsUrl(rawUrl, options.dnsLookup);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchFn(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/tiff,*/*;q=0.1',
        },
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('External media download timed out.');
      }
      throw new Error('Failed to fetch external media URL.');
    }

    // Handle redirects manually and re-validate every hop
    if (response.status >= 300 && response.status < 400) {
      clearTimeout(timer);
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('External media URL returned a redirect without a Location header.');
      }
      if (redirectCount === maxRedirects) {
        throw new SsrfValidationError('External media URL exceeded maximum redirect hops.');
      }
      const nextUrlStr = new URL(location, currentUrl).toString();
      currentUrl = await validateExternalHttpsUrl(nextUrlStr, options.dnsLookup);
      continue;
    }

    if (!response.ok) {
      clearTimeout(timer);
      throw new Error(`External media download failed with HTTP ${response.status}.`);
    }

    const declaredLength = response.headers.get('content-length');
    if (declaredLength) {
      const parsedLen = Number.parseInt(declaredLength, 10);
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        clearTimeout(timer);
        controller.abort();
        throw new Error(`Remote file size (${parsedLen} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`);
      }
    }

    try {
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {});
              throw new Error(
                `Remote file exceeded maximum allowed size limit (${maxBytes} bytes) during download.`
              );
            }
            chunks.push(value);
          }
        }
      } else {
        const arr = new Uint8Array(await response.arrayBuffer());
        if (arr.byteLength > maxBytes) {
          throw new Error(`Remote file exceeds maximum allowed size limit (${maxBytes} bytes).`);
        }
        chunks.push(arr);
        totalBytes = arr.byteLength;
      }

      const buffer = Buffer.concat(chunks, totalBytes);
      const suggestedFilename =
        parseFilenameFromContentDisposition(response.headers.get('content-disposition')) ??
        parseFilenameFromUrlPath(currentUrl);

      return {
        buffer,
        finalUrl: currentUrl.toString(),
        contentType: response.headers.get('content-type'),
        suggestedFilename,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new SsrfValidationError('External media URL exceeded maximum redirect hops.');
}

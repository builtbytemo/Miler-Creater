import { describe, it, expect } from 'vitest';
import {
  fetchExternalImageSafely,
  isBlockedIpAddress,
  SsrfValidationError,
  validateExternalHttpsUrl,
} from '@/lib/media/ssrf';

describe('Media External URL SSRF Protection', () => {
  it('blocks loopback, private RFC1918, link-local metadata, ULA, and IPv4-mapped IPv6 ranges', () => {
    const blocked = [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.5',
      '172.31.255.255',
      '192.168.1.10',
      '169.254.169.254', // AWS/GCP cloud metadata
      '100.64.0.1', // CGNAT
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `Expected ${ip} to be blocked`).toBe(true);
    }

    const allowed = ['8.8.8.8', '1.1.1.1', '104.18.32.7', '2606:4700:4700::1111'];
    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip), `Expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('rejects non-HTTPS schemes, embedded credentials, localhost, and private DNS resolutions', async () => {
    await expect(validateExternalHttpsUrl('http://example.com/a.png')).rejects.toThrow(
      SsrfValidationError
    );
    await expect(validateExternalHttpsUrl('file:///etc/passwd')).rejects.toThrow(
      SsrfValidationError
    );
    await expect(validateExternalHttpsUrl('https://user:pass@example.com/a.png')).rejects.toThrow(
      SsrfValidationError
    );
    await expect(validateExternalHttpsUrl('https://localhost/a.png')).rejects.toThrow(
      SsrfValidationError
    );
    await expect(validateExternalHttpsUrl('https://169.254.169.254/latest/meta-data')).rejects.toThrow(
      SsrfValidationError
    );

    // DNS rebinding to private IP
    await expect(
      validateExternalHttpsUrl('https://internal.example.com/img.png', async () => [
        { address: '10.0.0.42', family: 4 },
      ])
    ).rejects.toThrow(SsrfValidationError);
  });

  it('rejects redirects pointing to private networks', async () => {
    const dnsLookup = async (host: string) => {
      if (host === 'public.example.com') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'secret.internal.net') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const fakeFetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://secret.internal.net/metadata' },
      });

    await expect(
      fetchExternalImageSafely('https://public.example.com/image.png', {
        dnsLookup,
        fetchFn: fakeFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow(SsrfValidationError);
  });

  it('enforces maxBytes during streaming download and succeeds on valid public HTTPS image', async () => {
    const dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const fakeFetch = async () =>
      new Response(payload, {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-disposition': 'attachment; filename="original-art.png"',
        },
      });

    // Rejects when exceeding maxBytes
    await expect(
      fetchExternalImageSafely('https://cdn.example.com/art.png', {
        maxBytes: 4,
        dnsLookup,
        fetchFn: fakeFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow(/exceeded maximum allowed size/i);

    // Succeeds within limit
    const result = await fetchExternalImageSafely('https://cdn.example.com/art.png', {
      maxBytes: 1024,
      dnsLookup,
      fetchFn: fakeFetch as unknown as typeof fetch,
    });
    expect(Buffer.compare(result.buffer, payload)).toBe(0);
    expect(result.suggestedFilename).toBe('original-art.png');
  });
});

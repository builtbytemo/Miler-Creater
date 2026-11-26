import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { unzipSync, zipSync } from 'fflate';
import {
  computeSha256,
  detectImageFormatFromMagicBytes,
  generateSeparatePreviewDerivative,
  inspectImageBuffer,
  MediaValidationError,
  sanitizeDownloadFilename,
  sanitizeOriginalFilename,
} from '@/lib/media/inspect';

async function createPngWithAlpha(): Promise<Buffer> {
  return sharp({
    create: {
      width: 64,
      height: 48,
      channels: 4,
      background: { r: 22, g: 120, b: 200, alpha: 0.5 },
    },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

async function createJpegWithExifOrientation(): Promise<Buffer> {
  return sharp({
    create: {
      width: 80,
      height: 60,
      channels: 3,
      background: { r: 240, g: 180, b: 60 },
    },
  })
    .jpeg({ quality: 95 })
    .withMetadata({ orientation: 6 })
    .withExif({
      IFD0: {
        Make: 'ZahiCamera',
        Model: 'FidelityTest-1',
      },
    })
    .toBuffer();
}

async function createLosslessWebpWithAlpha(): Promise<Buffer> {
  return sharp({
    create: {
      width: 48,
      height: 48,
      channels: 4,
      background: { r: 10, g: 200, b: 140, alpha: 0.75 },
    },
  })
    .webp({ lossless: true })
    .toBuffer();
}

describe('Media Inspection & Non-Negotiable Image Fidelity', () => {
  it('detects PNG, JPEG, WebP, and TIFF from magic bytes and rejects SVG/HTML/text', async () => {
    const png = await createPngWithAlpha();
    const jpeg = await createJpegWithExifOrientation();
    const webp = await createLosslessWebpWithAlpha();
    const tiff = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .tiff()
      .toBuffer();

    expect(detectImageFormatFromMagicBytes(png)).toEqual({
      format: 'png',
      mimeType: 'image/png',
    });
    expect(detectImageFormatFromMagicBytes(jpeg)).toEqual({
      format: 'jpeg',
      mimeType: 'image/jpeg',
    });
    expect(detectImageFormatFromMagicBytes(webp)).toEqual({
      format: 'webp',
      mimeType: 'image/webp',
    });
    expect(detectImageFormatFromMagicBytes(tiff)).toEqual({
      format: 'tiff',
      mimeType: 'image/tiff',
    });

    // Reject SVG (XSS vector) and arbitrary payloads
    expect(
      detectImageFormatFromMagicBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))
    ).toBeNull();
    expect(detectImageFormatFromMagicBytes(Buffer.from('<html><body>hello</body></html>'))).toBeNull();
    expect(detectImageFormatFromMagicBytes(Buffer.from('not an image at all'))).toBeNull();
    expect(detectImageFormatFromMagicBytes(Buffer.alloc(4))).toBeNull();
  });

  it('preserves PNG alpha, exact bytes, and SHA-256 without modifying the buffer', async () => {
    const original = await createPngWithAlpha();
    const beforeHash = computeSha256(original);
    const snapshot = Buffer.from(original);

    const inspected = await inspectImageBuffer(original, {
      originalFilename: 'hero-banner.png',
      declaredMimeType: 'image/png',
      expectedSha256: beforeHash,
    });

    expect(inspected.sha256).toBe(beforeHash);
    expect(inspected.expectedSha256Verified).toBe(true);
    expect(inspected.format).toBe('png');
    expect(inspected.mimeType).toBe('image/png');
    expect(inspected.sizeBytes).toBe(original.length);
    expect(inspected.metadata.width).toBe(64);
    expect(inspected.metadata.height).toBe(48);
    expect(inspected.metadata.hasAlpha).toBe(true);
    expect(inspected.upstreamNotices).toEqual([]);
    // Byte-for-byte buffer immutability
    expect(Buffer.compare(original, snapshot)).toBe(0);
  });

  it('preserves JPEG EXIF metadata and orientation tag untouched', async () => {
    const original = await createJpegWithExifOrientation();
    const beforeHash = computeSha256(original);

    const inspected = await inspectImageBuffer(original, {
      originalFilename: 'camera-shot.jpg',
      declaredMimeType: 'image/jpeg',
      expectedSha256: beforeHash,
    });

    expect(inspected.sha256).toBe(beforeHash);
    expect(inspected.format).toBe('jpeg');
    expect(inspected.metadata.hasExif).toBe(true);
    expect(inspected.metadata.exifOrientation).toBe(6);
    expect(computeSha256(original)).toBe(beforeHash);
  });

  it('preserves lossless WebP transparency and detects upstream format mismatch notices', async () => {
    const original = await createLosslessWebpWithAlpha();
    const inspected = await inspectImageBuffer(original, {
      originalFilename: 'converted-from-heic.heic',
      declaredMimeType: 'image/png',
    });

    expect(inspected.format).toBe('webp');
    expect(inspected.mimeType).toBe('image/webp');
    expect(inspected.metadata.hasAlpha).toBe(true);
    expect(inspected.upstreamNotices.length).toBeGreaterThanOrEqual(2);
    expect(inspected.upstreamNotices.some((n) => n.includes('.heic'))).toBe(true);
  });

  it('rejects SHA-256 mismatch to catch transit corruption or upstream tampering', async () => {
    const original = await createPngWithAlpha();
    const wrongHash = '0'.repeat(64);

    await expect(
      inspectImageBuffer(original, {
        originalFilename: 'photo.png',
        expectedSha256: wrongHash,
      })
    ).rejects.toThrow(MediaValidationError);

    try {
      await inspectImageBuffer(original, { expectedSha256: wrongHash });
    } catch (err) {
      expect(err).toBeInstanceOf(MediaValidationError);
      expect((err as MediaValidationError).code).toBe('INTEGRITY_MISMATCH');
    }
  });

  it('rejects empty files and files exceeding configured max size', async () => {
    await expect(inspectImageBuffer(Buffer.alloc(0))).rejects.toThrow(MediaValidationError);

    const png = await createPngWithAlpha();
    await expect(inspectImageBuffer(png, { maxBytes: 10 })).rejects.toThrow(MediaValidationError);
  });

  it('generates separate WebP preview for large/TIFF images without touching original buffer', async () => {
    const tiff = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 80, g: 120, b: 160 } },
    })
      .tiff()
      .toBuffer();

    const beforeHash = computeSha256(tiff);
    const inspected = await inspectImageBuffer(tiff, { originalFilename: 'print-master.tiff' });
    const preview = await generateSeparatePreviewDerivative(tiff, inspected);

    expect(preview).not.toBeNull();
    expect(detectImageFormatFromMagicBytes(preview!)?.format).toBe('webp');
    // Original buffer untouched byte-for-byte
    expect(computeSha256(tiff)).toBe(beforeHash);
  });

  it('sanitizes unsafe filenames against path traversal and Content-Disposition header injection', () => {
    expect(sanitizeOriginalFilename('../../etc/passwd.png', 'png')).toBe('passwd.png');
    expect(sanitizeOriginalFilename('..\\..\\evil.jpg', 'jpeg')).toBe('evil.jpg');
    expect(sanitizeOriginalFilename('...', 'png')).toBe('image.png');
    expect(sanitizeDownloadFilename('photo"\r\nSet-Cookie: pwn=1.png', 'png')).not.toMatch(
      /[\r\n"]/
    );
  });

  it('preserves high-resolution images with ICC profile and guarantees byte-for-byte ZIP extraction fidelity', async () => {
    // High-res (>2000px) PNG with alpha and embedded sRGB ICC profile
    const highResPng = await sharp({
      create: {
        width: 2400,
        height: 1600,
        channels: 4,
        background: { r: 146, g: 47, b: 57, alpha: 0.9 },
      },
    })
      .withIccProfile('srgb')
      .png({ compressionLevel: 1 })
      .toBuffer();

    const jpegExif = await createJpegWithExifOrientation();
    const webpAlpha = await createLosslessWebpWithAlpha();

    const origPngHash = computeSha256(highResPng);
    const origJpegHash = computeSha256(jpegExif);
    const origWebpHash = computeSha256(webpAlpha);

    const inspected = await inspectImageBuffer(highResPng, {
      originalFilename: '4k-editorial-poster.png',
      expectedSha256: origPngHash,
    });
    expect(inspected.metadata.width).toBe(2400);
    expect(inspected.metadata.height).toBe(1600);
    expect(inspected.metadata.hasAlpha).toBe(true);
    expect(inspected.metadata.hasIcc).toBe(true);

    // Separate preview generated because > 2000px, leaving original untouched
    const preview = await generateSeparatePreviewDerivative(highResPng, inspected);
    expect(preview).not.toBeNull();
    expect(computeSha256(highResPng)).toBe(origPngHash);

    // STORE-mode ZIP archive (same algorithm used by downloadAllAttachmentsAsZip)
    const zipBytes = zipSync(
      {
        '4k-editorial-poster.png': new Uint8Array(highResPng),
        'camera-shot.jpg': new Uint8Array(jpegExif),
        'graphic.webp': new Uint8Array(webpAlpha),
      },
      { level: 0 }
    );
    const extracted = unzipSync(zipBytes);

    expect(computeSha256(extracted['4k-editorial-poster.png'])).toBe(origPngHash);
    expect(extracted['4k-editorial-poster.png'].byteLength).toBe(highResPng.byteLength);
    expect(computeSha256(extracted['camera-shot.jpg'])).toBe(origJpegHash);
    expect(extracted['camera-shot.jpg'].byteLength).toBe(jpegExif.byteLength);
    expect(computeSha256(extracted['graphic.webp'])).toBe(origWebpHash);
    expect(extracted['graphic.webp'].byteLength).toBe(webpAlpha.byteLength);
  });
});

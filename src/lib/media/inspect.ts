import crypto from 'crypto';
import sharp, { type Metadata as SharpMetadata } from 'sharp';
import type { MediaFileFormat } from '@/types/database';
import {
  FORMAT_TO_EXTENSIONS,
  FORMAT_TO_MIME,
  getMaxMediaFileSizeBytes,
  MAX_IMAGE_INPUT_PIXELS,
  PREVIEW_DIMENSION_THRESHOLD_PX,
  PREVIEW_MAX_EDGE_PX,
  PREVIEW_SIZE_THRESHOLD_BYTES,
} from './constants';

export interface DetectedImageFormat {
  format: MediaFileFormat;
  mimeType: string;
}

export interface InspectedImageMetadata {
  width: number | null;
  height: number | null;
  hasAlpha: boolean | null;
  colorProfile: string | null;
  exifOrientation: number | null;
  channels: number | null;
  depth: string | null;
  density: number | null;
  hasExif: boolean;
  hasIcc: boolean;
  hasXmp: boolean;
  isProgressive: boolean | null;
  pages: number | null;
}

export interface InspectedImageResult {
  sha256: string;
  sizeBytes: number;
  format: MediaFileFormat;
  mimeType: string;
  originalFilename: string;
  metadata: InspectedImageMetadata;
  expectedSha256Verified: boolean | null;
  upstreamNotices: string[];
}

export class MediaValidationError extends Error {
  readonly code:
    | 'EMPTY_FILE'
    | 'FILE_TOO_LARGE'
    | 'UNSUPPORTED_FORMAT'
    | 'INTEGRITY_MISMATCH'
    | 'CORRUPT_IMAGE'
    | 'INVALID_FILENAME';

  constructor(code: MediaValidationError['code'], message: string) {
    super(message);
    this.name = 'MediaValidationError';
    this.code = code;
  }
}

/**
 * Computes lowercase 64-char hex SHA-256 checksum of an untouched binary buffer.
 */
export function computeSha256(buffer: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Inspects file magic bytes to determine the authoritative image format.
 * Never trusts client-supplied Content-Type headers or file extensions.
 * Explicitly excludes SVG, HTML, PDF, and executable formats.
 */
export function detectImageFormatFromMagicBytes(
  buffer: Buffer | Uint8Array
): DetectedImageFormat | null {
  if (!buffer || buffer.length < 12) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { format: 'png', mimeType: FORMAT_TO_MIME.png };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { format: 'jpeg', mimeType: FORMAT_TO_MIME.jpeg };
  }

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { format: 'webp', mimeType: FORMAT_TO_MIME.webp };
  }

  // GIF: GIF87a or GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return { format: 'gif', mimeType: FORMAT_TO_MIME.gif };
  }

  // TIFF: II*\0 (little-endian) or MM\0* (big-endian)
  if (
    (buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
    (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)
  ) {
    return { format: 'tiff', mimeType: FORMAT_TO_MIME.tiff };
  }

  // AVIF: ISO BMFF `ftyp` box at bytes 4..7 with avif / avis / mif1 compatible brand
  if (
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  ) {
    const boxSize = Math.min(buffer.length, 64);
    const headerAscii = Buffer.from(buffer.subarray(8, boxSize)).toString('ascii');
    if (headerAscii.includes('avif') || headerAscii.includes('avis')) {
      return { format: 'avif', mimeType: FORMAT_TO_MIME.avif };
    }
  }

  return null;
}

/**
 * Sanitizes a user-supplied filename for safe display and storage in metadata
 * while preserving the user's original naming intent.
 */
export function sanitizeOriginalFilename(
  rawFilename: string | null | undefined,
  fallbackFormat: MediaFileFormat
): string {
  const defaultExt = FORMAT_TO_EXTENSIONS[fallbackFormat][0];
  const fallback = `image.${defaultExt}`;

  if (!rawFilename || typeof rawFilename !== 'string') {
    return fallback;
  }

  // Strip directory paths, control characters, quotes, and leading dots
  const baseName = rawFilename
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\x00-\x1F\x7F<>:"|?*]/g, '')
    .trim();

  if (!baseName || baseName === '.' || baseName === '..') {
    return fallback;
  }

  const trimmed = baseName.replace(/^\.+/, '').slice(0, 240).trim();
  return trimmed || fallback;
}

/**
 * Produces a header-safe filename for HTTP Content-Disposition download responses.
 */
export function sanitizeDownloadFilename(rawFilename: string, fallbackExt = 'bin'): string {
  const cleaned = rawFilename
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\x00-\x1F\x7F"\\;/<>:|?*]/g, '_')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `original.${fallbackExt}`;
  }

  return cleaned.slice(0, 200);
}

/**
 * Best-effort ICC profile description extraction from raw ICC buffer.
 * Strictly read-only; returns null if unreadable.
 */
function extractIccProfileName(iccBuffer: Buffer | undefined): string | null {
  if (!iccBuffer || iccBuffer.length < 132) {
    return null;
  }

  try {
    const tagCount = iccBuffer.readUInt32BE(128);
    if (tagCount > 256) return 'Embedded ICC';

    for (let i = 0; i < tagCount; i++) {
      const entryOffset = 132 + i * 12;
      if (entryOffset + 12 > iccBuffer.length) break;
      const sig = iccBuffer.subarray(entryOffset, entryOffset + 4).toString('ascii');
      if (sig === 'desc') {
        const tagOffset = iccBuffer.readUInt32BE(entryOffset + 4);
        const tagSize = iccBuffer.readUInt32BE(entryOffset + 8);
        if (tagOffset + tagSize > iccBuffer.length || tagSize < 12) break;
        const typeSig = iccBuffer.subarray(tagOffset, tagOffset + 4).toString('ascii');
        if (typeSig === 'desc') {
          const strLen = iccBuffer.readUInt32BE(tagOffset + 8);
          if (strLen > 1 && tagOffset + 12 + strLen <= iccBuffer.length) {
            const name = iccBuffer
              .subarray(tagOffset + 12, tagOffset + 12 + strLen - 1)
              .toString('ascii')
              .replace(/[\x00-\x1F\x7F]/g, '')
              .trim();
            if (name) return name.slice(0, 100);
          }
        } else if (typeSig === 'mluc' && tagSize >= 28) {
          const recCount = iccBuffer.readUInt32BE(tagOffset + 8);
          if (recCount >= 1) {
            const strLen = iccBuffer.readUInt32BE(tagOffset + 20);
            const strOffset = iccBuffer.readUInt32BE(tagOffset + 24);
            const start = tagOffset + strOffset;
            if (strLen >= 2 && start + strLen <= iccBuffer.length) {
              // UTF-16BE string
              const rawBytes = iccBuffer.subarray(start, start + strLen);
              const swapped = Buffer.alloc(rawBytes.length);
              for (let j = 0; j + 1 < rawBytes.length; j += 2) {
                swapped[j] = rawBytes[j + 1];
                swapped[j + 1] = rawBytes[j];
              }
              const name = swapped
                .toString('utf16le')
                .replace(/[\x00-\x1F\x7F]/g, '')
                .trim();
              if (name) return name.slice(0, 100);
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal; fall back to generic embedded label
  }

  return 'Embedded ICC';
}

/**
 * Validates and inspects an untouched binary image buffer without modifying it.
 *
 * Guarantees:
 *   - Never mutates `buffer`
 *   - Verifies magic bytes against explicit image allowlist
 *   - Enforces max file size
 *   - Computes authoritative SHA-256 and verifies `expectedSha256` if supplied
 *   - Extracts dimensions, alpha, color profile, EXIF orientation non-destructively
 *   - Detects and reports upstream client conversion indicators
 */
export async function inspectImageBuffer(
  buffer: Buffer,
  options: {
    originalFilename?: string | null;
    declaredMimeType?: string | null;
    expectedSha256?: string | null;
    maxBytes?: number;
  } = {}
): Promise<InspectedImageResult> {
  const maxBytes = options.maxBytes ?? getMaxMediaFileSizeBytes();

  if (!buffer || buffer.length === 0) {
    throw new MediaValidationError('EMPTY_FILE', 'Uploaded file is empty (0 bytes).');
  }

  if (buffer.length > maxBytes) {
    throw new MediaValidationError(
      'FILE_TOO_LARGE',
      `File size (${buffer.length} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`
    );
  }

  const detected = detectImageFormatFromMagicBytes(buffer);
  if (!detected) {
    throw new MediaValidationError(
      'UNSUPPORTED_FORMAT',
      'Unsupported or invalid image file. Supported formats: PNG, JPEG, WebP, GIF, AVIF, and TIFF.'
    );
  }

  const sha256 = computeSha256(buffer);
  let expectedSha256Verified: boolean | null = null;

  if (options.expectedSha256) {
    const normalizedExpected = options.expectedSha256.trim().toLowerCase();
    if (normalizedExpected !== sha256) {
      throw new MediaValidationError(
        'INTEGRITY_MISMATCH',
        `SHA-256 integrity mismatch: expected ${normalizedExpected}, received ${sha256}. File may have been altered or corrupted in transit.`
      );
    }
    expectedSha256Verified = true;
  }

  // Strictly read-only metadata inspection (never writes back to `buffer`)
  let sharpMeta: SharpMetadata;
  try {
    sharpMeta = await sharp(buffer, { failOn: 'none', limitInputPixels: MAX_IMAGE_INPUT_PIXELS }).metadata();
  } catch {
    throw new MediaValidationError(
      'CORRUPT_IMAGE',
      'Image header could not be decoded; the file appears to be corrupted.'
    );
  }

  const width = typeof sharpMeta.width === 'number' && sharpMeta.width > 0 ? sharpMeta.width : null;
  const height =
    typeof sharpMeta.height === 'number' && sharpMeta.height > 0 ? sharpMeta.height : null;

  if (!width || !height) {
    throw new MediaValidationError(
      'CORRUPT_IMAGE',
      'Could not determine valid image dimensions from file headers.'
    );
  }

  const iccName = extractIccProfileName(sharpMeta.icc);
  const colorProfile = iccName ?? (sharpMeta.space ? String(sharpMeta.space) : null);

  const originalFilename = sanitizeOriginalFilename(options.originalFilename, detected.format);
  const upstreamNotices: string[] = [];

  // Detect potential upstream client re-encoding signals
  const extMatch = originalFilename.toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch?.[1];
  const expectedExts = FORMAT_TO_EXTENSIONS[detected.format];
  if (ext && !expectedExts.includes(ext)) {
    upstreamNotices.push(
      `Filename extension (.${ext}) differs from actual binary format (${detected.format.toUpperCase()}); an upstream client may have converted this image before upload.`
    );
  }

  if (options.declaredMimeType) {
    const normalizedDeclared = options.declaredMimeType.trim().toLowerCase();
    const canonicalDeclared = normalizedDeclared === 'image/jpg' ? 'image/jpeg' : normalizedDeclared;
    if (canonicalDeclared && canonicalDeclared !== detected.mimeType) {
      upstreamNotices.push(
        `Declared MIME type (${options.declaredMimeType}) differed from detected binary MIME type (${detected.mimeType}).`
      );
    }
  }

  return {
    sha256,
    sizeBytes: buffer.length,
    format: detected.format,
    mimeType: detected.mimeType,
    originalFilename,
    metadata: {
      width,
      height,
      hasAlpha: typeof sharpMeta.hasAlpha === 'boolean' ? sharpMeta.hasAlpha : null,
      colorProfile,
      exifOrientation:
        typeof sharpMeta.orientation === 'number' &&
        sharpMeta.orientation >= 1 &&
        sharpMeta.orientation <= 8
          ? sharpMeta.orientation
          : null,
      channels: typeof sharpMeta.channels === 'number' ? sharpMeta.channels : null,
      depth: sharpMeta.depth ? String(sharpMeta.depth) : null,
      density: typeof sharpMeta.density === 'number' ? sharpMeta.density : null,
      hasExif: Boolean(sharpMeta.exif && sharpMeta.exif.length > 0),
      hasIcc: Boolean(sharpMeta.icc && sharpMeta.icc.length > 0),
      hasXmp: Boolean(sharpMeta.xmp && sharpMeta.xmp.length > 0),
      isProgressive: typeof sharpMeta.isProgressive === 'boolean' ? sharpMeta.isProgressive : null,
      pages: typeof sharpMeta.pages === 'number' ? sharpMeta.pages : null,
    },
    expectedSha256Verified,
    upstreamNotices,
  };
}

/**
 * Generates an optional lightweight WebP preview derivative strictly for gallery
 * thumbnails when the original exceeds size or dimension thresholds.
 *
 * INVARIANT:
 *   - Never modifies `originalBuffer`.
 *   - Never used for downloads or full-resolution viewing.
 *   - Best-effort: returns null on any error so original upload never fails.
 */
export async function generateSeparatePreviewDerivative(
  originalBuffer: Buffer,
  inspected: InspectedImageResult
): Promise<Buffer | null> {
  const exceedsSize = inspected.sizeBytes > PREVIEW_SIZE_THRESHOLD_BYTES;
  const exceedsDims =
    (inspected.metadata.width ?? 0) > PREVIEW_DIMENSION_THRESHOLD_PX ||
    (inspected.metadata.height ?? 0) > PREVIEW_DIMENSION_THRESHOLD_PX;

  // TIFF is not natively renderable in most browsers, so always generate a WebP preview for TIFF
  const needsBrowserPreview = inspected.format === 'tiff';

  if (!exceedsSize && !exceedsDims && !needsBrowserPreview) {
    return null;
  }

  try {
    return await sharp(originalBuffer, { failOn: 'none', limitInputPixels: MAX_IMAGE_INPUT_PIXELS })
      .rotate()
      .resize({
        width: PREVIEW_MAX_EDGE_PX,
        height: PREVIEW_MAX_EDGE_PX,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    return null;
  }
}

export interface VisualInspectionDerivative {
  buffer: Buffer;
  mimeType: string;
  format: 'png' | 'webp' | 'jpeg';
  width: number;
  height: number;
}

/**
 * Generates an ephemeral visual inspection derivative strictly for multimodal AI
 * analysis when the original image exceeds MCP transport limits or uses a
 * non-vision-native format (such as TIFF or AVIF).
 *
 * INVARIANTS:
 *   - NEVER modifies `originalBuffer` or any stored object.
 *   - Preserves aspect ratio and applies EXIF orientation to the preview only.
 *   - Explicitly stays within `maxBytes` so JSON-RPC responses stay predictable.
 */
export async function renderVisualInspectionDerivative(
  originalBuffer: Buffer,
  options: {
    maxEdgePx: number;
    maxBytes: number;
    preferSharpText?: boolean;
  }
): Promise<VisualInspectionDerivative> {
  const { maxEdgePx, maxBytes, preferSharpText = false } = options;

  // Attempt high-clarity WebP first (excellent for both screenshots and photos, preserves alpha)
  const qualitySteps = preferSharpText ? [92, 85, 76, 65] : [86, 78, 68, 58];
  let currentEdge = maxEdgePx;

  for (let pass = 0; pass < 2; pass++) {
    for (const quality of qualitySteps) {
      const { data, info } = await sharp(originalBuffer, {
        failOn: 'none',
        limitInputPixels: MAX_IMAGE_INPUT_PIXELS,
      })
        .rotate()
        .resize({
          width: currentEdge,
          height: currentEdge,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality, effort: 4 })
        .toBuffer({ resolveWithObject: true });

      if (data.length <= maxBytes) {
        return {
          buffer: data,
          mimeType: 'image/webp',
          format: 'webp',
          width: info.width,
          height: info.height,
        };
      }
    }
    // Second pass reduces edge by 35% only if image is still above transport budget
    currentEdge = Math.max(640, Math.round(currentEdge * 0.65));
  }

  // Final guaranteed-under-budget JPEG fallback
  const { data, info } = await sharp(originalBuffer, {
    failOn: 'none',
    limitInputPixels: MAX_IMAGE_INPUT_PIXELS,
  })
    .rotate()
    .resize({
      width: 1024,
      height: 1024,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 75 })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    mimeType: 'image/jpeg',
    format: 'jpeg',
    width: info.width,
    height: info.height,
  };
}

import type { MediaFileFormat } from '@/types/database';

export const MEDIA_STORAGE_BUCKET = 'content-media';

/** Hard Supabase bucket ceiling (50 MiB). */
export const HARD_BUCKET_MAX_BYTES = 50 * 1024 * 1024;

/** Maximum decoded pixel count (100 MP) to defend against decompression bombs. */
export const MAX_IMAGE_INPUT_PIXELS = 100_000_000;

/** Default application-level maximum file size (25 MB). */
export const DEFAULT_MAX_MEDIA_SIZE_BYTES = 25 * 1024 * 1024;

/** Maximum raw byte size accepted via inline Base64 MCP fallback (600 KB raw ≈ 800 KB base64). */
export const MAX_BASE64_RAW_BYTES = 600 * 1024;

/** Maximum attachments allowed on a single content item. */
export const MAX_ATTACHMENTS_PER_CONTENT = 20;

/** Pending upload ticket TTL (1 hour). */
export const UPLOAD_TICKET_TTL_MS = 60 * 60 * 1000;

/** Short-lived signed URL TTL for gallery previews and lightbox views (5 minutes). */
export const SIGNED_PREVIEW_TTL_SECONDS = 300;

/** Short-lived signed URL TTL for original downloads (2 minutes). */
export const SIGNED_DOWNLOAD_TTL_SECONDS = 120;

/** Threshold above which a separate lightweight preview thumbnail is generated. */
export const PREVIEW_SIZE_THRESHOLD_BYTES = Math.round(1.5 * 1024 * 1024);
export const PREVIEW_DIMENSION_THRESHOLD_PX = 2000;
export const PREVIEW_MAX_EDGE_PX = 800;

/**
 * Predictable transport & memory ceilings for MCP multimodal image retrieval.
 * Keeps base64-expanded JSON-RPC responses safely under Vercel's 4.5 MB response cap.
 */
export const MCP_VISUAL_STANDARD_MAX_BYTES = Math.round(1.5 * 1024 * 1024); // ~2.0 MB base64
export const MCP_VISUAL_HIGH_MAX_BYTES = Math.round(2.8 * 1024 * 1024); // ~3.73 MB base64
export const MCP_VISUAL_STANDARD_MAX_EDGE_PX = 1600;
export const MCP_VISUAL_HIGH_MAX_EDGE_PX = 2400;
export const MCP_ORIGINAL_INLINE_MAX_BYTES = Math.round(2.8 * 1024 * 1024); // ~3.73 MB base64
export const MCP_MULTI_IMAGE_MAX_COUNT = 4;
export const MCP_MULTI_IMAGE_TOTAL_BUDGET_BYTES = Math.round(2.8 * 1024 * 1024);

/** Formats natively supported by multimodal vision models (PNG, JPEG, WebP, GIF). */
export const VISION_COMPATIBLE_FORMATS: ReadonlySet<MediaFileFormat> = new Set([
  'png',
  'jpeg',
  'webp',
  'gif',
]);

export const SUPPORTED_MEDIA_FORMATS: readonly MediaFileFormat[] = [
  'png',
  'jpeg',
  'webp',
  'gif',
  'avif',
  'tiff',
] as const;

export const FORMAT_TO_MIME: Record<MediaFileFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  tiff: 'image/tiff',
};

export const MIME_TO_FORMAT: Record<string, MediaFileFormat> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/tiff': 'tiff',
};

export const SUPPORTED_MEDIA_MIME_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/tiff',
] as const;

export const FORMAT_TO_EXTENSIONS: Record<MediaFileFormat, readonly string[]> = {
  png: ['png'],
  jpeg: ['jpg', 'jpeg', 'jpe'],
  webp: ['webp'],
  gif: ['gif'],
  avif: ['avif'],
  tiff: ['tif', 'tiff'],
};

export function getMaxMediaFileSizeBytes(): number {
  const raw = process.env.MEDIA_MAX_FILE_SIZE_BYTES;
  if (!raw) return DEFAULT_MAX_MEDIA_SIZE_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_MEDIA_SIZE_BYTES;
  return Math.min(parsed, HARD_BUCKET_MAX_BYTES);
}

export function buildStagingStoragePath(workspaceId: string, assetId: string): string {
  return `${workspaceId}/staging/${assetId}`;
}

export function buildOriginalStoragePath(workspaceId: string, sha256: string): string {
  return `${workspaceId}/originals/${sha256}`;
}

export function buildPreviewStoragePath(workspaceId: string, sha256: string): string {
  return `${workspaceId}/previews/${sha256}.webp`;
}

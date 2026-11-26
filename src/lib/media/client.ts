'use client';

import { zipSync } from 'fflate';
import type {
  ContentMediaAttachmentWithAsset,
  MediaIngestionResult,
  PendingMediaUploadTicket,
} from '@/lib/services/media-service';
import type { MediaSourceType } from '@/types/database';

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatSourceLabel(sourceType: MediaSourceType): string {
  switch (sourceType) {
    case 'web_upload':
      return 'Web Upload';
    case 'mcp_file_param':
      return 'ChatGPT / MCP File';
    case 'mcp_signed_upload':
      return 'MCP Direct Upload';
    case 'mcp_url_import':
      return 'MCP URL Import';
    case 'mcp_base64':
      return 'MCP Inline Upload';
    default:
      return sourceType;
  }
}

export function getOriginalDownloadHref(workspaceId: string, mediaAssetId: string): string {
  const params = new URLSearchParams({ workspaceId });
  return `/api/media/${encodeURIComponent(mediaAssetId)}/download?${params.toString()}`;
}

/**
 * Computes SHA-256 hex digest of a browser File without altering its bytes.
 */
export async function computeFileSha256InBrowser(file: File): Promise<string | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle) {
    return null;
  }
  try {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(hashBuffer);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

/**
 * Uploads an untouched browser File directly to private Supabase Storage via
 * a short-lived signed upload URL, then finalizes and verifies SHA-256 on the server.
 */
export async function uploadImageFileToZahi(
  file: File,
  options: {
    workspaceId: string;
    contentItemId?: string | null;
    altText?: string | null;
  }
): Promise<MediaIngestionResult> {
  const mimeType = file.type || inferMimeFromFilename(file.name);
  if (!mimeType) {
    throw new Error(
      `Unsupported file type for "${file.name}". Supported: PNG, JPEG, WebP, GIF, AVIF, TIFF.`
    );
  }

  // 1. Request short-lived signed upload ticket
  const ticketRes = await fetch('/api/media/upload-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspace_id: options.workspaceId,
      filename: file.name,
      mime_type: mimeType,
      size_bytes: file.size,
      content_item_id: options.contentItemId ?? null,
    }),
  });

  const ticketBody = await ticketRes.json().catch(() => ({}));
  if (!ticketRes.ok) {
    throw new Error(ticketBody.error || `Failed to start upload (${ticketRes.status})`);
  }

  const ticket = ticketBody as PendingMediaUploadTicket;

  // 2. Compute client-side SHA-256 in parallel with direct HTTP PUT of raw bytes
  const [expectedSha256, putRes] = await Promise.all([
    computeFileSha256InBrowser(file),
    fetch(ticket.upload_url, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
      },
      body: file,
    }),
  ]);

  if (!putRes.ok) {
    throw new Error(`Direct storage upload failed (${putRes.status}). Please retry.`);
  }

  // 3. Finalize on server (verifies magic bytes, SHA-256, deduplicates, attaches)
  const finalizeRes = await fetch(`/api/media/${encodeURIComponent(ticket.asset_id)}/finalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspace_id: options.workspaceId,
      expected_sha256: expectedSha256,
      content_item_id: options.contentItemId ?? null,
      alt_text: options.altText ?? null,
    }),
  });

  const finalizeBody = await finalizeRes.json().catch(() => ({}));
  if (!finalizeRes.ok) {
    throw new Error(finalizeBody.error || `Failed to verify uploaded image (${finalizeRes.status})`);
  }

  return finalizeBody as MediaIngestionResult;
}

function inferMimeFromFilename(filename: string): string | null {
  const ext = filename.toLowerCase().split('.').pop();
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
    case 'jpe':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'avif':
      return 'image/avif';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    default:
      return null;
  }
}

function deduplicateZipFilename(name: string, used: Set<string>): string {
  const clean = name.replace(/[\\/]/g, '_').trim() || 'image';
  if (!used.has(clean.toLowerCase())) {
    used.add(clean.toLowerCase());
    return clean;
  }
  const dotIdx = clean.lastIndexOf('.');
  const stem = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  const ext = dotIdx > 0 ? clean.slice(dotIdx) : '';
  let counter = 2;
  while (true) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
    counter++;
  }
}

/**
 * Downloads every attached original image untouched from Supabase Storage and
 * bundles them into an uncompressed (level 0 / STORE) ZIP archive in the browser.
 * Preserves 100% byte-for-byte original fidelity and bypasses serverless response limits.
 */
export async function downloadAllAttachmentsAsZip(
  workspaceId: string,
  attachments: ContentMediaAttachmentWithAsset[],
  zipBaseName = 'zahi-media'
): Promise<void> {
  if (attachments.length === 0) return;

  const files: Record<string, Uint8Array> = {};
  const usedNames = new Set<string>();

  for (const att of attachments) {
    const metaRes = await fetch(
      `/api/media/${encodeURIComponent(att.asset.id)}/download?workspaceId=${encodeURIComponent(workspaceId)}&format=json`
    );
    if (!metaRes.ok) {
      throw new Error(`Failed to authorize download for "${att.asset.original_filename}"`);
    }
    const meta = (await metaRes.json()) as {
      download_url: string;
      original_filename: string;
    };

    const binRes = await fetch(meta.download_url);
    if (!binRes.ok) {
      throw new Error(`Failed to fetch original bytes for "${att.asset.original_filename}"`);
    }
    const bytes = new Uint8Array(await binRes.arrayBuffer());
    const entryName = deduplicateZipFilename(meta.original_filename || att.asset.original_filename, usedNames);
    files[entryName] = bytes;
  }

  // STORE mode (level: 0) guarantees zero recompression of original files
  const zipped = zipSync(files, { level: 0 });
  const blob = new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' });
  const objectUrl = URL.createObjectURL(blob);

  const safeZipName =
    zipBaseName
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'zahi-media';

  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `${safeZipName}-originals.zip`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}

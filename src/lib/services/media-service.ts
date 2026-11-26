import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  Database,
  Json,
  MediaAssetStatus,
  MediaFileFormat,
  MediaSourceType,
} from '@/types/database';
import {
  buildOriginalStoragePath,
  buildPreviewStoragePath,
  buildStagingStoragePath,
  FORMAT_TO_MIME,
  getMaxMediaFileSizeBytes,
  MAX_ATTACHMENTS_PER_CONTENT,
  MCP_MULTI_IMAGE_MAX_COUNT,
  MCP_MULTI_IMAGE_TOTAL_BUDGET_BYTES,
  MCP_ORIGINAL_INLINE_MAX_BYTES,
  MCP_VISUAL_HIGH_MAX_BYTES,
  MCP_VISUAL_HIGH_MAX_EDGE_PX,
  MCP_VISUAL_STANDARD_MAX_BYTES,
  MCP_VISUAL_STANDARD_MAX_EDGE_PX,
  MEDIA_STORAGE_BUCKET,
  MIME_TO_FORMAT,
  SIGNED_DOWNLOAD_TTL_SECONDS,
  SIGNED_PREVIEW_TTL_SECONDS,
  UPLOAD_TICKET_TTL_MS,
  VISION_COMPATIBLE_FORMATS,
} from '@/lib/media/constants';
import {
  computeSha256,
  generateSeparatePreviewDerivative,
  inspectImageBuffer,
  MediaValidationError,
  renderVisualInspectionDerivative,
  sanitizeDownloadFilename,
  sanitizeOriginalFilename,
} from '@/lib/media/inspect';

export type MediaAssetRow = Database['public']['Tables']['media_assets']['Row'];
export type ContentMediaAttachmentRow =
  Database['public']['Tables']['content_media_attachments']['Row'];

export interface MediaAssetWithUrls extends MediaAssetRow {
  preview_url: string | null;
  original_url: string | null;
  download_url: string | null;
  reference_count?: number;
}

export interface ContentMediaAttachmentWithAsset {
  id: string;
  workspace_id: string;
  content_item_id: string;
  media_asset_id: string;
  sort_order: number;
  alt_text: string | null;
  created_by: string | null;
  created_at: string;
  asset: MediaAssetWithUrls;
}

export interface PendingMediaUploadTicket {
  asset_id: string;
  upload_url: string;
  upload_token: string;
  storage_path: string;
  expires_at: string;
  max_size_bytes: number;
}

export interface MediaIngestionResult {
  asset: MediaAssetWithUrls;
  deduplicated: boolean;
  attachment: ContentMediaAttachmentWithAsset | null;
  upstream_notices: string[];
}

/**
 * Generates short-lived signed URLs for a ready media asset.
 * - `preview_url`: separate preview derivative if present, otherwise untouched original.
 * - `original_url`: ALWAYS the untouched original binary (for full-res inspection).
 * - `download_url`: ALWAYS the untouched original binary with Content-Disposition attachment.
 */
export async function signMediaAssetUrls(
  supabase: SupabaseClient<Database>,
  asset: MediaAssetRow,
  options: { includeDownload?: boolean } = {}
): Promise<MediaAssetWithUrls> {
  if (asset.status !== 'ready') {
    return {
      ...asset,
      preview_url: null,
      original_url: null,
      download_url: null,
    };
  }

  const bucket = supabase.storage.from(asset.storage_bucket || MEDIA_STORAGE_BUCKET);
  const previewPath = asset.preview_storage_path || asset.storage_path;

  const [previewRes, originalRes, downloadRes] = await Promise.all([
    bucket.createSignedUrl(previewPath, SIGNED_PREVIEW_TTL_SECONDS),
    previewPath === asset.storage_path
      ? Promise.resolve(null)
      : bucket.createSignedUrl(asset.storage_path, SIGNED_PREVIEW_TTL_SECONDS),
    options.includeDownload
      ? bucket.createSignedUrl(asset.storage_path, SIGNED_DOWNLOAD_TTL_SECONDS, {
          download: sanitizeDownloadFilename(asset.original_filename, asset.file_format),
        })
      : Promise.resolve(null),
  ]);

  const previewUrl = previewRes?.data?.signedUrl ?? null;
  const originalUrl =
    previewPath === asset.storage_path ? previewUrl : (originalRes?.data?.signedUrl ?? null);
  const downloadUrl = downloadRes?.data?.signedUrl ?? null;

  return {
    ...asset,
    preview_url: previewUrl,
    original_url: originalUrl,
    download_url: downloadUrl,
  };
}

/**
 * Verifies a content item exists inside the authorized workspace.
 */
async function assertContentInWorkspace(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string
): Promise<void> {
  const { data, error } = await supabase
    .from('content_items')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('id', contentItemId)
    .maybeSingle();

  if (error || !data) {
    throw new Error('Content item not found in workspace');
  }
}

/**
 * Phase 1 of two-phase direct-to-storage upload:
 * Creates a pending `media_assets` row and issues a short-lived Supabase signed upload URL.
 */
export async function createPendingMediaUpload(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  input: {
    filename: string;
    mime_type: string;
    size_bytes: number;
    source_type?: MediaSourceType;
    content_item_id?: string | null;
  },
  userId?: string | null
): Promise<PendingMediaUploadTicket> {
  const maxBytes = getMaxMediaFileSizeBytes();
  if (input.size_bytes <= 0) {
    throw new MediaValidationError('EMPTY_FILE', 'Uploaded file cannot be empty.');
  }
  if (input.size_bytes > maxBytes) {
    throw new MediaValidationError(
      'FILE_TOO_LARGE',
      `File size (${input.size_bytes} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`
    );
  }

  const normalizedMime = input.mime_type.trim().toLowerCase();
  const format = MIME_TO_FORMAT[normalizedMime];
  if (!format) {
    throw new MediaValidationError(
      'UNSUPPORTED_FORMAT',
      `Unsupported image MIME type: ${input.mime_type}. Supported: PNG, JPEG, WebP, GIF, AVIF, TIFF.`
    );
  }

  if (input.content_item_id) {
    await assertContentInWorkspace(supabase, workspaceId, input.content_item_id);
  }

  const safeFilename = sanitizeOriginalFilename(input.filename, format);
  const expiresAt = new Date(Date.now() + UPLOAD_TICKET_TTL_MS).toISOString();
  const placeholderId = crypto.randomUUID();
  const stagingPath = buildStagingStoragePath(workspaceId, placeholderId);

  const { data: inserted, error: insertErr } = await supabase
    .from('media_assets')
    .insert({
      id: placeholderId,
      workspace_id: workspaceId,
      status: 'pending' as MediaAssetStatus,
      storage_bucket: MEDIA_STORAGE_BUCKET,
      storage_path: stagingPath,
      original_filename: safeFilename,
      mime_type: FORMAT_TO_MIME[format],
      file_format: format,
      size_bytes: input.size_bytes,
      source_type: input.source_type ?? 'web_upload',
      source_metadata: {
        declared_mime_type: input.mime_type,
      } as Json,
      upload_expires_at: expiresAt,
      created_by: userId ?? null,
    })
    .select('id, storage_path')
    .single();

  if (insertErr || !inserted) {
    throw new Error(`Failed to initialize media upload: ${insertErr?.message ?? 'Unknown error'}`);
  }

  const { data: signed, error: signErr } = await supabase.storage
    .from(MEDIA_STORAGE_BUCKET)
    .createSignedUploadUrl(stagingPath);

  if (signErr || !signed) {
    // Clean up pending DB row immediately so no orphan remains
    await supabase
      .from('media_assets')
      .delete()
      .eq('workspace_id', workspaceId)
      .eq('id', inserted.id);
    throw new Error(`Failed to create signed upload URL: ${signErr?.message ?? 'Unknown error'}`);
  }

  return {
    asset_id: inserted.id,
    upload_url: signed.signedUrl,
    upload_token: signed.token,
    storage_path: stagingPath,
    expires_at: expiresAt,
    max_size_bytes: maxBytes,
  };
}

/**
 * Shared internal persistence step for a verified, untouched image buffer.
 * Handles workspace-scoped SHA-256 deduplication, writing untouched original to
 * `{workspaceId}/originals/{sha256}`, best-effort separate preview generation,
 * and optional attachment to a content item.
 */
async function persistVerifiedBuffer(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  buffer: Buffer,
  options: {
    originalFilename?: string | null;
    declaredMimeType?: string | null;
    expectedSha256?: string | null;
    sourceType: MediaSourceType;
    sourceMetadata?: Record<string, unknown>;
    pendingAssetId?: string | null;
    stagingPathToClean?: string | null;
    contentItemId?: string | null;
    altText?: string | null;
    userId?: string | null;
  }
): Promise<MediaIngestionResult> {
  const inspected = await inspectImageBuffer(buffer, {
    originalFilename: options.originalFilename,
    declaredMimeType: options.declaredMimeType,
    expectedSha256: options.expectedSha256,
  });

  if (options.contentItemId) {
    await assertContentInWorkspace(supabase, workspaceId, options.contentItemId);
  }

  // 1. Check workspace-scoped SHA-256 deduplication
  const { data: existingAsset } = await supabase
    .from('media_assets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('sha256', inspected.sha256)
    .eq('status', 'ready')
    .maybeSingle();

  let readyAsset: MediaAssetRow;
  let deduplicated = false;

  if (existingAsset) {
    deduplicated = true;
    readyAsset = existingAsset;

    // Clean up staging object & pending row if this was a two-phase upload
    if (options.stagingPathToClean) {
      await supabase.storage
        .from(MEDIA_STORAGE_BUCKET)
        .remove([options.stagingPathToClean])
        .catch(() => {});
    }
    if (options.pendingAssetId && options.pendingAssetId !== existingAsset.id) {
      await supabase
        .from('media_assets')
        .delete()
        .eq('workspace_id', workspaceId)
        .eq('id', options.pendingAssetId);
    }
  } else {
    // 2. Store untouched original binary byte-for-byte at content-addressed original path
    const originalPath = buildOriginalStoragePath(workspaceId, inspected.sha256);
    const { error: uploadOrigErr } = await supabase.storage
      .from(MEDIA_STORAGE_BUCKET)
      .upload(originalPath, buffer, {
        contentType: inspected.mimeType,
        upsert: true, // idempotent for identical sha256
      });

    if (uploadOrigErr) {
      throw new Error(`Failed to store original image binary: ${uploadOrigErr.message}`);
    }

    // 3. Best-effort separate preview derivative (NEVER touches originalBuffer or originalPath)
    let previewPath: string | null = null;
    const previewBuffer = await generateSeparatePreviewDerivative(buffer, inspected);
    if (previewBuffer) {
      const candidatePreviewPath = buildPreviewStoragePath(workspaceId, inspected.sha256);
      const { error: previewErr } = await supabase.storage
        .from(MEDIA_STORAGE_BUCKET)
        .upload(candidatePreviewPath, previewBuffer, {
          contentType: 'image/webp',
          upsert: true,
        });
      if (!previewErr) {
        previewPath = candidatePreviewPath;
      }
    }

    const mergedSourceMeta: Record<string, unknown> = {
      ...(options.sourceMetadata ?? {}),
      expected_sha256_verified: inspected.expectedSha256Verified,
      upstream_notices: inspected.upstreamNotices,
    };

    const assetPayload = {
      status: 'ready' as MediaAssetStatus,
      storage_bucket: MEDIA_STORAGE_BUCKET,
      storage_path: originalPath,
      preview_storage_path: previewPath,
      sha256: inspected.sha256,
      original_filename: inspected.originalFilename,
      mime_type: inspected.mimeType,
      file_format: inspected.format,
      size_bytes: inspected.sizeBytes,
      width: inspected.metadata.width,
      height: inspected.metadata.height,
      has_alpha: inspected.metadata.hasAlpha,
      color_profile: inspected.metadata.colorProfile,
      exif_orientation: inspected.metadata.exifOrientation,
      metadata: {
        channels: inspected.metadata.channels,
        depth: inspected.metadata.depth,
        density: inspected.metadata.density,
        has_exif: inspected.metadata.hasExif,
        has_icc: inspected.metadata.hasIcc,
        has_xmp: inspected.metadata.hasXmp,
        is_progressive: inspected.metadata.isProgressive,
        pages: inspected.metadata.pages,
      } as Json,
      source_type: options.sourceType,
      source_metadata: mergedSourceMeta as Json,
      upload_expires_at: null,
    };

    if (options.pendingAssetId) {
      const { data: updated, error: updateErr } = await supabase
        .from('media_assets')
        .update(assetPayload)
        .eq('workspace_id', workspaceId)
        .eq('id', options.pendingAssetId)
        .select('*')
        .single();

      if (updateErr || !updated) {
        // Handle rare concurrent race on unique (workspace_id, sha256)
        const { data: raceExisting } = await supabase
          .from('media_assets')
          .select('*')
          .eq('workspace_id', workspaceId)
          .eq('sha256', inspected.sha256)
          .eq('status', 'ready')
          .maybeSingle();

        if (raceExisting) {
          deduplicated = true;
          readyAsset = raceExisting;
          await supabase
            .from('media_assets')
            .delete()
            .eq('workspace_id', workspaceId)
            .eq('id', options.pendingAssetId);
        } else {
          throw new Error(`Failed to finalize media asset record: ${updateErr?.message}`);
        }
      } else {
        readyAsset = updated;
      }
    } else {
      const { data: inserted, error: insertErr } = await supabase
        .from('media_assets')
        .insert({
          workspace_id: workspaceId,
          created_by: options.userId ?? null,
          ...assetPayload,
        })
        .select('*')
        .single();

      if (insertErr || !inserted) {
        // Handle concurrent duplicate upload race
        const { data: raceExisting } = await supabase
          .from('media_assets')
          .select('*')
          .eq('workspace_id', workspaceId)
          .eq('sha256', inspected.sha256)
          .eq('status', 'ready')
          .maybeSingle();

        if (raceExisting) {
          deduplicated = true;
          readyAsset = raceExisting;
        } else {
          throw new Error(`Failed to create media asset record: ${insertErr?.message}`);
        }
      } else {
        readyAsset = inserted;
      }
    }

    // Remove staging object once original is safely committed
    if (options.stagingPathToClean) {
      await supabase.storage
        .from(MEDIA_STORAGE_BUCKET)
        .remove([options.stagingPathToClean])
        .catch(() => {});
    }
  }

  let attachment: ContentMediaAttachmentWithAsset | null = null;
  if (options.contentItemId) {
    const attached = await attachMediaToContent(
      supabase,
      workspaceId,
      options.contentItemId,
      [readyAsset.id],
      {
        altTexts: options.altText !== undefined ? { [readyAsset.id]: options.altText } : undefined,
        userId: options.userId,
      }
    );
    attachment = attached.find((a) => a.media_asset_id === readyAsset.id) ?? null;
  }

  const signedAsset = await signMediaAssetUrls(supabase, readyAsset, { includeDownload: true });

  return {
    asset: signedAsset,
    deduplicated,
    attachment,
    upstream_notices: inspected.upstreamNotices,
  };
}

/**
 * Phase 2 of two-phase upload:
 * Downloads staged bytes, verifies magic bytes / size / SHA-256, deduplicates,
 * promotes untouched original to `originals/{sha256}`, cleans up staging object,
 * and optionally attaches to a content item.
 *
 * On failure, cleans up both the staging storage object and pending DB record.
 */
export async function finalizePendingMediaUpload(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  assetId: string,
  options: {
    expectedSha256?: string | null;
    contentItemId?: string | null;
    altText?: string | null;
    userId?: string | null;
  } = {}
): Promise<MediaIngestionResult> {
  const { data: pending, error: fetchErr } = await supabase
    .from('media_assets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('id', assetId)
    .maybeSingle();

  if (fetchErr || !pending) {
    throw new Error('Media upload record not found in workspace');
  }

  // Idempotent if already finalized
  if (pending.status === 'ready') {
    let attachment: ContentMediaAttachmentWithAsset | null = null;
    if (options.contentItemId) {
      const attached = await attachMediaToContent(
        supabase,
        workspaceId,
        options.contentItemId,
        [pending.id],
        {
          altTexts: options.altText !== undefined ? { [pending.id]: options.altText } : undefined,
          userId: options.userId,
        }
      );
      attachment = attached.find((a) => a.media_asset_id === pending.id) ?? null;
    }
    const signedAsset = await signMediaAssetUrls(supabase, pending, { includeDownload: true });
    return {
      asset: signedAsset,
      deduplicated: false,
      attachment,
      upstream_notices: [],
    };
  }

  if (pending.status !== 'pending') {
    throw new Error(`Cannot finalize media upload with status "${pending.status}"`);
  }

  const stagingPath = pending.storage_path;

  const { data: blob, error: downloadErr } = await supabase.storage
    .from(pending.storage_bucket || MEDIA_STORAGE_BUCKET)
    .download(stagingPath);

  if (downloadErr || !blob) {
    throw new Error(
      'Uploaded binary not found in storage. Complete the HTTP PUT to the signed upload URL before finalizing.'
    );
  }

  const buffer = Buffer.from(await blob.arrayBuffer());

  try {
    const existingSourceMeta =
      pending.source_metadata && typeof pending.source_metadata === 'object' && !Array.isArray(pending.source_metadata)
        ? (pending.source_metadata as Record<string, unknown>)
        : {};

    return await persistVerifiedBuffer(supabase, workspaceId, buffer, {
      originalFilename: pending.original_filename,
      declaredMimeType:
        typeof existingSourceMeta.declared_mime_type === 'string'
          ? existingSourceMeta.declared_mime_type
          : pending.mime_type,
      expectedSha256: options.expectedSha256,
      sourceType: pending.source_type,
      sourceMetadata: existingSourceMeta,
      pendingAssetId: pending.id,
      stagingPathToClean: stagingPath,
      contentItemId: options.contentItemId,
      altText: options.altText,
      userId: options.userId ?? pending.created_by,
    });
  } catch (err) {
    // Cleanup failed staging file and pending DB record to guarantee zero inconsistent state
    await supabase.storage
      .from(pending.storage_bucket || MEDIA_STORAGE_BUCKET)
      .remove([stagingPath])
      .catch(() => {});
    await supabase
      .from('media_assets')
      .delete()
      .eq('workspace_id', workspaceId)
      .eq('id', pending.id);
    throw err;
  }
}

/**
 * Direct server-side binary ingestion (used by MCP `upload_media_from_file`,
 * `import_media_from_url`, and `upload_media_base64`).
 */
export async function ingestMediaBuffer(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  buffer: Buffer,
  options: {
    originalFilename?: string | null;
    declaredMimeType?: string | null;
    expectedSha256?: string | null;
    sourceType: MediaSourceType;
    sourceMetadata?: Record<string, unknown>;
    contentItemId?: string | null;
    altText?: string | null;
    userId?: string | null;
  }
): Promise<MediaIngestionResult> {
  return persistVerifiedBuffer(supabase, workspaceId, buffer, options);
}

/**
 * Attaches one or more ready workspace media assets to a content item.
 * Skips assets already attached to that content item (idempotent).
 */
export async function attachMediaToContent(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string,
  mediaAssetIds: string[],
  options: {
    altTexts?: Record<string, string | null>;
    userId?: string | null;
  } = {}
): Promise<ContentMediaAttachmentWithAsset[]> {
  await assertContentInWorkspace(supabase, workspaceId, contentItemId);

  const uniqueIds = Array.from(new Set(mediaAssetIds));
  if (uniqueIds.length === 0) {
    return listContentMedia(supabase, workspaceId, contentItemId);
  }

  // Verify all target assets exist, are ready, and belong to this workspace
  const { data: assets, error: assetErr } = await supabase
    .from('media_assets')
    .select('id, status')
    .eq('workspace_id', workspaceId)
    .in('id', uniqueIds);

  if (assetErr || !assets || assets.length !== uniqueIds.length) {
    throw new Error('One or more media assets were not found in this workspace');
  }

  const notReady = assets.find((a) => a.status !== 'ready');
  if (notReady) {
    throw new Error(`Media asset ${notReady.id} is not ready to be attached`);
  }

  // Fetch existing attachments to compute next sort_order and enforce limit
  const { data: existing } = await supabase
    .from('content_media_attachments')
    .select('media_asset_id, sort_order')
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .order('sort_order', { ascending: true });

  const existingAssetIds = new Set((existing ?? []).map((e) => e.media_asset_id));
  const toInsert = uniqueIds.filter((id) => !existingAssetIds.has(id));

  if ((existing?.length ?? 0) + toInsert.length > MAX_ATTACHMENTS_PER_CONTENT) {
    throw new Error(
      `Content item cannot exceed ${MAX_ATTACHMENTS_PER_CONTENT} media attachments`
    );
  }

  if (toInsert.length > 0) {
    const startOrder =
      existing && existing.length > 0
        ? Math.max(...existing.map((e) => e.sort_order)) + 1
        : 0;

    const rows = toInsert.map((assetId, idx) => ({
      workspace_id: workspaceId,
      content_item_id: contentItemId,
      media_asset_id: assetId,
      sort_order: startOrder + idx,
      alt_text: options.altTexts?.[assetId] ?? null,
      created_by: options.userId ?? null,
    }));

    const { error: insertErr } = await supabase
      .from('content_media_attachments')
      .insert(rows);

    if (insertErr) {
      throw new Error(`Failed to attach media to content item: ${insertErr.message}`);
    }
  }

  return listContentMedia(supabase, workspaceId, contentItemId);
}

/**
 * Lists all media attachments for a content item in sort_order, with short-lived signed URLs.
 */
export async function listContentMedia(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string,
  options: { includeDownload?: boolean } = {}
): Promise<ContentMediaAttachmentWithAsset[]> {
  const { data: rows, error } = await supabase
    .from('content_media_attachments')
    .select('*, media_assets (*)')
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });

  if (error) {
    throw new Error(`Failed to list content media attachments: ${error.message}`);
  }

  if (!rows || rows.length === 0) {
    return [];
  }

  const assetIds = rows.map((r) => r.media_asset_id);
  const { data: refRows } = await supabase
    .from('content_media_attachments')
    .select('media_asset_id')
    .eq('workspace_id', workspaceId)
    .in('media_asset_id', assetIds);

  const refCounts = new Map<string, number>();
  for (const ref of refRows ?? []) {
    refCounts.set(ref.media_asset_id, (refCounts.get(ref.media_asset_id) ?? 0) + 1);
  }

  const results: ContentMediaAttachmentWithAsset[] = [];
  for (const row of rows) {
    const rawAsset = (row as unknown as { media_assets?: MediaAssetRow | null }).media_assets;
    if (!rawAsset) continue;
    const signed = await signMediaAssetUrls(supabase, rawAsset, options);
    results.push({
      id: row.id,
      workspace_id: row.workspace_id,
      content_item_id: row.content_item_id,
      media_asset_id: row.media_asset_id,
      sort_order: row.sort_order,
      alt_text: row.alt_text,
      created_by: row.created_by,
      created_at: row.created_at,
      asset: {
        ...signed,
        reference_count: refCounts.get(rawAsset.id) ?? 1,
      },
    });
  }

  return results;
}

/**
 * Batch-fetches attachments for multiple content items (used for ContentCard thumbnails).
 */
export async function listMediaForContentItems(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemIds: string[]
): Promise<Map<string, ContentMediaAttachmentWithAsset[]>> {
  const map = new Map<string, ContentMediaAttachmentWithAsset[]>();
  if (contentItemIds.length === 0) return map;

  const { data: rows, error } = await supabase
    .from('content_media_attachments')
    .select('*, media_assets (*)')
    .eq('workspace_id', workspaceId)
    .in('content_item_id', contentItemIds)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });

  if (error || !rows || rows.length === 0) {
    return map;
  }

  // Deduplicate signing per unique media_asset_id
  const uniqueAssets = new Map<string, MediaAssetRow>();
  for (const row of rows) {
    const rawAsset = (row as unknown as { media_assets?: MediaAssetRow | null }).media_assets;
    if (rawAsset && !uniqueAssets.has(rawAsset.id)) {
      uniqueAssets.set(rawAsset.id, rawAsset);
    }
  }

  const signedAssets = new Map<string, MediaAssetWithUrls>();
  await Promise.all(
    Array.from(uniqueAssets.values()).map(async (asset) => {
      signedAssets.set(asset.id, await signMediaAssetUrls(supabase, asset));
    })
  );

  for (const row of rows) {
    const signed = signedAssets.get(row.media_asset_id);
    if (!signed) continue;
    const list = map.get(row.content_item_id) ?? [];
    list.push({
      id: row.id,
      workspace_id: row.workspace_id,
      content_item_id: row.content_item_id,
      media_asset_id: row.media_asset_id,
      sort_order: row.sort_order,
      alt_text: row.alt_text,
      created_by: row.created_by,
      created_at: row.created_at,
      asset: signed,
    });
    map.set(row.content_item_id, list);
  }

  return map;
}

/**
 * Reorders attachments for a content item according to the ordered `attachmentIds`.
 */
export async function reorderContentMedia(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string,
  attachmentIds: string[]
): Promise<ContentMediaAttachmentWithAsset[]> {
  await assertContentInWorkspace(supabase, workspaceId, contentItemId);

  const { data: existing, error } = await supabase
    .from('content_media_attachments')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId);

  if (error || !existing) {
    throw new Error('Failed to load existing attachments for reorder');
  }

  const existingIds = new Set(existing.map((e) => e.id));
  if (
    attachmentIds.length !== existingIds.size ||
    new Set(attachmentIds).size !== existingIds.size ||
    attachmentIds.some((id) => !existingIds.has(id))
  ) {
    throw new Error(
      'attachment_ids must contain every existing attachment ID for this content item exactly once'
    );
  }

  for (let i = 0; i < attachmentIds.length; i++) {
    const { error: updateErr } = await supabase
      .from('content_media_attachments')
      .update({ sort_order: i })
      .eq('workspace_id', workspaceId)
      .eq('content_item_id', contentItemId)
      .eq('id', attachmentIds[i]);

    if (updateErr) {
      throw new Error(`Failed to reorder attachment: ${updateErr.message}`);
    }
  }

  return listContentMedia(supabase, workspaceId, contentItemId);
}

/**
 * Replaces an existing attachment's media asset in place, preserving its sort_order.
 */
export async function replaceContentMedia(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string,
  attachmentId: string,
  newMediaAssetId: string,
  altText?: string | null
): Promise<ContentMediaAttachmentWithAsset[]> {
  await assertContentInWorkspace(supabase, workspaceId, contentItemId);

  const { data: targetAttachment, error: attErr } = await supabase
    .from('content_media_attachments')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .eq('id', attachmentId)
    .maybeSingle();

  if (attErr || !targetAttachment) {
    throw new Error('Attachment not found on this content item');
  }

  const { data: newAsset, error: assetErr } = await supabase
    .from('media_assets')
    .select('id, status')
    .eq('workspace_id', workspaceId)
    .eq('id', newMediaAssetId)
    .maybeSingle();

  if (assetErr || !newAsset || newAsset.status !== 'ready') {
    throw new Error('Replacement media asset not found or not ready in this workspace');
  }

  const updatePayload: Database['public']['Tables']['content_media_attachments']['Update'] = {
    media_asset_id: newMediaAssetId,
  };
  if (altText !== undefined) {
    updatePayload.alt_text = altText;
  }

  const { error: updateErr } = await supabase
    .from('content_media_attachments')
    .update(updatePayload)
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .eq('id', attachmentId);

  if (updateErr) {
    throw new Error(`Failed to replace attachment: ${updateErr.message}`);
  }

  return listContentMedia(supabase, workspaceId, contentItemId);
}

/**
 * Updates an attachment's alt text without altering its media asset.
 */
export async function updateContentMediaAltText(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string,
  attachmentId: string,
  altText: string | null
): Promise<ContentMediaAttachmentWithAsset[]> {
  await assertContentInWorkspace(supabase, workspaceId, contentItemId);

  const { error } = await supabase
    .from('content_media_attachments')
    .update({ alt_text: altText })
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .eq('id', attachmentId);

  if (error) {
    throw new Error(`Failed to update attachment alt text: ${error.message}`);
  }

  return listContentMedia(supabase, workspaceId, contentItemId);
}

/**
 * Detaches an attachment from a content item.
 * Safe for shared assets: never breaks other content items referencing the same asset.
 * Optionally deletes the underlying asset ONLY if `deleteIfUnreferenced` is true AND
 * zero other content items reference it.
 */
export async function removeContentMedia(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  contentItemId: string,
  attachmentId: string,
  options: { deleteIfUnreferenced?: boolean } = {}
): Promise<{
  removed: boolean;
  media_asset_id: string;
  asset_deleted: boolean;
  remaining_references: number;
}> {
  await assertContentInWorkspace(supabase, workspaceId, contentItemId);

  const { data: existing, error: fetchErr } = await supabase
    .from('content_media_attachments')
    .select('id, media_asset_id')
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .eq('id', attachmentId)
    .maybeSingle();

  if (fetchErr || !existing) {
    throw new Error('Attachment not found on this content item');
  }

  const { error: delErr } = await supabase
    .from('content_media_attachments')
    .delete()
    .eq('workspace_id', workspaceId)
    .eq('content_item_id', contentItemId)
    .eq('id', attachmentId);

  if (delErr) {
    throw new Error(`Failed to remove attachment: ${delErr.message}`);
  }

  const { count } = await supabase
    .from('content_media_attachments')
    .select('id', { count: 'exact', head: true })
    .eq('workspace_id', workspaceId)
    .eq('media_asset_id', existing.media_asset_id);

  const remainingReferences = count ?? 0;
  let assetDeleted = false;

  if (options.deleteIfUnreferenced && remainingReferences === 0) {
    const res = await deleteUnreferencedMediaAsset(supabase, workspaceId, existing.media_asset_id);
    assetDeleted = res.deleted;
  }

  return {
    removed: true,
    media_asset_id: existing.media_asset_id,
    asset_deleted: assetDeleted,
    remaining_references: remainingReferences,
  };
}

/**
 * Permanently deletes a media asset and its storage objects ONLY if zero content items
 * reference it. Refuses deletion if still attached anywhere.
 */
export async function deleteUnreferencedMediaAsset(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  mediaAssetId: string
): Promise<{ deleted: boolean; reason?: string }> {
  const { data: asset, error: fetchErr } = await supabase
    .from('media_assets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('id', mediaAssetId)
    .maybeSingle();

  if (fetchErr || !asset) {
    throw new Error('Media asset not found in workspace');
  }

  const { count } = await supabase
    .from('content_media_attachments')
    .select('id', { count: 'exact', head: true })
    .eq('workspace_id', workspaceId)
    .eq('media_asset_id', mediaAssetId);

  if ((count ?? 0) > 0) {
    return {
      deleted: false,
      reason: `Media asset is still referenced by ${count} content item(s).`,
    };
  }

  // Delete DB record first (protected by ON DELETE RESTRICT against concurrent attachments)
  const { error: delErr } = await supabase
    .from('media_assets')
    .delete()
    .eq('workspace_id', workspaceId)
    .eq('id', mediaAssetId);

  if (delErr) {
    throw new Error(`Cannot delete media asset: ${delErr.message}`);
  }

  const pathsToRemove = [asset.storage_path];
  if (asset.preview_storage_path) {
    pathsToRemove.push(asset.preview_storage_path);
  }

  await supabase.storage
    .from(asset.storage_bucket || MEDIA_STORAGE_BUCKET)
    .remove(pathsToRemove)
    .catch(() => {});

  return { deleted: true };
}

/**
 * Retrieves full metadata and reference count for a single workspace media asset.
 */
export async function getMediaAssetById(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  mediaAssetId: string,
  options: { includeDownload?: boolean } = {}
): Promise<MediaAssetWithUrls | null> {
  const { data: asset, error } = await supabase
    .from('media_assets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('id', mediaAssetId)
    .maybeSingle();

  if (error || !asset) {
    return null;
  }

  const { count } = await supabase
    .from('content_media_attachments')
    .select('id', { count: 'exact', head: true })
    .eq('workspace_id', workspaceId)
    .eq('media_asset_id', mediaAssetId);

  const signed = await signMediaAssetUrls(supabase, asset, options);
  return {
    ...signed,
    reference_count: count ?? 0,
  };
}

/**
 * Lists reusable ready media assets in a workspace (for the Media Library picker & MCP).
 */
export async function listWorkspaceMedia(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  options: { limit?: number; offset?: number; search?: string } = {}
): Promise<MediaAssetWithUrls[]> {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);

  let query = supabase
    .from('media_assets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('status', 'ready')
    .order('created_at', { ascending: false });

  if (options.search && options.search.trim().length > 0) {
    const term = options.search.trim().replace(/[%_]/g, '');
    if (term.length > 0) {
      query = query.ilike('original_filename', `%${term}%`);
    }
  }

  const { data: assets, error } = await query.range(offset, offset + limit - 1);

  if (error || !assets) {
    return [];
  }

  const assetIds = assets.map((a) => a.id);
  const refCounts = new Map<string, number>();
  if (assetIds.length > 0) {
    const { data: refs } = await supabase
      .from('content_media_attachments')
      .select('media_asset_id')
      .eq('workspace_id', workspaceId)
      .in('media_asset_id', assetIds);
    for (const ref of refs ?? []) {
      refCounts.set(ref.media_asset_id, (refCounts.get(ref.media_asset_id) ?? 0) + 1);
    }
  }

  return Promise.all(
    assets.map(async (asset) => {
      const signed = await signMediaAssetUrls(supabase, asset);
      return {
        ...signed,
        reference_count: refCounts.get(asset.id) ?? 0,
      };
    })
  );
}

/**
 * Generates an authorized short-lived download URL pointing strictly to the
 * untouched original binary in private storage.
 */
export async function createSignedOriginalDownloadUrl(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  mediaAssetId: string
): Promise<{
  media_asset_id: string;
  download_url: string;
  expires_in_seconds: number;
  original_filename: string;
  mime_type: string;
  file_format: MediaFileFormat;
  size_bytes: number;
  sha256: string;
}> {
  const { data: asset, error } = await supabase
    .from('media_assets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('id', mediaAssetId)
    .eq('status', 'ready')
    .maybeSingle();

  if (error || !asset || !asset.sha256) {
    throw new Error('Media asset not found in workspace');
  }

  const safeFilename = sanitizeDownloadFilename(asset.original_filename, asset.file_format);
  const { data: signed, error: signErr } = await supabase.storage
    .from(asset.storage_bucket || MEDIA_STORAGE_BUCKET)
    .createSignedUrl(asset.storage_path, SIGNED_DOWNLOAD_TTL_SECONDS, {
      download: safeFilename,
    });

  if (signErr || !signed?.signedUrl) {
    throw new Error(`Failed to generate original download URL: ${signErr?.message ?? 'Unknown error'}`);
  }

  return {
    media_asset_id: asset.id,
    download_url: signed.signedUrl,
    expires_in_seconds: SIGNED_DOWNLOAD_TTL_SECONDS,
    original_filename: asset.original_filename,
    mime_type: asset.mime_type,
    file_format: asset.file_format,
    size_bytes: asset.size_bytes,
    sha256: asset.sha256,
  };
}

/**
 * Purges abandoned `pending` media upload records whose upload window has expired,
 * deleting both their staging storage objects and DB rows.
 */
export async function cleanupExpiredPendingMedia(
  supabase: SupabaseClient<Database>,
  nowIso: string = new Date().toISOString()
): Promise<{ cleanedCount: number }> {
  const { data: expired, error } = await supabase
    .from('media_assets')
    .select('id, workspace_id, storage_bucket, storage_path')
    .eq('status', 'pending')
    .lt('upload_expires_at', nowIso)
    .limit(100);

  if (error || !expired || expired.length === 0) {
    return { cleanedCount: 0 };
  }

  const paths = expired.map((e) => e.storage_path);
  await supabase.storage
    .from(MEDIA_STORAGE_BUCKET)
    .remove(paths)
    .catch(() => {});

  const ids = expired.map((e) => e.id);
  const { error: delErr } = await supabase
    .from('media_assets')
    .delete()
    .in('id', ids)
    .eq('status', 'pending');

  if (delErr) {
    throw new Error(`Failed to clean up expired pending media: ${delErr.message}`);
  }

  return { cleanedCount: expired.length };
}

// -----------------------------------------------------------------------------
// BIDIRECTIONAL MCP RETRIEVAL: VISUAL INSPECTION & ORIGINAL FILE TRANSFER
// -----------------------------------------------------------------------------

export interface MediaAttachmentReferenceSummary {
  attachment_id: string;
  content_item_id: string;
  sort_order: number;
  alt_text: string | null;
  content_title: string | null;
  content_platform: string | null;
  content_status: string | null;
  content_scheduled_at: string | null;
}

export interface MediaRetrievalTarget {
  mediaAssetId?: string | null;
  contentItemId?: string | null;
  /** 1-based attachment index when resolving from contentItemId (defaults to 1). */
  attachmentIndex?: number;
  /** Retrieve multiple attachments on a content item (up to MCP_MULTI_IMAGE_MAX_COUNT). */
  includeAll?: boolean;
}

export interface VisualInspectionItemResult {
  imageBase64: string;
  imageMimeType: string;
  metadata: {
    media_asset_id: string;
    original_filename: string;
    mime_type: string;
    file_format: MediaFileFormat;
    original_dimensions: { width: number | null; height: number | null };
    original_size_bytes: number;
    sha256: string;
    has_alpha: boolean | null;
    color_profile: string | null;
    exif_orientation: number | null;
    source_type: MediaSourceType;
    representation: 'original' | 'preview';
    returned_mime_type: string;
    returned_size_bytes: number;
    returned_dimensions: { width: number | null; height: number | null };
    preview_reason: string | null;
    integrity_verified: boolean;
    attachment_references: MediaAttachmentReferenceSummary[];
    display_url: string | null;
    display_url_expires_in_seconds: number;
    original_download_url: string;
    original_download_expires_in_seconds: number;
  };
}

export interface OriginalFileRetrievalResult {
  delivery_method: 'inline_original_resource' | 'signed_download_url';
  reason: string | null;
  resourceUri: string;
  inlineBase64: string | null;
  metadata: {
    media_asset_id: string;
    original_filename: string;
    mime_type: string;
    file_format: MediaFileFormat;
    original_dimensions: { width: number | null; height: number | null };
    original_size_bytes: number;
    sha256: string;
    has_alpha: boolean | null;
    color_profile: string | null;
    exif_orientation: number | null;
    source_type: MediaSourceType;
    integrity_verified: boolean;
    attachment_references: MediaAttachmentReferenceSummary[];
    download_url: string;
    download_expires_in_seconds: number;
    inline_max_bytes: number;
  };
}

/**
 * Lists all content item attachment references for a ready workspace media asset.
 */
export async function getMediaAttachmentReferences(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  mediaAssetId: string
): Promise<MediaAttachmentReferenceSummary[]> {
  const { data: rows, error } = await supabase
    .from('content_media_attachments')
    .select('id, content_item_id, sort_order, alt_text')
    .eq('workspace_id', workspaceId)
    .eq('media_asset_id', mediaAssetId)
    .order('sort_order', { ascending: true });

  if (error || !rows || rows.length === 0) {
    return [];
  }

  const contentIds = Array.from(new Set(rows.map((r) => r.content_item_id)));
  const contentMap = new Map<
    string,
    { title: string | null; platform: string | null; status: string | null; scheduled_at: string | null }
  >();

  const { data: contents } = await supabase
    .from('content_items')
    .select('id, title, platform, status, scheduled_at')
    .eq('workspace_id', workspaceId)
    .in('id', contentIds);

  for (const item of contents ?? []) {
    contentMap.set(item.id, {
      title: item.title,
      platform: item.platform,
      status: item.status,
      scheduled_at: item.scheduled_at,
    });
  }

  return rows.map((row) => {
    const c = contentMap.get(row.content_item_id);
    return {
      attachment_id: row.id,
      content_item_id: row.content_item_id,
      sort_order: row.sort_order,
      alt_text: row.alt_text,
      content_title: c?.title ?? null,
      content_platform: c?.platform ?? null,
      content_status: c?.status ?? null,
      content_scheduled_at: c?.scheduled_at ?? null,
    };
  });
}

/**
 * Resolves one or more ready workspace media assets from either a direct `mediaAssetId`
 * or a `contentItemId` + 1-based `attachmentIndex` (or all attachments up to max count).
 * Strictly enforces workspace isolation.
 */
export async function resolveMediaAssetsForTarget(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  target: MediaRetrievalTarget
): Promise<MediaAssetRow[]> {
  if (target.mediaAssetId) {
    const { data: asset, error } = await supabase
      .from('media_assets')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('id', target.mediaAssetId)
      .eq('status', 'ready')
      .maybeSingle();

    if (error || !asset || !asset.sha256) {
      throw new Error('Media asset not found in workspace');
    }
    return [asset];
  }

  if (target.contentItemId) {
    await assertContentInWorkspace(supabase, workspaceId, target.contentItemId);

    const { data: rows, error } = await supabase
      .from('content_media_attachments')
      .select('*, media_assets (*)')
      .eq('workspace_id', workspaceId)
      .eq('content_item_id', target.contentItemId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error || !rows || rows.length === 0) {
      throw new Error('No media attachments found on this content item');
    }

    const readyAssets = rows
      .map((r) => (r as unknown as { media_assets?: MediaAssetRow | null }).media_assets)
      .filter((a): a is MediaAssetRow => Boolean(a && a.status === 'ready' && a.sha256));

    if (readyAssets.length === 0) {
      throw new Error('No ready media attachments found on this content item');
    }

    if (target.includeAll) {
      return readyAssets.slice(0, MCP_MULTI_IMAGE_MAX_COUNT);
    }

    const index1 = target.attachmentIndex ?? 1;
    if (index1 < 1 || index1 > readyAssets.length) {
      throw new Error(
        `Attachment index ${index1} is out of range. This content item has ${readyAssets.length} attachment(s).`
      );
    }

    return [readyAssets[index1 - 1]];
  }

  throw new Error('Provide either media_asset_id or content_item_id');
}

/**
 * Retrieves one or more images for multimodal AI visual inspection.
 *
 * Design guarantees:
 *   - Reads the untouched original from private storage and verifies its SHA-256.
 *   - Returns untouched original bytes when format & size are compatible with the
 *     requested detail level and transport budget.
 *   - Generates an ephemeral visual preview derivative ONLY when the original
 *     exceeds transport limits or uses a non-vision-native format (TIFF/AVIF),
 *     explicitly reporting `representation: "preview"` and `preview_reason`.
 *   - Never modifies or overwrites the stored original binary.
 *   - Always includes a short-lived `original_download_url` for untouched download.
 */
export async function retrieveMediaForVisualInspection(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  target: MediaRetrievalTarget,
  options: { detail?: 'standard' | 'high' } = {}
): Promise<VisualInspectionItemResult[]> {
  const detail = options.detail ?? 'standard';
  const assets = await resolveMediaAssetsForTarget(supabase, workspaceId, target);

  const isMulti = assets.length > 1;
  const perImageMaxBytes = isMulti
    ? Math.floor(MCP_MULTI_IMAGE_TOTAL_BUDGET_BYTES / assets.length)
    : detail === 'high'
      ? MCP_VISUAL_HIGH_MAX_BYTES
      : MCP_VISUAL_STANDARD_MAX_BYTES;
  const maxEdgePx =
    detail === 'high' ? MCP_VISUAL_HIGH_MAX_EDGE_PX : MCP_VISUAL_STANDARD_MAX_EDGE_PX;

  const results: VisualInspectionItemResult[] = [];

  for (const asset of assets) {
    const bucket = supabase.storage.from(asset.storage_bucket || MEDIA_STORAGE_BUCKET);
    const { data: blob, error: dlErr } = await bucket.download(asset.storage_path);
    if (dlErr || !blob) {
      throw new Error(`Failed to retrieve stored image for media asset ${asset.id}`);
    }

    const originalBuffer = Buffer.from(await blob.arrayBuffer());
    const actualSha = computeSha256(originalBuffer);
    if (actualSha !== asset.sha256) {
      throw new MediaValidationError(
        'INTEGRITY_MISMATCH',
        `Stored original integrity verification failed for media asset ${asset.id}.`
      );
    }

    const displayPath =
      asset.file_format === 'tiff' && asset.preview_storage_path
        ? asset.preview_storage_path
        : asset.preview_storage_path || asset.storage_path;

    const [references, downloadInfo, displaySignRes] = await Promise.all([
      getMediaAttachmentReferences(supabase, workspaceId, asset.id),
      createSignedOriginalDownloadUrl(supabase, workspaceId, asset.id),
      bucket.createSignedUrl(displayPath, SIGNED_PREVIEW_TTL_SECONDS),
    ]);

    const formatSupported = VISION_COMPATIBLE_FORMATS.has(asset.file_format);
    const withinSize = originalBuffer.length <= perImageMaxBytes;
    const withinDims =
      detail === 'high'
        ? true
        : (asset.width ?? 0) <= maxEdgePx && (asset.height ?? 0) <= maxEdgePx;

    let returnedBuffer: Buffer = originalBuffer;
    let returnedMime = asset.mime_type;
    let returnedWidth = asset.width;
    let returnedHeight = asset.height;
    let representation: 'original' | 'preview' = 'original';
    let previewReason: string | null = null;

    if (!formatSupported || !withinSize || !withinDims) {
      const reasons: string[] = [];
      if (!formatSupported) {
        reasons.push(`original format (${asset.file_format.toUpperCase()}) is not natively supported by vision models`);
      }
      if (!withinSize) {
        reasons.push(
          `original size (${originalBuffer.length} bytes) exceeds ${detail} inspection budget (${perImageMaxBytes} bytes)`
        );
      }
      if (!withinDims) {
        reasons.push(
          `original dimensions (${asset.width}x${asset.height}) exceed ${detail} inspection edge (${maxEdgePx}px); pass detail="high" for higher-resolution inspection`
        );
      }

      const derivative = await renderVisualInspectionDerivative(originalBuffer, {
        maxEdgePx,
        maxBytes: perImageMaxBytes,
        preferSharpText: detail === 'high',
      });

      returnedBuffer = derivative.buffer;
      returnedMime = derivative.mimeType;
      returnedWidth = derivative.width;
      returnedHeight = derivative.height;
      representation = 'preview';
      previewReason = reasons.join('; ');
    }

    results.push({
      imageBase64: returnedBuffer.toString('base64'),
      imageMimeType: returnedMime,
      metadata: {
        media_asset_id: asset.id,
        original_filename: asset.original_filename,
        mime_type: asset.mime_type,
        file_format: asset.file_format,
        original_dimensions: { width: asset.width, height: asset.height },
        original_size_bytes: asset.size_bytes,
        sha256: asset.sha256!,
        has_alpha: asset.has_alpha,
        color_profile: asset.color_profile,
        exif_orientation: asset.exif_orientation,
        source_type: asset.source_type,
        representation,
        returned_mime_type: returnedMime,
        returned_size_bytes: returnedBuffer.length,
        returned_dimensions: { width: returnedWidth, height: returnedHeight },
        preview_reason: previewReason,
        integrity_verified: true,
        attachment_references: references,
        display_url: displaySignRes?.data?.signedUrl ?? null,
        display_url_expires_in_seconds: SIGNED_PREVIEW_TTL_SECONDS,
        original_download_url: downloadInfo.download_url,
        original_download_expires_in_seconds: downloadInfo.expires_in_seconds,
      },
    });
  }

  return results;
}

/**
 * Retrieves the untouched original binary file for download or downstream editing.
 *
 * NON-NEGOTIABLE FIDELITY INVARIANTS:
 *   - NEVER resizes, recompresses, converts, or substitutes a preview.
 *   - When `delivery` is `'inline_resource'` (or `'auto'` and `size_bytes <= MCP_ORIGINAL_INLINE_MAX_BYTES`),
 *     downloads the untouched original bytes, verifies SHA-256, and returns them inline.
 *   - When the untouched original exceeds the 2.8 MB inline transport ceiling (or
 *     `delivery === 'download_url'`), returns `delivery_method: 'signed_download_url'`
 *     pointing directly to the untouched original in private storage.
 */
export async function retrieveMediaOriginalFile(
  supabase: SupabaseClient<Database>,
  workspaceId: string,
  target: Omit<MediaRetrievalTarget, 'includeAll'>,
  options: { delivery?: 'auto' | 'download_url' | 'inline_resource' } = {}
): Promise<OriginalFileRetrievalResult> {
  const delivery = options.delivery ?? 'auto';
  const [asset] = await resolveMediaAssetsForTarget(supabase, workspaceId, {
    ...target,
    includeAll: false,
  });

  const [references, downloadInfo] = await Promise.all([
    getMediaAttachmentReferences(supabase, workspaceId, asset.id),
    createSignedOriginalDownloadUrl(supabase, workspaceId, asset.id),
  ]);

  const safeUriFilename = encodeURIComponent(
    sanitizeDownloadFilename(asset.original_filename, asset.file_format)
  );
  const resourceUri = `zahi://media/${asset.id}/original/${safeUriFilename}`;

  const canDeliverInline =
    delivery !== 'download_url' && asset.size_bytes <= MCP_ORIGINAL_INLINE_MAX_BYTES;

  if (!canDeliverInline) {
    const reason =
      delivery === 'download_url'
        ? 'Caller requested signed_download_url delivery for the untouched original.'
        : `Untouched original (${asset.size_bytes} bytes) exceeds the ${MCP_ORIGINAL_INLINE_MAX_BYTES}-byte inline MCP response ceiling. Use download_url to retrieve the byte-for-byte original without compression.`;

    return {
      delivery_method: 'signed_download_url',
      reason,
      resourceUri,
      inlineBase64: null,
      metadata: {
        media_asset_id: asset.id,
        original_filename: asset.original_filename,
        mime_type: asset.mime_type,
        file_format: asset.file_format,
        original_dimensions: { width: asset.width, height: asset.height },
        original_size_bytes: asset.size_bytes,
        sha256: asset.sha256!,
        has_alpha: asset.has_alpha,
        color_profile: asset.color_profile,
        exif_orientation: asset.exif_orientation,
        source_type: asset.source_type,
        integrity_verified: true,
        attachment_references: references,
        download_url: downloadInfo.download_url,
        download_expires_in_seconds: downloadInfo.expires_in_seconds,
        inline_max_bytes: MCP_ORIGINAL_INLINE_MAX_BYTES,
      },
    };
  }

  const bucket = supabase.storage.from(asset.storage_bucket || MEDIA_STORAGE_BUCKET);
  const { data: blob, error: dlErr } = await bucket.download(asset.storage_path);
  if (dlErr || !blob) {
    throw new Error(`Failed to retrieve stored original for media asset ${asset.id}`);
  }

  const originalBuffer = Buffer.from(await blob.arrayBuffer());
  const actualSha = computeSha256(originalBuffer);
  if (actualSha !== asset.sha256) {
    throw new MediaValidationError(
      'INTEGRITY_MISMATCH',
      `Stored original integrity verification failed for media asset ${asset.id}.`
    );
  }

  return {
    delivery_method: 'inline_original_resource',
    reason: null,
    resourceUri,
    inlineBase64: originalBuffer.toString('base64'),
    metadata: {
      media_asset_id: asset.id,
      original_filename: asset.original_filename,
      mime_type: asset.mime_type,
      file_format: asset.file_format,
      original_dimensions: { width: asset.width, height: asset.height },
      original_size_bytes: asset.size_bytes,
      sha256: asset.sha256!,
      has_alpha: asset.has_alpha,
      color_profile: asset.color_profile,
      exif_orientation: asset.exif_orientation,
      source_type: asset.source_type,
      integrity_verified: true,
      attachment_references: references,
      download_url: downloadInfo.download_url,
      download_expires_in_seconds: downloadInfo.expires_in_seconds,
      inline_max_bytes: MCP_ORIGINAL_INLINE_MAX_BYTES,
    },
  };
}

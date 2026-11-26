import { z } from 'zod';
import type { McpRichToolOutput, McpToolContentBlock, ToolDefinition } from './types';
import { logAiAuditEvent } from './audit';
import { ZAHI_MEDIA_VIEWER_WIDGET_URI } from './media-widget';
import {
  attachMediaToContent,
  createPendingMediaUpload,
  createSignedOriginalDownloadUrl,
  finalizePendingMediaUpload,
  getMediaAssetById,
  ingestMediaBuffer,
  listContentMedia,
  listWorkspaceMedia,
  removeContentMedia,
  reorderContentMedia,
  replaceContentMedia,
  resolveMediaAssetsForTarget,
  retrieveMediaForVisualInspection,
  retrieveMediaOriginalFile,
} from '@/lib/services/media-service';
import { fetchExternalImageSafely } from '@/lib/media/ssrf';
import {
  HARD_BUCKET_MAX_BYTES,
  MAX_ATTACHMENTS_PER_CONTENT,
  MAX_BASE64_RAW_BYTES,
  SUPPORTED_MEDIA_MIME_TYPES,
} from '@/lib/media/constants';
import { MediaValidationError } from '@/lib/media/inspect';

const uuid = z.string().uuid();
const sha256Hex = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, 'expected_sha256 must be a 64-character hex SHA-256 digest');

const openAiFileParamSchema = z
  .object({
    download_url: z.string().url('download_url must be a valid HTTPS URL'),
    file_id: z.string().min(1, 'file_id is required'),
    mime_type: z.string().optional(),
    file_name: z.string().optional(),
    name: z.string().optional(),
    size: z.number().optional(),
  })
  .passthrough();

const uploadMediaFromFileSchema = z
  .object({
    file: openAiFileParamSchema.describe(
      'Attached or generated image file object provided by ChatGPT via openai/fileParams.'
    ),
    filename: z.string().trim().min(1).max(512).optional(),
    content_item_id: uuid.optional().nullable(),
    alt_text: z.string().trim().max(1000).optional().nullable(),
    expected_sha256: sha256Hex.optional().nullable(),
  })
  .strict();

const createMediaUploadToolSchema = z
  .object({
    filename: z.string().trim().min(1).max(512),
    mime_type: z
      .string()
      .trim()
      .toLowerCase()
      .refine(
        (v) => v === 'image/jpg' || SUPPORTED_MEDIA_MIME_TYPES.includes(v),
        'Unsupported image MIME type. Supported: PNG, JPEG, WebP, GIF, AVIF, TIFF.'
      ),
    size_bytes: z.number().int().min(1).max(HARD_BUCKET_MAX_BYTES),
    content_item_id: uuid.optional().nullable(),
  })
  .strict();

const finalizeMediaUploadToolSchema = z
  .object({
    asset_id: uuid,
    expected_sha256: sha256Hex.optional().nullable(),
    content_item_id: uuid.optional().nullable(),
    alt_text: z.string().trim().max(1000).optional().nullable(),
  })
  .strict();

const importMediaFromUrlToolSchema = z
  .object({
    url: z.string().url('Must be a valid HTTPS image URL'),
    filename: z.string().trim().min(1).max(512).optional(),
    content_item_id: uuid.optional().nullable(),
    alt_text: z.string().trim().max(1000).optional().nullable(),
    expected_sha256: sha256Hex.optional().nullable(),
  })
  .strict();

const uploadMediaBase64ToolSchema = z
  .object({
    filename: z.string().trim().min(1).max(512),
    base64_data: z
      .string()
      .min(16, 'base64_data is required')
      .max(Math.ceil((MAX_BASE64_RAW_BYTES * 4) / 3) + 128, 'Base64 payload exceeds 600 KB raw limit. Use create_media_upload for larger originals.'),
    mime_type: z.string().trim().optional(),
    expected_sha256: sha256Hex.optional().nullable(),
    content_item_id: uuid.optional().nullable(),
    alt_text: z.string().trim().max(1000).optional().nullable(),
  })
  .strict();

const attachMediaToolSchema = z
  .object({
    content_item_id: uuid,
    media_asset_ids: z.array(uuid).min(1).max(MAX_ATTACHMENTS_PER_CONTENT),
    alt_text: z.string().trim().max(1000).optional().nullable(),
  })
  .strict();

const reorderMediaToolSchema = z
  .object({
    content_item_id: uuid,
    attachment_ids: z.array(uuid).min(1).max(MAX_ATTACHMENTS_PER_CONTENT),
  })
  .strict();

const replaceMediaToolSchema = z
  .object({
    content_item_id: uuid,
    attachment_id: uuid,
    new_media_asset_id: uuid,
    alt_text: z.string().trim().max(1000).optional().nullable(),
  })
  .strict();

const removeMediaToolSchema = z
  .object({
    content_item_id: uuid,
    attachment_id: uuid,
    delete_if_unreferenced: z.boolean().default(false),
  })
  .strict();

const listContentMediaToolSchema = z
  .object({
    content_item_id: uuid,
    include_download_urls: z.boolean().default(false),
  })
  .strict();

const getMediaMetadataToolSchema = z
  .object({
    media_asset_id: uuid,
  })
  .strict();

const getMediaDownloadUrlToolSchema = z
  .object({
    media_asset_id: uuid.optional(),
    content_item_id: uuid.optional(),
    attachment_index: z
      .number()
      .int()
      .min(1)
      .max(MAX_ATTACHMENTS_PER_CONTENT)
      .default(1)
      .describe('1-based attachment order when resolving from content_item_id (defaults to 1).'),
  })
  .strict()
  .refine((d) => Boolean(d.media_asset_id || d.content_item_id), {
    message: 'Provide either media_asset_id or content_item_id',
  });

const getMediaImageToolSchema = z
  .object({
    media_asset_id: uuid.optional().describe('Direct workspace media_asset_id to visually inspect.'),
    content_item_id: uuid
      .optional()
      .describe('Content item ID whose attached image(s) should be retrieved for visual inspection.'),
    attachment_index: z
      .number()
      .int()
      .min(1)
      .max(MAX_ATTACHMENTS_PER_CONTENT)
      .default(1)
      .describe('1-based attachment index when retrieving a single image from content_item_id (defaults to 1).'),
    include_all: z
      .boolean()
      .default(false)
      .describe('When true with content_item_id, returns up to 4 attached images in one response for comparison.'),
    detail: z
      .enum(['standard', 'high'])
      .default('standard')
      .describe('Use "high" for dense screenshots, small text, or fine visual details; "standard" for general inspection.'),
  })
  .strict()
  .refine((d) => Boolean(d.media_asset_id || d.content_item_id), {
    message: 'Provide either media_asset_id or content_item_id',
  });

const getMediaOriginalToolSchema = z
  .object({
    media_asset_id: uuid.optional().describe('Direct workspace media_asset_id to retrieve untouched.'),
    content_item_id: uuid
      .optional()
      .describe('Content item ID whose attached original file should be retrieved.'),
    attachment_index: z
      .number()
      .int()
      .min(1)
      .max(MAX_ATTACHMENTS_PER_CONTENT)
      .default(1)
      .describe('1-based attachment index when resolving from content_item_id (defaults to 1).'),
    delivery: z
      .enum(['auto', 'download_url', 'inline_resource'])
      .default('auto')
      .describe(
        'auto: returns untouched original as an embedded MCP resource if <= 2.8 MB, else signed download_url; download_url: always returns short-lived signed download URL; inline_resource: requests embedded original resource (falls back to signed download_url without compression if > 2.8 MB).'
      ),
  })
  .strict()
  .refine((d) => Boolean(d.media_asset_id || d.content_item_id), {
    message: 'Provide either media_asset_id or content_item_id',
  });

const listWorkspaceMediaToolSchema = z
  .object({
    search: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('Optional case-insensitive filename substring filter (e.g. "waitlist", "screenshot").'),
    limit: z.number().int().min(1).max(100).default(30),
    offset: z.number().int().min(0).max(10000).default(0),
  })
  .strict();

function safeDecodeBase64(input: string): Buffer {
  // Strip optional data URI prefix (e.g., data:image/png;base64,...)
  const stripped = input.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(stripped) || stripped.length % 4 !== 0) {
    throw new MediaValidationError('CORRUPT_IMAGE', 'Invalid Base64 image data.');
  }
  const buffer = Buffer.from(stripped, 'base64');
  if (buffer.length > MAX_BASE64_RAW_BYTES) {
    throw new MediaValidationError(
      'FILE_TOO_LARGE',
      `Decoded Base64 image (${buffer.length} bytes) exceeds 600 KB inline limit. Use create_media_upload + HTTP PUT + finalize_media_upload for larger originals.`
    );
  }
  return buffer;
}

export const MEDIA_TOOLS: Record<string, ToolDefinition> = {
  upload_media_from_file: {
    name: 'upload_media_from_file',
    description:
      'Upload an original-quality image attached or generated in ChatGPT directly into Zahi private storage without compression, optionally attaching it to a content item. Uses native openai/fileParams transfer.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: uploadMediaFromFileSchema,
    meta: {
      'openai/fileParams': ['file'],
    },
    execute: async (c, v: z.infer<typeof uploadMediaFromFileSchema>) => {
      let fetched: Awaited<ReturnType<typeof fetchExternalImageSafely>>;
      try {
        fetched = await fetchExternalImageSafely(v.file.download_url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/HTTP (401|403|404|410)\b/.test(msg)) {
          throw new Error(
            `Temporary file download_url expired or is no longer accessible (${msg}). Ask the user to re-attach the image or retry with a fresh file reference.`
          );
        }
        throw err;
      }
      const originalFilename =
        v.filename || v.file.file_name || v.file.name || fetched.suggestedFilename || 'upload.png';

      const result = await ingestMediaBuffer(c.supabase, c.workspaceId, fetched.buffer, {
        originalFilename,
        declaredMimeType: v.file.mime_type || fetched.contentType,
        expectedSha256: v.expected_sha256,
        sourceType: 'mcp_file_param',
        sourceMetadata: {
          openai_file_id: v.file.file_id,
          source_host: new URL(fetched.finalUrl).hostname,
        },
        contentItemId: v.content_item_id,
        altText: v.alt_text,
        userId: c.userId,
      });

      await logAiAuditEvent(c.supabase, {
        workspaceId: c.workspaceId,
        actorType: 'ai_client',
        actorId: c.actorId,
        eventType: 'media.uploaded',
        entityType: 'media_asset',
        entityId: result.asset.id,
        details: {
          source_type: 'mcp_file_param',
          sha256: result.asset.sha256,
          size_bytes: result.asset.size_bytes,
          deduplicated: result.deduplicated,
          content_item_id: v.content_item_id ?? null,
        },
      }).catch(() => {});

      return result;
    },
  },

  create_media_upload: {
    name: 'create_media_upload',
    description:
      'Step 1 of 2 for uploading original-quality images up to 25 MB without Base64 overhead. Returns a short-lived signed upload_url for HTTP PUT of the raw binary bytes, followed by finalize_media_upload.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: createMediaUploadToolSchema,
    execute: async (c, v: z.infer<typeof createMediaUploadToolSchema>) => {
      return createPendingMediaUpload(
        c.supabase,
        c.workspaceId,
        {
          filename: v.filename,
          mime_type: v.mime_type,
          size_bytes: v.size_bytes,
          source_type: 'mcp_signed_upload',
          content_item_id: v.content_item_id,
        },
        c.userId
      );
    },
  },

  finalize_media_upload: {
    name: 'finalize_media_upload',
    description:
      'Step 2 of 2 after uploading raw image bytes via HTTP PUT to the signed upload_url from create_media_upload. Verifies magic bytes and SHA-256 integrity, deduplicates within the workspace, stores the untouched original, and optionally attaches to a content item.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: finalizeMediaUploadToolSchema,
    execute: async (c, v: z.infer<typeof finalizeMediaUploadToolSchema>) => {
      const result = await finalizePendingMediaUpload(c.supabase, c.workspaceId, v.asset_id, {
        expectedSha256: v.expected_sha256,
        contentItemId: v.content_item_id,
        altText: v.alt_text,
        userId: c.userId,
      });

      await logAiAuditEvent(c.supabase, {
        workspaceId: c.workspaceId,
        actorType: 'ai_client',
        actorId: c.actorId,
        eventType: 'media.uploaded',
        entityType: 'media_asset',
        entityId: result.asset.id,
        details: {
          source_type: 'mcp_signed_upload',
          sha256: result.asset.sha256,
          size_bytes: result.asset.size_bytes,
          deduplicated: result.deduplicated,
          content_item_id: v.content_item_id ?? null,
        },
      }).catch(() => {});

      return result;
    },
  },

  import_media_from_url: {
    name: 'import_media_from_url',
    description:
      'Download an original-quality image from a public HTTPS URL with SSRF protection, verify its binary format and SHA-256 checksum, store it untouched in private workspace storage, and optionally attach it to a content item.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: importMediaFromUrlToolSchema,
    execute: async (c, v: z.infer<typeof importMediaFromUrlToolSchema>) => {
      const fetched = await fetchExternalImageSafely(v.url);
      const result = await ingestMediaBuffer(c.supabase, c.workspaceId, fetched.buffer, {
        originalFilename: v.filename || fetched.suggestedFilename || 'imported-image.png',
        declaredMimeType: fetched.contentType,
        expectedSha256: v.expected_sha256,
        sourceType: 'mcp_url_import',
        sourceMetadata: {
          source_host: new URL(fetched.finalUrl).hostname,
        },
        contentItemId: v.content_item_id,
        altText: v.alt_text,
        userId: c.userId,
      });

      await logAiAuditEvent(c.supabase, {
        workspaceId: c.workspaceId,
        actorType: 'ai_client',
        actorId: c.actorId,
        eventType: 'media.uploaded',
        entityType: 'media_asset',
        entityId: result.asset.id,
        details: {
          source_type: 'mcp_url_import',
          sha256: result.asset.sha256,
          size_bytes: result.asset.size_bytes,
          deduplicated: result.deduplicated,
          content_item_id: v.content_item_id ?? null,
        },
      }).catch(() => {});

      return result;
    },
  },

  upload_media_base64: {
    name: 'upload_media_base64',
    description:
      'Fallback for small images (<= 600 KB raw) when out-of-band upload or openai/fileParams is unavailable. Supply expected_sha256 when possible to guard against Base64 transcription errors.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: uploadMediaBase64ToolSchema,
    execute: async (c, v: z.infer<typeof uploadMediaBase64ToolSchema>) => {
      const buffer = safeDecodeBase64(v.base64_data);
      const result = await ingestMediaBuffer(c.supabase, c.workspaceId, buffer, {
        originalFilename: v.filename,
        declaredMimeType: v.mime_type,
        expectedSha256: v.expected_sha256,
        sourceType: 'mcp_base64',
        contentItemId: v.content_item_id,
        altText: v.alt_text,
        userId: c.userId,
      });

      await logAiAuditEvent(c.supabase, {
        workspaceId: c.workspaceId,
        actorType: 'ai_client',
        actorId: c.actorId,
        eventType: 'media.uploaded',
        entityType: 'media_asset',
        entityId: result.asset.id,
        details: {
          source_type: 'mcp_base64',
          sha256: result.asset.sha256,
          size_bytes: result.asset.size_bytes,
          deduplicated: result.deduplicated,
          content_item_id: v.content_item_id ?? null,
        },
      }).catch(() => {});

      return result;
    },
  },

  attach_media_to_content: {
    name: 'attach_media_to_content',
    description:
      'Attach one or more existing workspace media assets to a content item without duplicating storage.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: attachMediaToolSchema,
    execute: async (c, v: z.infer<typeof attachMediaToolSchema>) => {
      const altTexts =
        v.alt_text !== undefined
          ? Object.fromEntries(v.media_asset_ids.map((id) => [id, v.alt_text ?? null]))
          : undefined;
      return attachMediaToContent(c.supabase, c.workspaceId, v.content_item_id, v.media_asset_ids, {
        altTexts,
        userId: c.userId,
      });
    },
  },

  reorder_content_media: {
    name: 'reorder_content_media',
    description:
      'Reorder the media attachments on a content item by providing all attachment IDs in the desired order.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: reorderMediaToolSchema,
    execute: (c, v: z.infer<typeof reorderMediaToolSchema>) =>
      reorderContentMedia(c.supabase, c.workspaceId, v.content_item_id, v.attachment_ids),
  },

  replace_content_media: {
    name: 'replace_content_media',
    description:
      'Replace an attachment on a content item with another workspace media asset while preserving its position.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: replaceMediaToolSchema,
    execute: (c, v: z.infer<typeof replaceMediaToolSchema>) =>
      replaceContentMedia(
        c.supabase,
        c.workspaceId,
        v.content_item_id,
        v.attachment_id,
        v.new_media_asset_id,
        v.alt_text
      ),
  },

  remove_content_media: {
    name: 'remove_content_media',
    description:
      'Detach a media attachment from a content item safely without affecting other content items that reuse the same image.',
    category: 'write',
    requiredScopes: ['content:write'],
    schema: removeMediaToolSchema,
    execute: (c, v: z.infer<typeof removeMediaToolSchema>) =>
      removeContentMedia(c.supabase, c.workspaceId, v.content_item_id, v.attachment_id, {
        deleteIfUnreferenced: v.delete_if_unreferenced,
      }),
  },

  list_content_media: {
    name: 'list_content_media',
    description:
      'List all media attachments on a content item in display order with original file metadata (filename, format, MIME, dimensions, size, SHA-256).',
    category: 'read',
    requiredScopes: ['content:read'],
    schema: listContentMediaToolSchema,
    execute: (c, v: z.infer<typeof listContentMediaToolSchema>) =>
      listContentMedia(c.supabase, c.workspaceId, v.content_item_id, {
        includeDownload: v.include_download_urls,
      }),
  },

  get_media_metadata: {
    name: 'get_media_metadata',
    description:
      'Retrieve original file metadata (filename, format, MIME, dimensions, size, SHA-256, color profile, transparency, reference count) for a workspace media asset.',
    category: 'read',
    requiredScopes: ['content:read'],
    schema: getMediaMetadataToolSchema,
    execute: async (c, v: z.infer<typeof getMediaMetadataToolSchema>) => {
      const asset = await getMediaAssetById(c.supabase, c.workspaceId, v.media_asset_id);
      if (!asset) {
        throw new Error('Media asset not found');
      }
      return asset;
    },
  },

  get_media_image: {
    name: 'get_media_image',
    description:
      'Retrieve actual image content from Zahi as native MCP image content block(s) for multimodal visual inspection, alongside an inline ChatGPT Skybridge viewer widget, structured original metadata, attachment references, and a short-lived original download URL. Accepts media_asset_id or content_item_id (with optional 1-based attachment_index or include_all=true). Use detail="high" for screenshots or fine text. Never alters stored originals.',
    category: 'read',
    requiredScopes: ['content:read'],
    schema: getMediaImageToolSchema,
    meta: {
      'openai/outputTemplate': ZAHI_MEDIA_VIEWER_WIDGET_URI,
      'openai/widgetAccessible': true,
      'openai/toolInvocation/invoking': 'Retrieving image from Zahi…',
      'openai/toolInvocation/invoked': 'Image retrieved from Zahi',
    },
    execute: async (c, v: z.infer<typeof getMediaImageToolSchema>): Promise<McpRichToolOutput> => {
      const items = await retrieveMediaForVisualInspection(
        c.supabase,
        c.workspaceId,
        {
          mediaAssetId: v.media_asset_id,
          contentItemId: v.content_item_id,
          attachmentIndex: v.attachment_index,
          includeAll: v.include_all,
        },
        { detail: v.detail }
      );

      const content: McpToolContentBlock[] = [];
      for (const item of items) {
        content.push({
          type: 'image',
          data: item.imageBase64,
          mimeType: item.imageMimeType,
          annotations: {
            audience: ['user', 'assistant'],
            priority: 1.0,
          },
        });
      }

      const structuredPayload =
        items.length === 1
          ? {
              count: 1,
              image: items[0].metadata,
              images: [items[0].metadata],
            }
          : {
              count: items.length,
              images: items.map((i) => i.metadata),
            };

      content.push({
        type: 'text',
        text: JSON.stringify(structuredPayload, null, 2),
        annotations: {
          audience: ['assistant'],
          priority: 0.8,
        },
      });

      return {
        __mcpRichOutput: true,
        content,
        structuredContent: structuredPayload,
      };
    },
  },

  get_media_original: {
    name: 'get_media_original',
    description:
      'Retrieve the untouched, byte-for-byte original media file (never resized, recompressed, or format-converted) with SHA-256 verification. Returns an embedded MCP binary resource when <= 2.8 MB (unless delivery="download_url") plus a short-lived authorized download URL for direct download or larger files.',
    category: 'read',
    requiredScopes: ['content:read'],
    schema: getMediaOriginalToolSchema,
    execute: async (c, v: z.infer<typeof getMediaOriginalToolSchema>): Promise<McpRichToolOutput> => {
      const res = await retrieveMediaOriginalFile(
        c.supabase,
        c.workspaceId,
        {
          mediaAssetId: v.media_asset_id,
          contentItemId: v.content_item_id,
          attachmentIndex: v.attachment_index,
        },
        { delivery: v.delivery }
      );

      const content: McpToolContentBlock[] = [];
      if (res.delivery_method === 'inline_original_resource' && res.inlineBase64) {
        content.push({
          type: 'resource',
          resource: {
            uri: res.resourceUri,
            mimeType: res.metadata.mime_type,
            blob: res.inlineBase64,
          },
        });
      }

      const structuredPayload = {
        delivery_method: res.delivery_method,
        reason: res.reason,
        resource_uri: res.resourceUri,
        ...res.metadata,
      };

      content.push({
        type: 'text',
        text: JSON.stringify(structuredPayload, null, 2),
      });

      return {
        __mcpRichOutput: true,
        content,
        structuredContent: structuredPayload,
      };
    },
  },

  get_media_download_url: {
    name: 'get_media_download_url',
    description:
      'Obtain a short-lived authorized download URL pointing directly to the untouched original binary file, along with its authoritative SHA-256 checksum. Accepts media_asset_id or content_item_id + attachment_index.',
    category: 'read',
    requiredScopes: ['content:read'],
    schema: getMediaDownloadUrlToolSchema,
    execute: async (c, v: z.infer<typeof getMediaDownloadUrlToolSchema>) => {
      let assetId = v.media_asset_id;
      if (!assetId) {
        const [resolved] = await resolveMediaAssetsForTarget(c.supabase, c.workspaceId, {
          contentItemId: v.content_item_id,
          attachmentIndex: v.attachment_index,
        });
        assetId = resolved.id;
      }
      return createSignedOriginalDownloadUrl(c.supabase, c.workspaceId, assetId);
    },
  },

  list_workspace_media: {
    name: 'list_workspace_media',
    description:
      'List reusable original media assets already stored in this workspace (with optional filename search filter) so they can be inspected, downloaded, or attached to multiple content items without duplicating storage.',
    category: 'read',
    requiredScopes: ['content:read'],
    schema: listWorkspaceMediaToolSchema,
    execute: (c, v: z.infer<typeof listWorkspaceMediaToolSchema>) =>
      listWorkspaceMedia(c.supabase, c.workspaceId, {
        search: v.search,
        limit: v.limit,
        offset: v.offset,
      }),
  },
};

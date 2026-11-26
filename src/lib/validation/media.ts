import { z } from 'zod';
import {
  HARD_BUCKET_MAX_BYTES,
  MAX_ATTACHMENTS_PER_CONTENT,
  SUPPORTED_MEDIA_MIME_TYPES,
} from '@/lib/media/constants';

const sha256Schema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, 'expected_sha256 must be a 64-character hex SHA-256 digest');

export const createMediaUploadSchema = z.object({
  filename: z.string().trim().min(1, 'Filename is required').max(512, 'Filename is too long'),
  mime_type: z
    .string()
    .trim()
    .toLowerCase()
    .refine(
      (val) => val === 'image/jpg' || SUPPORTED_MEDIA_MIME_TYPES.includes(val),
      'Unsupported image MIME type. Supported: PNG, JPEG, WebP, GIF, AVIF, TIFF.'
    ),
  size_bytes: z
    .number()
    .int('File size must be an integer')
    .min(1, 'File cannot be empty')
    .max(HARD_BUCKET_MAX_BYTES, 'File exceeds maximum allowed size'),
  content_item_id: z.string().uuid('Invalid content_item_id').optional().nullable(),
  alt_text: z.string().trim().max(1000).optional().nullable(),
});

export const finalizeMediaUploadSchema = z.object({
  expected_sha256: sha256Schema.optional().nullable(),
  content_item_id: z.string().uuid('Invalid content_item_id').optional().nullable(),
  alt_text: z.string().trim().max(1000).optional().nullable(),
});

export const attachMediaSchema = z.object({
  content_item_id: z.string().uuid('Invalid content_item_id'),
  media_asset_ids: z
    .array(z.string().uuid('Invalid media_asset_id'))
    .min(1, 'Provide at least one media_asset_id')
    .max(MAX_ATTACHMENTS_PER_CONTENT, `Cannot attach more than ${MAX_ATTACHMENTS_PER_CONTENT} images`),
  alt_texts: z.record(z.string(), z.string().trim().max(1000).nullable()).optional(),
});

export const reorderMediaSchema = z.object({
  content_item_id: z.string().uuid('Invalid content_item_id'),
  attachment_ids: z
    .array(z.string().uuid('Invalid attachment_id'))
    .min(1, 'Provide ordered attachment_ids')
    .max(MAX_ATTACHMENTS_PER_CONTENT),
});

export const replaceMediaSchema = z.object({
  content_item_id: z.string().uuid('Invalid content_item_id'),
  attachment_id: z.string().uuid('Invalid attachment_id'),
  new_media_asset_id: z.string().uuid('Invalid new_media_asset_id'),
  alt_text: z.string().trim().max(1000).optional().nullable(),
});

export const removeMediaSchema = z.object({
  content_item_id: z.string().uuid('Invalid content_item_id'),
  attachment_id: z.string().uuid('Invalid attachment_id'),
  delete_if_unreferenced: z.boolean().default(false),
});

export type CreateMediaUploadInput = z.infer<typeof createMediaUploadSchema>;
export type FinalizeMediaUploadInput = z.infer<typeof finalizeMediaUploadSchema>;
export type AttachMediaInput = z.infer<typeof attachMediaSchema>;
export type ReorderMediaInput = z.infer<typeof reorderMediaSchema>;
export type ReplaceMediaInput = z.infer<typeof replaceMediaSchema>;
export type RemoveMediaInput = z.infer<typeof removeMediaSchema>;

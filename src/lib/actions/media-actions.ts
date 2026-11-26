'use server';

import { revalidatePath } from 'next/cache';
import { ZodError } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { resolveAuthorizedWorkspace } from '@/lib/auth/workspace';
import {
  attachMediaToContent,
  deleteUnreferencedMediaAsset,
  listContentMedia,
  listWorkspaceMedia,
  removeContentMedia,
  reorderContentMedia,
  replaceContentMedia,
  updateContentMediaAltText,
  type ContentMediaAttachmentWithAsset,
  type MediaAssetWithUrls,
} from '@/lib/services/media-service';
import {
  attachMediaSchema,
  removeMediaSchema,
  reorderMediaSchema,
  replaceMediaSchema,
} from '@/lib/validation/media';

export interface MediaActionResult<T = unknown> {
  success?: boolean;
  error?: string;
  data?: T;
}

function formatSafeError(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues.map((i) => i.message).join('; ');
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'An unexpected error occurred while processing media';
}

async function authorizeWorkspaceForAction(
  candidateWorkspaceId?: string,
  requireWrite = false
) {
  const supabase = await createClient();
  const { data: authData } = await supabase.auth.getUser();
  if (!authData.user) {
    return { error: 'Authentication required' as const };
  }

  const { workspaceId, role, error: wsError } = await resolveAuthorizedWorkspace(
    supabase,
    authData.user.id,
    candidateWorkspaceId
  );

  if (wsError || !workspaceId) {
    return { error: wsError || ('Workspace access denied' as const) };
  }

  if (requireWrite && role === 'viewer') {
    return { error: 'Workspace viewers do not have permission to modify media attachments' as const };
  }

  return { supabase, userId: authData.user.id, workspaceId };
}

export async function listContentMediaAction(
  workspaceId: string,
  contentItemId: string
): Promise<MediaActionResult<ContentMediaAttachmentWithAsset[]>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId);
    if ('error' in auth) return { error: auth.error };

    const attachments = await listContentMedia(auth.supabase, auth.workspaceId, contentItemId);
    return { success: true, data: attachments };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function listWorkspaceMediaAction(
  workspaceId: string,
  options?: { limit?: number; offset?: number }
): Promise<MediaActionResult<MediaAssetWithUrls[]>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId);
    if ('error' in auth) return { error: auth.error };

    const assets = await listWorkspaceMedia(auth.supabase, auth.workspaceId, options);
    return { success: true, data: assets };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function attachMediaToContentAction(
  workspaceId: string,
  contentItemId: string,
  mediaAssetIds: string[],
  altTexts?: Record<string, string | null>
): Promise<MediaActionResult<ContentMediaAttachmentWithAsset[]>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId, true);
    if ('error' in auth) return { error: auth.error };

    const parsed = attachMediaSchema.parse({
      content_item_id: contentItemId,
      media_asset_ids: mediaAssetIds,
      alt_texts: altTexts,
    });

    const attachments = await attachMediaToContent(
      auth.supabase,
      auth.workspaceId,
      parsed.content_item_id,
      parsed.media_asset_ids,
      { altTexts: parsed.alt_texts, userId: auth.userId }
    );

    revalidatePath('/content');
    revalidatePath('/calendar');
    return { success: true, data: attachments };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function reorderContentMediaAction(
  workspaceId: string,
  contentItemId: string,
  attachmentIds: string[]
): Promise<MediaActionResult<ContentMediaAttachmentWithAsset[]>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId, true);
    if ('error' in auth) return { error: auth.error };

    const parsed = reorderMediaSchema.parse({
      content_item_id: contentItemId,
      attachment_ids: attachmentIds,
    });

    const attachments = await reorderContentMedia(
      auth.supabase,
      auth.workspaceId,
      parsed.content_item_id,
      parsed.attachment_ids
    );

    revalidatePath('/content');
    return { success: true, data: attachments };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function replaceContentMediaAction(
  workspaceId: string,
  contentItemId: string,
  attachmentId: string,
  newMediaAssetId: string,
  altText?: string | null
): Promise<MediaActionResult<ContentMediaAttachmentWithAsset[]>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId, true);
    if ('error' in auth) return { error: auth.error };

    const parsed = replaceMediaSchema.parse({
      content_item_id: contentItemId,
      attachment_id: attachmentId,
      new_media_asset_id: newMediaAssetId,
      alt_text: altText,
    });

    const attachments = await replaceContentMedia(
      auth.supabase,
      auth.workspaceId,
      parsed.content_item_id,
      parsed.attachment_id,
      parsed.new_media_asset_id,
      parsed.alt_text
    );

    revalidatePath('/content');
    return { success: true, data: attachments };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function updateContentMediaAltTextAction(
  workspaceId: string,
  contentItemId: string,
  attachmentId: string,
  altText: string | null
): Promise<MediaActionResult<ContentMediaAttachmentWithAsset[]>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId, true);
    if ('error' in auth) return { error: auth.error };

    const attachments = await updateContentMediaAltText(
      auth.supabase,
      auth.workspaceId,
      contentItemId,
      attachmentId,
      altText
    );

    revalidatePath('/content');
    return { success: true, data: attachments };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function removeContentMediaAction(
  workspaceId: string,
  contentItemId: string,
  attachmentId: string,
  deleteIfUnreferenced = false
): Promise<
  MediaActionResult<{
    removed: boolean;
    media_asset_id: string;
    asset_deleted: boolean;
    remaining_references: number;
  }>
> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId, true);
    if ('error' in auth) return { error: auth.error };

    const parsed = removeMediaSchema.parse({
      content_item_id: contentItemId,
      attachment_id: attachmentId,
      delete_if_unreferenced: deleteIfUnreferenced,
    });

    const result = await removeContentMedia(
      auth.supabase,
      auth.workspaceId,
      parsed.content_item_id,
      parsed.attachment_id,
      { deleteIfUnreferenced: parsed.delete_if_unreferenced }
    );

    revalidatePath('/content');
    return { success: true, data: result };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

export async function deleteUnreferencedMediaAssetAction(
  workspaceId: string,
  mediaAssetId: string
): Promise<MediaActionResult<{ deleted: boolean; reason?: string }>> {
  try {
    const auth = await authorizeWorkspaceForAction(workspaceId, true);
    if ('error' in auth) return { error: auth.error };

    const result = await deleteUnreferencedMediaAsset(
      auth.supabase,
      auth.workspaceId,
      mediaAssetId
    );

    revalidatePath('/content');
    return { success: true, data: result };
  } catch (err) {
    return { error: formatSafeError(err) };
  }
}

import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { resolveAuthorizedWorkspace } from '@/lib/auth/workspace';
import { finalizeMediaUploadSchema } from '@/lib/validation/media';
import { finalizePendingMediaUpload } from '@/lib/services/media-service';
import { MediaValidationError } from '@/lib/media/inspect';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  context: { params: Promise<{ assetId: string }> }
) {
  try {
    const { assetId } = await context.params;
    if (!UUID_REGEX.test(assetId)) {
      return NextResponse.json(
        { error: 'Invalid asset ID' },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }

    const supabase = await createClient();
    const { data: authData } = await supabase.auth.getUser();
    if (!authData.user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401, headers: SECURITY_HEADERS }
      );
    }

    const body = await request.json().catch(() => ({}));
    const rawObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const { workspace_id: candidateWorkspaceId, ...rest } = rawObj;

    const { workspaceId, role, error: wsError } = await resolveAuthorizedWorkspace(
      supabase,
      authData.user.id,
      typeof candidateWorkspaceId === 'string' ? candidateWorkspaceId : undefined
    );

    if (wsError || !workspaceId) {
      return NextResponse.json(
        { error: wsError || 'Workspace access denied' },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    if (role === 'viewer') {
      return NextResponse.json(
        { error: 'Workspace viewers cannot finalize media uploads' },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    const parsed = finalizeMediaUploadSchema.parse(rest);
    const result = await finalizePendingMediaUpload(supabase, workspaceId, assetId, {
      expectedSha256: parsed.expected_sha256,
      contentItemId: parsed.content_item_id,
      altText: parsed.alt_text,
      userId: authData.user.id,
    });

    return NextResponse.json(result, { status: 200, headers: SECURITY_HEADERS });
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json(
        { error: err.issues.map((i) => i.message).join('; ') },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }
    if (err instanceof MediaValidationError) {
      const status =
        err.code === 'FILE_TOO_LARGE'
          ? 413
          : err.code === 'INTEGRITY_MISMATCH'
            ? 422
            : 400;
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status, headers: SECURITY_HEADERS }
      );
    }
    const message = err instanceof Error ? err.message : 'Failed to finalize media upload';
    const status = message.toLowerCase().includes('not found') ? 404 : 500;
    return NextResponse.json({ error: message }, { status, headers: SECURITY_HEADERS });
  }
}

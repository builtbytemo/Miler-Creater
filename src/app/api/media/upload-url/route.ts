import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { resolveAuthorizedWorkspace } from '@/lib/auth/workspace';
import { createMediaUploadSchema } from '@/lib/validation/media';
import { createPendingMediaUpload } from '@/lib/services/media-service';
import { MediaValidationError } from '@/lib/media/inspect';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const { data: authData } = await supabase.auth.getUser();
    if (!authData.user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401, headers: SECURITY_HEADERS }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Invalid JSON request body' },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }

    const { workspace_id: candidateWorkspaceId, ...rest } = body as Record<string, unknown>;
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
        { error: 'Workspace viewers cannot upload media' },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    const parsed = createMediaUploadSchema.parse(rest);
    const ticket = await createPendingMediaUpload(
      supabase,
      workspaceId,
      {
        filename: parsed.filename,
        mime_type: parsed.mime_type,
        size_bytes: parsed.size_bytes,
        source_type: 'web_upload',
        content_item_id: parsed.content_item_id,
      },
      authData.user.id
    );

    return NextResponse.json(ticket, { status: 200, headers: SECURITY_HEADERS });
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json(
        { error: err.issues.map((i) => i.message).join('; ') },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }
    if (err instanceof MediaValidationError) {
      const status = err.code === 'FILE_TOO_LARGE' ? 413 : 400;
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status, headers: SECURITY_HEADERS }
      );
    }
    const message = err instanceof Error ? err.message : 'Failed to initialize media upload';
    const status = message.toLowerCase().includes('not found') ? 404 : 500;
    return NextResponse.json({ error: message }, { status, headers: SECURITY_HEADERS });
  }
}

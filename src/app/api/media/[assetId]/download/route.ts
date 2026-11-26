import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { resolveAuthorizedWorkspace } from '@/lib/auth/workspace';
import { createSignedOriginalDownloadUrl } from '@/lib/services/media-service';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Authorized original-file download endpoint.
 * Always serves the untouched original binary via a short-lived Supabase signed URL.
 * Pass `?format=json` to receive the signed URL and SHA-256 metadata for client-side ZIP bundling.
 */
export async function GET(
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

    const url = new URL(request.url);
    const candidateWorkspaceId = url.searchParams.get('workspaceId') || undefined;
    const format = url.searchParams.get('format');

    const { workspaceId, error: wsError } = await resolveAuthorizedWorkspace(
      supabase,
      authData.user.id,
      candidateWorkspaceId
    );

    if (wsError || !workspaceId) {
      return NextResponse.json(
        { error: wsError || 'Workspace access denied' },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    const downloadInfo = await createSignedOriginalDownloadUrl(supabase, workspaceId, assetId);

    if (format === 'json') {
      return NextResponse.json(downloadInfo, { status: 200, headers: SECURITY_HEADERS });
    }

    return NextResponse.redirect(downloadInfo.download_url, {
      status: 302,
      headers: SECURITY_HEADERS,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to generate download URL';
    const status = message.toLowerCase().includes('not found') ? 404 : 500;
    return NextResponse.json({ error: message }, { status, headers: SECURITY_HEADERS });
  }
}

-- ==============================================================================
-- Original-Quality Media Attachments & Private Storage Infrastructure
-- Migration: 20261127000001_media_attachments_storage.sql
-- Description:
--   1. Provisions private `content-media` Supabase Storage bucket with 50 MiB
--      ceiling and explicit image MIME allowlist (excluding SVG).
--   2. Creates `public.media_assets` for immutable, SHA-256 deduplicated
--      original image records and optional separate preview derivatives.
--   3. Creates `public.content_media_attachments` for many-to-many ordered
--      attachments with safe reference-counted deletion (`ON DELETE RESTRICT`).
--   4. Enforces strict workspace isolation via RLS policies and triggers.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. PRIVATE STORAGE BUCKET
-- ------------------------------------------------------------------------------

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'content-media',
    'content-media',
    false,
    52428800,
    ARRAY[
        'image/png',
        'image/jpeg',
        'image/webp',
        'image/gif',
        'image/avif',
        'image/tiff'
    ]
)
ON CONFLICT (id) DO UPDATE SET
    public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Helper: safely parse leading workspace UUID prefix from storage object key
-- Layout: {workspace_id}/originals/{sha256}, {workspace_id}/previews/{sha256}.webp, {workspace_id}/staging/{asset_id}
CREATE OR REPLACE FUNCTION public.extract_storage_workspace_id(object_name TEXT)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    first_segment TEXT;
BEGIN
    IF object_name IS NULL THEN
        RETURN NULL;
    END IF;

    first_segment := split_part(object_name, '/', 1);
    IF first_segment ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RETURN first_segment::uuid;
    END IF;

    RETURN NULL;
END;
$$;

-- Storage RLS Policies for `content-media` bucket
DROP POLICY IF EXISTS "content_media_storage_select" ON storage.objects;
CREATE POLICY "content_media_storage_select" ON storage.objects
    FOR SELECT TO authenticated
    USING (
        bucket_id = 'content-media'
        AND public.is_workspace_member(public.extract_storage_workspace_id(name), 'viewer')
    );

DROP POLICY IF EXISTS "content_media_storage_insert" ON storage.objects;
CREATE POLICY "content_media_storage_insert" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (
        bucket_id = 'content-media'
        AND public.is_workspace_member(public.extract_storage_workspace_id(name), 'member')
    );

DROP POLICY IF EXISTS "content_media_storage_update" ON storage.objects;
CREATE POLICY "content_media_storage_update" ON storage.objects
    FOR UPDATE TO authenticated
    USING (
        bucket_id = 'content-media'
        AND public.is_workspace_member(public.extract_storage_workspace_id(name), 'member')
    )
    WITH CHECK (
        bucket_id = 'content-media'
        AND public.is_workspace_member(public.extract_storage_workspace_id(name), 'member')
    );

DROP POLICY IF EXISTS "content_media_storage_delete" ON storage.objects;
CREATE POLICY "content_media_storage_delete" ON storage.objects
    FOR DELETE TO authenticated
    USING (
        bucket_id = 'content-media'
        AND public.is_workspace_member(public.extract_storage_workspace_id(name), 'member')
    );

-- ------------------------------------------------------------------------------
-- 2. MEDIA ASSETS TABLE (Immutable Originals + Workspace Deduplication)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.media_assets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
    storage_bucket TEXT NOT NULL DEFAULT 'content-media',
    storage_path TEXT NOT NULL,
    preview_storage_path TEXT,
    sha256 TEXT CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
    original_filename TEXT NOT NULL CHECK (char_length(original_filename) BETWEEN 1 AND 512),
    mime_type TEXT NOT NULL CHECK (mime_type IN (
        'image/png',
        'image/jpeg',
        'image/webp',
        'image/gif',
        'image/avif',
        'image/tiff'
    )),
    file_format TEXT NOT NULL CHECK (file_format IN ('png', 'jpeg', 'webp', 'gif', 'avif', 'tiff')),
    size_bytes BIGINT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 52428800),
    width INTEGER CHECK (width IS NULL OR width > 0),
    height INTEGER CHECK (height IS NULL OR height > 0),
    has_alpha BOOLEAN,
    color_profile TEXT,
    exif_orientation SMALLINT CHECK (exif_orientation IS NULL OR exif_orientation BETWEEN 1 AND 8),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_type TEXT NOT NULL DEFAULT 'web_upload' CHECK (source_type IN (
        'web_upload',
        'mcp_file_param',
        'mcp_signed_upload',
        'mcp_url_import',
        'mcp_base64'
    )),
    source_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    upload_expires_at TIMESTAMPTZ,
    created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_media_ready_requires_sha256 CHECK (status <> 'ready' OR sha256 IS NOT NULL)
);

-- Workspace-scoped deduplication for ready assets
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_assets_workspace_sha256_ready
    ON public.media_assets (workspace_id, sha256)
    WHERE status = 'ready';

CREATE INDEX IF NOT EXISTS idx_media_assets_workspace_created
    ON public.media_assets (workspace_id, created_at DESC)
    WHERE status = 'ready';

CREATE INDEX IF NOT EXISTS idx_media_assets_pending_expiry
    ON public.media_assets (upload_expires_at)
    WHERE status = 'pending';

-- ------------------------------------------------------------------------------
-- 3. CONTENT MEDIA ATTACHMENTS JOIN TABLE (Many-to-Many Reuse & Ordering)
-- ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.content_media_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    content_item_id UUID NOT NULL REFERENCES public.content_items(id) ON DELETE CASCADE,
    media_asset_id UUID NOT NULL REFERENCES public.media_assets(id) ON DELETE RESTRICT,
    sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
    alt_text TEXT CHECK (alt_text IS NULL OR char_length(alt_text) <= 1000),
    created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_content_media_attachment UNIQUE (content_item_id, media_asset_id)
);

CREATE INDEX IF NOT EXISTS idx_content_media_attachments_content_order
    ON public.content_media_attachments (content_item_id, sort_order ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_content_media_attachments_asset
    ON public.content_media_attachments (media_asset_id);

CREATE INDEX IF NOT EXISTS idx_content_media_attachments_workspace
    ON public.content_media_attachments (workspace_id, content_item_id);

-- ------------------------------------------------------------------------------
-- 4. TRIGGERS: UPDATED_AT, WORKSPACE IMMUTABILITY & CROSS-WORKSPACE ISOLATION
-- ------------------------------------------------------------------------------

DROP TRIGGER IF EXISTS trg_media_assets_updated_at ON public.media_assets;
CREATE TRIGGER trg_media_assets_updated_at
    BEFORE UPDATE ON public.media_assets
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

DROP TRIGGER IF EXISTS trg_media_assets_immutable_ws ON public.media_assets;
CREATE TRIGGER trg_media_assets_immutable_ws
    BEFORE UPDATE ON public.media_assets
    FOR EACH ROW EXECUTE FUNCTION public.prevent_workspace_change();

DROP TRIGGER IF EXISTS trg_content_media_attachments_immutable_ws ON public.content_media_attachments;
CREATE TRIGGER trg_content_media_attachments_immutable_ws
    BEFORE UPDATE ON public.content_media_attachments
    FOR EACH ROW EXECUTE FUNCTION public.prevent_workspace_change();

CREATE OR REPLACE FUNCTION public.validate_content_media_attachment_relations()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    target_content_ws UUID;
    target_asset_ws UUID;
    target_asset_status TEXT;
BEGIN
    SELECT workspace_id INTO target_content_ws
    FROM public.content_items
    WHERE id = NEW.content_item_id;

    IF target_content_ws IS NULL OR target_content_ws <> NEW.workspace_id THEN
        RAISE EXCEPTION 'Cross-workspace content reference rejected for media attachment.';
    END IF;

    SELECT workspace_id, status INTO target_asset_ws, target_asset_status
    FROM public.media_assets
    WHERE id = NEW.media_asset_id;

    IF target_asset_ws IS NULL OR target_asset_ws <> NEW.workspace_id THEN
        RAISE EXCEPTION 'Cross-workspace media asset reference rejected for media attachment.';
    END IF;

    IF target_asset_status <> 'ready' THEN
        RAISE EXCEPTION 'Only ready media assets can be attached to content items.';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_content_media_attachment ON public.content_media_attachments;
CREATE TRIGGER trg_validate_content_media_attachment
    BEFORE INSERT OR UPDATE ON public.content_media_attachments
    FOR EACH ROW EXECUTE FUNCTION public.validate_content_media_attachment_relations();

-- ------------------------------------------------------------------------------
-- 5. ROW LEVEL SECURITY (RLS) POLICIES
-- ------------------------------------------------------------------------------

ALTER TABLE public.media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_media_attachments ENABLE ROW LEVEL SECURITY;

-- media_assets policies
DROP POLICY IF EXISTS "media_assets_select" ON public.media_assets;
CREATE POLICY "media_assets_select" ON public.media_assets
    FOR SELECT TO authenticated
    USING (public.is_workspace_member(workspace_id, 'viewer'));

DROP POLICY IF EXISTS "media_assets_insert" ON public.media_assets;
CREATE POLICY "media_assets_insert" ON public.media_assets
    FOR INSERT TO authenticated
    WITH CHECK (public.is_workspace_member(workspace_id, 'member'));

DROP POLICY IF EXISTS "media_assets_update" ON public.media_assets;
CREATE POLICY "media_assets_update" ON public.media_assets
    FOR UPDATE TO authenticated
    USING (public.is_workspace_member(workspace_id, 'member'))
    WITH CHECK (public.is_workspace_member(workspace_id, 'member'));

DROP POLICY IF EXISTS "media_assets_delete" ON public.media_assets;
CREATE POLICY "media_assets_delete" ON public.media_assets
    FOR DELETE TO authenticated
    USING (public.is_workspace_member(workspace_id, 'member'));

-- content_media_attachments policies
DROP POLICY IF EXISTS "content_media_attachments_select" ON public.content_media_attachments;
CREATE POLICY "content_media_attachments_select" ON public.content_media_attachments
    FOR SELECT TO authenticated
    USING (public.is_workspace_member(workspace_id, 'viewer'));

DROP POLICY IF EXISTS "content_media_attachments_insert" ON public.content_media_attachments;
CREATE POLICY "content_media_attachments_insert" ON public.content_media_attachments
    FOR INSERT TO authenticated
    WITH CHECK (public.is_workspace_member(workspace_id, 'member'));

DROP POLICY IF EXISTS "content_media_attachments_update" ON public.content_media_attachments;
CREATE POLICY "content_media_attachments_update" ON public.content_media_attachments
    FOR UPDATE TO authenticated
    USING (public.is_workspace_member(workspace_id, 'member'))
    WITH CHECK (public.is_workspace_member(workspace_id, 'member'));

DROP POLICY IF EXISTS "content_media_attachments_delete" ON public.content_media_attachments;
CREATE POLICY "content_media_attachments_delete" ON public.content_media_attachments
    FOR DELETE TO authenticated
    USING (public.is_workspace_member(workspace_id, 'member'));

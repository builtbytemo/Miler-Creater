'use client';

import { useRef, useState } from 'react';
import {
  Image as ImageIcon,
  Upload,
  Download,
  Archive,
  Trash2,
  ArrowLeft,
  ArrowRight,
  RefreshCw,
  FolderOpen,
  Loader2,
  Maximize2,
  AlertCircle,
  Check,
  Layers,
} from 'lucide-react';
import type {
  ContentMediaAttachmentWithAsset,
  MediaAssetWithUrls,
} from '@/lib/services/media-service';
import {
  attachMediaToContentAction,
  listWorkspaceMediaAction,
  removeContentMediaAction,
  reorderContentMediaAction,
  replaceContentMediaAction,
} from '@/lib/actions/media-actions';
import {
  downloadAllAttachmentsAsZip,
  formatFileSize,
  getOriginalDownloadHref,
  uploadImageFileToZahi,
} from '@/lib/media/client';
import { MediaLightbox } from './MediaLightbox';

const ACCEPTED_IMAGE_ATTR = 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/tiff,.png,.jpg,.jpeg,.webp,.gif,.avif,.tif,.tiff';

interface ContentMediaSectionProps {
  workspaceId: string;
  contentItemId: string;
  contentTitle?: string | null;
  attachments: ContentMediaAttachmentWithAsset[];
  editable: boolean;
  onAttachmentsChange: (attachments: ContentMediaAttachmentWithAsset[]) => void;
}

export function ContentMediaSection({
  workspaceId,
  contentItemId,
  contentTitle,
  attachments,
  editable,
  onAttachmentsChange,
}: ContentMediaSectionProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);

  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgressText, setUploadProgressText] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isZipping, setIsZipping] = useState(false);
  const [busyAttachmentId, setBusyAttachmentId] = useState<string | null>(null);
  const [replacingAttachmentId, setReplacingAttachmentId] = useState<string | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Workspace media library picker state
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);
  const [isLoadingLibrary, setIsLoadingLibrary] = useState(false);
  const [libraryAssets, setLibraryAssets] = useState<MediaAssetWithUrls[]>([]);

  const attachedAssetIds = new Set(attachments.map((a) => a.media_asset_id));

  const handleFilesUpload = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setError(null);
    setIsUploading(true);
    let latestAttachments = attachments;

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUploadProgressText(
          files.length > 1
            ? `Uploading ${i + 1} of ${files.length}: ${file.name}`
            : `Uploading ${file.name}…`
        );
        const result = await uploadImageFileToZahi(file, {
          workspaceId,
          contentItemId,
        });
        if (result.attachment) {
          const exists = latestAttachments.some((a) => a.id === result.attachment!.id);
          latestAttachments = exists
            ? latestAttachments.map((a) =>
                a.id === result.attachment!.id ? result.attachment! : a
              )
            : [...latestAttachments, result.attachment];
          onAttachmentsChange(latestAttachments);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload image');
    } finally {
      setIsUploading(false);
      setUploadProgressText(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleReplaceFile = async (file: File) => {
    if (!replacingAttachmentId) return;
    setError(null);
    setBusyAttachmentId(replacingAttachmentId);
    try {
      const uploaded = await uploadImageFileToZahi(file, { workspaceId });
      const res = await replaceContentMediaAction(
        workspaceId,
        contentItemId,
        replacingAttachmentId,
        uploaded.asset.id
      );
      if (res.error) {
        setError(res.error);
        return;
      }
      if (res.data) {
        onAttachmentsChange(res.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to replace attachment');
    } finally {
      setBusyAttachmentId(null);
      setReplacingAttachmentId(null);
      if (replaceInputRef.current) replaceInputRef.current.value = '';
    }
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= attachments.length) return;
    const reordered = [...attachments];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);

    setError(null);
    setBusyAttachmentId(moved.id);
    try {
      const res = await reorderContentMediaAction(
        workspaceId,
        contentItemId,
        reordered.map((a) => a.id)
      );
      if (res.error) {
        setError(res.error);
        return;
      }
      if (res.data) {
        onAttachmentsChange(res.data);
      }
    } finally {
      setBusyAttachmentId(null);
    }
  };

  const handleRemove = async (attachment: ContentMediaAttachmentWithAsset) => {
    setError(null);
    setBusyAttachmentId(attachment.id);
    try {
      const res = await removeContentMediaAction(workspaceId, contentItemId, attachment.id, false);
      if (res.error) {
        setError(res.error);
        return;
      }
      onAttachmentsChange(attachments.filter((a) => a.id !== attachment.id));
    } finally {
      setBusyAttachmentId(null);
    }
  };

  const handleToggleLibrary = async () => {
    const nextOpen = !isLibraryOpen;
    setIsLibraryOpen(nextOpen);
    if (nextOpen) {
      setIsLoadingLibrary(true);
      setError(null);
      try {
        const res = await listWorkspaceMediaAction(workspaceId, { limit: 40 });
        if (res.error) {
          setError(res.error);
        } else if (res.data) {
          setLibraryAssets(res.data);
        }
      } finally {
        setIsLoadingLibrary(false);
      }
    }
  };

  const handleAttachFromLibrary = async (assetId: string) => {
    setError(null);
    setBusyAttachmentId(assetId);
    try {
      const res = await attachMediaToContentAction(workspaceId, contentItemId, [assetId]);
      if (res.error) {
        setError(res.error);
        return;
      }
      if (res.data) {
        onAttachmentsChange(res.data);
      }
    } finally {
      setBusyAttachmentId(null);
    }
  };

  const handleDownloadAll = async () => {
    if (attachments.length === 0) return;
    setError(null);
    setIsZipping(true);
    try {
      await downloadAllAttachmentsAsZip(
        workspaceId,
        attachments,
        contentTitle || `content-${contentItemId.slice(0, 8)}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to bundle original images');
    } finally {
      setIsZipping(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Section Header */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)] font-medium">
          <ImageIcon className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Media Attachments</span>
          {attachments.length > 0 && (
            <span className="text-[10.5px] px-1.5 py-0.2 rounded-[var(--radius-xs)] badge-neutral border font-mono tabular-nums">
              {attachments.length}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {attachments.length >= 2 && (
            <button
              type="button"
              disabled={isZipping}
              onClick={handleDownloadAll}
              className="btn-secondary px-2.5 py-1 text-[11px] font-medium disabled:opacity-50"
            >
              {isZipping ? (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              ) : (
                <Archive className="w-3 h-3 text-[var(--text-muted)]" aria-hidden="true" />
              )}
              <span>{isZipping ? 'Bundling originals…' : 'Download all (ZIP)'}</span>
            </button>
          )}

          {editable && (
            <>
              <button
                type="button"
                onClick={handleToggleLibrary}
                className="btn-secondary px-2.5 py-1 text-[11px] font-medium"
              >
                <FolderOpen className="w-3 h-3 text-[var(--text-muted)]" aria-hidden="true" />
                <span>{isLibraryOpen ? 'Hide Library' : 'Reuse from Library'}</span>
              </button>
              <button
                type="button"
                disabled={isUploading}
                onClick={() => fileInputRef.current?.click()}
                className="btn-accent px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50"
              >
                {isUploading ? (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Upload className="w-3 h-3" aria-hidden="true" />
                )}
                <span>Upload images</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_IMAGE_ATTR}
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handleFilesUpload(e.target.files);
        }}
      />
      <input
        ref={replaceInputRef}
        type="file"
        accept={ACCEPTED_IMAGE_ATTR}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleReplaceFile(file);
        }}
      />

      {error && (
        <div
          role="alert"
          className="p-2.5 rounded-[var(--radius-sm)] badge-danger border text-xs flex items-center gap-2"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* Drag & Drop Upload Zone (Edit Mode) */}
      {editable && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) {
              void handleFilesUpload(e.dataTransfer.files);
            }
          }}
          className={`rounded-[var(--radius-md)] border border-dashed p-3.5 text-center transition-colors ${
            isDragging
              ? 'border-[var(--accent)] bg-[var(--accent)]/5'
              : 'border-[var(--border-strong)] bg-[var(--bg-surface-muted)]/50'
          }`}
        >
          {isUploading ? (
            <div className="flex items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" />
              <span>{uploadProgressText || 'Uploading original image…'}</span>
            </div>
          ) : (
            <p className="text-[11px] text-[var(--text-muted)]">
              Drag &amp; drop PNG, JPEG, WebP, GIF, AVIF, or TIFF files here. Originals are stored
              byte-for-byte with SHA-256 verification.
            </p>
          )}
        </div>
      )}

      {/* Workspace Reusable Library Drawer */}
      {editable && isLibraryOpen && (
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] p-3 space-y-2.5">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
            <span>Workspace Media Library (reuse without duplicating storage)</span>
            <span className="font-mono text-[var(--text-muted)]">{libraryAssets.length} assets</span>
          </div>
          {isLoadingLibrary ? (
            <div className="flex items-center justify-center py-4 text-xs text-[var(--text-muted)] gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Loading workspace media…</span>
            </div>
          ) : libraryAssets.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)] py-2">
              No reusable images in this workspace yet.
            </p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 max-h-52 overflow-y-auto pr-1">
              {libraryAssets.map((asset) => {
                const alreadyAttached = attachedAssetIds.has(asset.id);
                const isBusy = busyAttachmentId === asset.id;
                return (
                  <button
                    key={asset.id}
                    type="button"
                    disabled={alreadyAttached || isBusy}
                    onClick={() => void handleAttachFromLibrary(asset.id)}
                    className={`group relative rounded-[var(--radius-sm)] border p-1.5 text-left transition-colors ${
                      alreadyAttached
                        ? 'border-[var(--accent)] bg-[var(--accent)]/10 opacity-75 cursor-default'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <div className="aspect-video w-full rounded-[var(--radius-xs)] overflow-hidden bg-[var(--bg-surface-muted)] flex items-center justify-center mb-1">
                      {asset.preview_url || asset.original_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={asset.preview_url || asset.original_url || ''}
                          alt={asset.original_filename}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <ImageIcon className="w-4 h-4 text-[var(--text-muted)]" />
                      )}
                    </div>
                    <p className="text-[10.5px] font-medium text-[var(--text-primary)] truncate">
                      {asset.original_filename}
                    </p>
                    <p className="text-[10px] text-[var(--text-muted)] font-mono">
                      {asset.file_format.toUpperCase()} · {formatFileSize(asset.size_bytes)}
                    </p>
                    {alreadyAttached && (
                      <span className="absolute top-2 right-2 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[var(--accent)] text-white text-[9.5px] font-semibold">
                        <Check className="w-2.5 h-2.5" />
                        Attached
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Attachments Grid */}
      {attachments.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {attachments.map((att, idx) => {
            const { asset } = att;
            const thumbSrc = asset.preview_url || asset.original_url;
            const downloadHref = getOriginalDownloadHref(workspaceId, asset.id);
            const isBusy = busyAttachmentId === att.id;
            const isShared = (asset.reference_count ?? 1) > 1;

            return (
              <div
                key={att.id}
                className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden flex flex-col"
              >
                {/* Thumbnail Preview */}
                <button
                  type="button"
                  onClick={() => setLightboxIndex(idx)}
                  className="relative aspect-[16/10] w-full bg-[var(--bg-surface-muted)] overflow-hidden group text-left focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                  title="Open at original resolution"
                >
                  {thumbSrc ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={thumbSrc}
                      alt={att.alt_text || asset.original_filename}
                      className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-[var(--text-muted)]">
                      <ImageIcon className="w-6 h-6" />
                    </div>
                  )}

                  <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/65 text-white text-[10px] font-mono tabular-nums">
                    #{idx + 1}
                  </span>

                  <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/65 text-white text-[10px] opacity-0 group-hover:opacity-100 transition-opacity">
                    <Maximize2 className="w-3 h-3" aria-hidden="true" />
                    Full resolution
                  </span>
                </button>

                {/* Metadata & Actions */}
                <div className="p-2.5 space-y-2 text-xs flex-1 flex flex-col justify-between">
                  <div className="space-y-0.5 min-w-0">
                    <p
                      className="text-[11.5px] font-medium text-[var(--text-primary)] truncate"
                      title={asset.original_filename}
                    >
                      {asset.original_filename}
                    </p>
                    <div className="flex items-center gap-1.5 flex-wrap text-[10.5px] font-mono text-[var(--text-muted)]">
                      <span>{asset.file_format.toUpperCase()}</span>
                      {asset.width && asset.height && (
                        <>
                          <span>·</span>
                          <span>
                            {asset.width}×{asset.height}
                          </span>
                        </>
                      )}
                      <span>·</span>
                      <span>{formatFileSize(asset.size_bytes)}</span>
                      {isShared && (
                        <span
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded badge-info border text-[9.5px] font-sans"
                          title={`Reused across ${asset.reference_count} content items`}
                        >
                          <Layers className="w-2.5 h-2.5" aria-hidden="true" />
                          Shared ({asset.reference_count})
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-1.5 pt-1.5 border-t border-[var(--border-subtle)] flex-wrap">
                    <a
                      href={downloadHref}
                      download={asset.original_filename}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
                    >
                      <Download className="w-3 h-3" aria-hidden="true" />
                      <span>Download original</span>
                    </a>

                    {editable && (
                      <div className="flex items-center gap-1">
                        {attachments.length > 1 && (
                          <>
                            <button
                              type="button"
                              disabled={idx === 0 || isBusy}
                              onClick={() => void handleMove(idx, -1)}
                              title="Move left"
                              aria-label="Move attachment left"
                              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-muted)] disabled:opacity-35"
                            >
                              <ArrowLeft className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === attachments.length - 1 || isBusy}
                              onClick={() => void handleMove(idx, 1)}
                              title="Move right"
                              aria-label="Move attachment right"
                              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-muted)] disabled:opacity-35"
                            >
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setReplacingAttachmentId(att.id);
                            replaceInputRef.current?.click();
                          }}
                          title="Replace image"
                          aria-label="Replace image"
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-muted)] disabled:opacity-35"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleRemove(att)}
                          title={
                            isShared
                              ? 'Detach from this item (other items keep this image)'
                              : 'Remove attachment'
                          }
                          aria-label="Remove attachment"
                          className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--status-danger-text)] hover:bg-[var(--bg-surface-muted)] disabled:opacity-35"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Trash2 className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : !editable ? (
        <p className="text-xs text-[var(--text-muted)] italic">No media attachments.</p>
      ) : null}

      {/* Original-Resolution Lightbox */}
      {lightboxIndex !== null && (
        <MediaLightbox
          workspaceId={workspaceId}
          attachments={attachments}
          activeIndex={lightboxIndex}
          onChangeIndex={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  );
}

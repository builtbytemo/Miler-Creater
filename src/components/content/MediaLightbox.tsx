'use client';

import { useEffect, useState } from 'react';
import {
  X,
  Download,
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
  ShieldCheck,
  AlertTriangle,
  ExternalLink,
} from 'lucide-react';
import type { ContentMediaAttachmentWithAsset } from '@/lib/services/media-service';
import {
  formatFileSize,
  formatSourceLabel,
  getOriginalDownloadHref,
} from '@/lib/media/client';

interface MediaLightboxProps {
  workspaceId: string;
  attachments: ContentMediaAttachmentWithAsset[];
  activeIndex: number;
  onChangeIndex: (index: number) => void;
  onClose: () => void;
}

export function MediaLightbox({
  workspaceId,
  attachments,
  activeIndex,
  onChangeIndex,
  onClose,
}: MediaLightboxProps) {
  const [copiedHash, setCopiedHash] = useState(false);

  const current = attachments[activeIndex];

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowLeft' && attachments.length > 1) {
        onChangeIndex((activeIndex - 1 + attachments.length) % attachments.length);
      } else if (e.key === 'ArrowRight' && attachments.length > 1) {
        onChangeIndex((activeIndex + 1) % attachments.length);
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [activeIndex, attachments.length, onChangeIndex, onClose]);

  if (!current) return null;

  const { asset } = current;
  const downloadHref = getOriginalDownloadHref(workspaceId, asset.id);
  // TIFF is not natively rendered by most browsers; show preview in-page while Download Original always delivers the untouched TIFF.
  const displayUrl =
    asset.file_format === 'tiff'
      ? asset.preview_url || asset.original_url
      : asset.original_url || asset.preview_url;

  const sourceMeta =
    asset.source_metadata && typeof asset.source_metadata === 'object' && !Array.isArray(asset.source_metadata)
      ? (asset.source_metadata as Record<string, unknown>)
      : {};
  const upstreamNotices = Array.isArray(sourceMeta.upstream_notices)
    ? (sourceMeta.upstream_notices as string[])
    : [];

  const handleCopySha = async () => {
    if (!asset.sha256) return;
    try {
      await navigator.clipboard.writeText(asset.sha256);
      setCopiedHash(true);
      setTimeout(() => setCopiedHash(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/85 backdrop-blur-sm flex flex-col"
      role="dialog"
      aria-modal="true"
      aria-label={`Original image viewer: ${asset.original_filename}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Top Bar */}
      <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3 border-b border-white/10 bg-black/40 text-white shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {attachments.length > 1 && (
            <span className="text-xs font-mono tabular-nums px-2 py-0.5 rounded bg-white/10 text-white/80 shrink-0">
              {activeIndex + 1} / {attachments.length}
            </span>
          )}
          <span className="text-xs sm:text-sm font-medium truncate">{asset.original_filename}</span>
          <span className="hidden sm:inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-200 border border-emerald-400/30 shrink-0">
            <ShieldCheck className="w-3 h-3" aria-hidden="true" />
            Original
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {asset.original_url && asset.file_format !== 'tiff' && (
            <a
              href={asset.original_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-white/10 hover:bg-white/20 text-white text-xs font-medium transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Open raw tab</span>
            </a>
          )}
          <a
            href={downloadHref}
            download={asset.original_filename}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent)] hover:opacity-90 text-white text-xs font-semibold transition-opacity"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Download original</span>
          </a>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close image viewer"
            className="inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-white/75 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main Image Stage */}
      <div className="relative flex-1 min-h-0 flex items-center justify-center p-4 sm:p-8 select-none">
        {attachments.length > 1 && (
          <button
            type="button"
            onClick={() =>
              onChangeIndex((activeIndex - 1 + attachments.length) % attachments.length)
            }
            aria-label="Previous image"
            className="absolute left-3 sm:left-5 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 transition-colors"
          >
            <ChevronLeft className="w-5 h-5" aria-hidden="true" />
          </button>
        )}

        {displayUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={displayUrl}
            alt={current.alt_text || asset.original_filename}
            className="max-h-full max-w-full object-contain rounded shadow-2xl"
          />
        ) : (
          <div className="text-sm text-white/70">Preview unavailable. Use Download original.</div>
        )}

        {attachments.length > 1 && (
          <button
            type="button"
            onClick={() => onChangeIndex((activeIndex + 1) % attachments.length)}
            aria-label="Next image"
            className="absolute right-3 sm:right-5 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 transition-colors"
          >
            <ChevronRight className="w-5 h-5" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Original Metadata Inspector Footer */}
      <div className="px-4 sm:px-6 py-3 border-t border-white/10 bg-black/60 text-white/90 text-xs shrink-0 space-y-2">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono text-[11px]">
          <span>
            <span className="text-white/50">Format: </span>
            {asset.file_format.toUpperCase()} ({asset.mime_type})
          </span>
          {asset.width && asset.height && (
            <span>
              <span className="text-white/50">Dimensions: </span>
              {asset.width} × {asset.height} px
            </span>
          )}
          <span>
            <span className="text-white/50">Size: </span>
            {formatFileSize(asset.size_bytes)} ({asset.size_bytes.toLocaleString()} B)
          </span>
          {asset.color_profile && (
            <span>
              <span className="text-white/50">Color: </span>
              {asset.color_profile}
            </span>
          )}
          {asset.has_alpha && (
            <span className="px-1.5 py-0.5 rounded bg-white/10 text-white/80">Alpha</span>
          )}
          <span>
            <span className="text-white/50">Source: </span>
            {formatSourceLabel(asset.source_type)}
          </span>
          {asset.sha256 && (
            <button
              type="button"
              onClick={handleCopySha}
              title={`Copy full SHA-256: ${asset.sha256}`}
              className="inline-flex items-center gap-1 text-white/75 hover:text-white transition-colors"
            >
              <span className="text-white/50">SHA-256:</span>
              <span>{asset.sha256.slice(0, 12)}…</span>
              {copiedHash ? (
                <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
              ) : (
                <Copy className="w-3 h-3" aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {upstreamNotices.length > 0 && (
          <div className="flex items-start gap-1.5 text-[11px] text-amber-200 bg-amber-500/15 border border-amber-400/30 rounded px-2.5 py-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{upstreamNotices.join(' ')}</span>
          </div>
        )}
      </div>
    </div>
  );
}

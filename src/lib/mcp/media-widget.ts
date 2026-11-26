import { getCanonicalOrigin } from './oauth';

export const ZAHI_MEDIA_VIEWER_WIDGET_URI = 'ui://widget/zahi-media-viewer.html';
export const ZAHI_MEDIA_VIEWER_MIME_TYPE = 'text/html+skybridge';

/**
 * Resolves the exact allowlisted origins required by ChatGPT's sandboxed Skybridge
 * widget CSP (`openai/widgetCSP`) to render short-lived private Supabase Storage
 * signed image URLs and allow opening original downloads.
 *
 * Security invariant: Never uses wildcards (`*`) and never exposes secrets or keys.
 */
export function getMediaWidgetCspConfig(): {
  connect_domains: string[];
  resource_domains: string[];
  redirect_domains: string[];
} {
  const resourceDomains = new Set<string>();
  const redirectDomains = new Set<string>();

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (supabaseUrl && !supabaseUrl.includes('your-project-ref')) {
    try {
      const parsed = new URL(supabaseUrl);
      if (parsed.protocol === 'https:' || process.env.NODE_ENV !== 'production') {
        resourceDomains.add(parsed.origin);
        redirectDomains.add(parsed.origin);
      }
    } catch {
      // Ignore malformed URL
    }
  }

  const canonicalOrigin = getCanonicalOrigin();
  if (canonicalOrigin) {
    redirectDomains.add(canonicalOrigin);
  }

  return {
    connect_domains: [],
    resource_domains: Array.from(resourceDomains),
    redirect_domains: Array.from(redirectDomains),
  };
}

/**
 * Returns the OpenAI Apps SDK widget resource `_meta` object.
 */
export function buildMediaViewerWidgetMeta(): Record<string, unknown> {
  return {
    'openai/widgetDescription':
      'Displays retrieved Zahi workspace images inline with preserved aspect ratio, original metadata, SHA-256 verification, and untouched original download access.',
    'openai/widgetPrefersBorder': true,
    'openai/widgetCSP': getMediaWidgetCspConfig(),
  };
}

/**
 * Renders the self-contained Skybridge HTML widget (`text/html+skybridge`) for
 * inline image presentation inside ChatGPT.
 *
 * Security & UX guarantees:
 *   - Zero external script/font dependencies; works strictly under sandbox CSP.
 *   - Uses DOM `textContent` exclusively (never `innerHTML` on untrusted data).
 *   - Preserves original aspect ratio (`object-fit: contain`), supports multi-image
 *     galleries, loading state, load-failure / expired-URL recovery state, and
 *     direct access to the untouched original download URL.
 */
export function renderZahiMediaViewerWidgetHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Zahi Media Viewer</title>
<style>
  :root {
    --bg: #f8f7f4;
    --surface: #ffffff;
    --surface-muted: #f2f0eb;
    --border: rgba(25, 25, 25, 0.12);
    --text: #191919;
    --text-muted: #5c5a55;
    --accent: #922f39;
    --accent-fg: #ffffff;
    --ok-bg: rgba(16, 124, 65, 0.1);
    --ok-fg: #0f6a37;
    --warn-bg: rgba(180, 105, 14, 0.12);
    --warn-fg: #8c4f08;
    --err-bg: rgba(180, 35, 24, 0.1);
    --err-fg: #912018;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #141413;
      --surface: #1d1d1b;
      --surface-muted: #262623;
      --border: rgba(248, 247, 244, 0.14);
      --text: #f8f7f4;
      --text-muted: #a8a59e;
      --accent: #c44a56;
      --accent-fg: #ffffff;
      --ok-bg: rgba(46, 204, 113, 0.14);
      --ok-fg: #6ee7a8;
      --warn-bg: rgba(245, 158, 11, 0.15);
      --warn-fg: #fcd34d;
      --err-bg: rgba(239, 68, 68, 0.15);
      --err-fg: #fca5a5;
    }
  }
  html[data-theme="dark"] {
    --bg: #141413;
    --surface: #1d1d1b;
    --surface-muted: #262623;
    --border: rgba(248, 247, 244, 0.14);
    --text: #f8f7f4;
    --text-muted: #a8a59e;
    --accent: #c44a56;
    --accent-fg: #ffffff;
    --ok-bg: rgba(46, 204, 113, 0.14);
    --ok-fg: #6ee7a8;
    --warn-bg: rgba(245, 158, 11, 0.15);
    --warn-fg: #fcd34d;
    --err-bg: rgba(239, 68, 68, 0.15);
    --err-fg: #fca5a5;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    padding: 12px;
    line-height: 1.4;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .brand {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .count-pill {
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--surface-muted);
    border: 1px solid var(--border);
    color: var(--text-muted);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 12px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  .stage {
    background: var(--surface-muted);
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 180px;
    max-height: 460px;
    position: relative;
    padding: 8px;
  }
  .stage img {
    max-width: 100%;
    max-height: 444px;
    width: auto;
    height: auto;
    object-fit: contain;
    border-radius: 6px;
    display: block;
  }
  .state-box {
    padding: 20px 14px;
    text-align: center;
    font-size: 12px;
    color: var(--text-muted);
  }
  .state-box.error {
    background: var(--err-bg);
    color: var(--err-fg);
    border-radius: 8px;
    margin: 8px;
  }
  .meta {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-top: 1px solid var(--border);
  }
  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .filename {
    font-size: 13px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge {
    font-size: 10.5px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 5px;
    flex-shrink: 0;
  }
  .badge.original { background: var(--ok-bg); color: var(--ok-fg); }
  .badge.preview { background: var(--warn-bg); color: var(--warn-fg); }
  .specs {
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--text-muted);
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .notice {
    font-size: 11px;
    color: var(--warn-fg);
    background: var(--warn-bg);
    padding: 5px 8px;
    border-radius: 6px;
  }
  .actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--border);
  }
  .sha {
    font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--text-muted);
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    font-weight: 600;
    padding: 5px 10px;
    border-radius: 6px;
    border: none;
    cursor: pointer;
    text-decoration: none;
    background: var(--accent);
    color: var(--accent-fg);
  }
  .btn:hover { opacity: 0.92; }
</style>
</head>
<body>
  <div id="root">
    <div class="state-box">Loading image from Zahi…</div>
  </div>
<script>
(function () {
  function fmtBytes(n) {
    if (typeof n !== 'number' || !isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function applyTheme() {
    var t = window.openai && window.openai.theme;
    if (t === 'dark' || t === 'light') {
      document.documentElement.setAttribute('data-theme', t);
    }
  }

  function extractImages(toolOutput) {
    if (!toolOutput || typeof toolOutput !== 'object') return null;
    if (Array.isArray(toolOutput.images)) return toolOutput.images;
    if (toolOutput.image && typeof toolOutput.image === 'object') return [toolOutput.image];
    if (toolOutput.result && typeof toolOutput.result === 'object') {
      return extractImages(toolOutput.result.structuredContent || toolOutput.result);
    }
    return null;
  }

  function openDownload(url) {
    if (!url || typeof url !== 'string') return;
    if (window.openai && typeof window.openai.openExternal === 'function') {
      window.openai.openExternal({ href: url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  function render() {
    applyTheme();
    var root = document.getElementById('root');
    if (!root) return;

    var rawOutput = window.openai ? window.openai.toolOutput : null;
    var images = extractImages(rawOutput);

    root.textContent = '';

    if (images === null) {
      var loading = document.createElement('div');
      loading.className = 'state-box';
      loading.textContent = 'Waiting for Zahi image data…';
      root.appendChild(loading);
      return;
    }

    if (images.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'state-box error';
      empty.textContent = 'No images were returned for this request.';
      root.appendChild(empty);
      return;
    }

    var header = document.createElement('div');
    header.className = 'header';
    var brand = document.createElement('span');
    brand.className = 'brand';
    brand.textContent = 'Zahi Private Media';
    var count = document.createElement('span');
    count.className = 'count-pill';
    count.textContent = images.length === 1 ? '1 image' : images.length + ' images';
    header.appendChild(brand);
    header.appendChild(count);
    root.appendChild(header);

    var grid = document.createElement('div');
    grid.className = 'grid';

    images.forEach(function (item) {
      var card = document.createElement('div');
      card.className = 'card';

      var stage = document.createElement('div');
      stage.className = 'stage';

      var srcUrl = item.display_url || item.original_download_url || '';
      if (srcUrl) {
        var img = document.createElement('img');
        img.src = srcUrl;
        img.alt = item.original_filename || 'Zahi workspace image';
        img.loading = 'eager';
        img.onerror = function () {
          stage.textContent = '';
          var err = document.createElement('div');
          err.className = 'state-box error';
          err.textContent = 'Unable to display this private image. The short-lived signed link may have expired — ask ChatGPT to retrieve it again.';
          stage.appendChild(err);
        };
        stage.appendChild(img);
      } else {
        var missing = document.createElement('div');
        missing.className = 'state-box error';
        missing.textContent = 'No displayable image URL was provided.';
        stage.appendChild(missing);
      }
      card.appendChild(stage);

      var meta = document.createElement('div');
      meta.className = 'meta';

      var titleRow = document.createElement('div');
      titleRow.className = 'title-row';
      var fname = document.createElement('span');
      fname.className = 'filename';
      fname.textContent = item.original_filename || 'image';
      fname.title = item.original_filename || '';
      var badge = document.createElement('span');
      var isPreview = item.representation === 'preview';
      badge.className = 'badge ' + (isPreview ? 'preview' : 'original');
      badge.textContent = isPreview ? 'Preview' : 'Original';
      titleRow.appendChild(fname);
      titleRow.appendChild(badge);
      meta.appendChild(titleRow);

      var specs = document.createElement('div');
      specs.className = 'specs';
      var parts = [];
      if (item.file_format) parts.push(String(item.file_format).toUpperCase());
      if (item.original_dimensions && item.original_dimensions.width && item.original_dimensions.height) {
        parts.push(item.original_dimensions.width + '×' + item.original_dimensions.height);
      }
      if (typeof item.original_size_bytes === 'number') {
        parts.push(fmtBytes(item.original_size_bytes));
      }
      specs.textContent = parts.join(' · ');
      meta.appendChild(specs);

      if (isPreview && item.preview_reason) {
        var notice = document.createElement('div');
        notice.className = 'notice';
        notice.textContent = 'Inline preview shown (' + item.preview_reason + '). Download delivers the untouched original.';
        meta.appendChild(notice);
      }

      var actions = document.createElement('div');
      actions.className = 'actions';
      var sha = document.createElement('span');
      sha.className = 'sha';
      sha.textContent = item.sha256 ? 'SHA-256: ' + String(item.sha256).slice(0, 12) + '…' : '';
      actions.appendChild(sha);

      if (item.original_download_url) {
        var dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn';
        dlBtn.textContent = 'Download original';
        dlBtn.onclick = function () { openDownload(item.original_download_url); };
        actions.appendChild(dlBtn);
      }

      meta.appendChild(actions);
      card.appendChild(meta);
      grid.appendChild(card);
    });

    root.appendChild(grid);
  }

  window.addEventListener('openai:set_globals', render);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', render);
  } else {
    render();
  }
})();
</script>
</body>
</html>`;
}

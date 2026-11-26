import { describe, it, expect, beforeEach } from 'vitest';
import sharp from 'sharp';
import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import type { AIExecutionContext } from '@/lib/mcp/types';
import { createMcpServer } from '@/lib/mcp/server';
import { dispatchTool } from '@/lib/mcp/dispatcher';
import { computeSha256 } from '@/lib/media/inspect';
import { MCP_ORIGINAL_INLINE_MAX_BYTES } from '@/lib/media/constants';
import {
  buildMediaViewerWidgetMeta,
  getMediaWidgetCspConfig,
  renderZahiMediaViewerWidgetHtml,
  ZAHI_MEDIA_VIEWER_MIME_TYPE,
  ZAHI_MEDIA_VIEWER_WIDGET_URI,
} from '@/lib/mcp/media-widget';
import {
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
} from '@modelcontextprotocol/server';

function createInMemoryMediaSupabase() {
  const tables: Record<string, Array<Record<string, any>>> = {
    content_items: [],
    media_assets: [],
    content_media_attachments: [],
    audit_events: [],
    projects: [],
    milestones: [],
    social_accounts: [],
    recurrence_rules: [],
  };
  const storageObjects = new Map<string, Buffer>();

  function createQueryBuilder(table: string) {
    const filters: Array<(r: any) => boolean> = [];
    let selectCols = '*';
    const orderCols: Array<{ col: string; ascending: boolean }> = [];
    let rangeSlice: [number, number] | null = null;
    let limitCount: number | null = null;
    let headOnly = false;
    let pendingOp: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let opPayload: any = null;

    const execute = async () => {
      const store = tables[table] ?? [];
      if (pendingOp === 'insert') {
        const items = Array.isArray(opPayload) ? opPayload : [opPayload];
        const inserted: Array<Record<string, any>> = [];
        for (const item of items) {
          const row = {
            id: item.id || crypto.randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            ...item,
          };
          store.push(row);
          inserted.push(row);
        }
        return { data: inserted, error: null };
      }
      if (pendingOp === 'update') {
        const matched = store.filter((r) => filters.every((f) => f(r)));
        for (const row of matched) Object.assign(row, opPayload);
        return { data: matched, error: null };
      }
      if (pendingOp === 'delete') {
        const matched = store.filter((r) => filters.every((f) => f(r)));
        tables[table] = store.filter((r) => !matched.includes(r));
        return { data: matched, error: null };
      }

      let result = store.filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }));
      if (table === 'content_media_attachments' && selectCols.includes('media_assets')) {
        result = result.map((r) => ({
          ...r,
          media_assets: tables.media_assets.find((a) => a.id === r.media_asset_id) ?? null,
        }));
      }
      for (const { col, ascending } of [...orderCols].reverse()) {
        result.sort((a, b) => (a[col] === b[col] ? 0 : (a[col] < b[col] ? -1 : 1) * (ascending ? 1 : -1)));
      }
      const count = result.length;
      if (rangeSlice) result = result.slice(rangeSlice[0], rangeSlice[1] + 1);
      else if (limitCount !== null) result = result.slice(0, limitCount);
      return { data: headOnly ? null : result, error: null, count };
    };

    const builder: any = {
      select(cols = '*', opts?: { count?: string; head?: boolean }) {
        selectCols = cols;
        if (opts?.head) headOnly = true;
        return builder;
      },
      insert(payload: any) {
        pendingOp = 'insert';
        opPayload = payload;
        return builder;
      },
      update(payload: any) {
        pendingOp = 'update';
        opPayload = payload;
        return builder;
      },
      delete() {
        pendingOp = 'delete';
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      in(col: string, vals: any[]) {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      ilike(col: string, pattern: string) {
        const needle = pattern.replace(/%/g, '').toLowerCase();
        filters.push((r) => String(r[col] ?? '').toLowerCase().includes(needle));
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCols.push({ col, ascending: opts?.ascending ?? true });
        return builder;
      },
      range(from: number, to: number) {
        rangeSlice = [from, to];
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      async maybeSingle() {
        const res = await execute();
        return res.error ? res : { data: res.data?.[0] ?? null, error: null };
      },
      async single() {
        const res = await execute();
        if (res.error) return res;
        return res.data?.[0] ? { data: res.data[0], error: null } : { data: null, error: { message: 'Not found' } };
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      },
    };
    return builder;
  }

  const supabase = {
    from: (table: string) => createQueryBuilder(table),
    storage: {
      from: (_bucket: string) => ({
        async upload(path: string, data: Buffer | Uint8Array) {
          storageObjects.set(path, Buffer.from(data));
          return { data: { path }, error: null };
        },
        async download(path: string) {
          const buf = storageObjects.get(path);
          if (!buf) return { data: null, error: { message: 'Not found' } };
          return { data: new Blob([new Uint8Array(buf)]), error: null };
        },
        async createSignedUrl(path: string, ttl: number, opts?: { download?: string | boolean }) {
          const dl = opts?.download ? `&download=${encodeURIComponent(String(opts.download))}` : '';
          return {
            data: { signedUrl: `https://storage.local/signed/${encodeURIComponent(path)}?ttl=${ttl}${dl}` },
            error: null,
          };
        },
        async remove(paths: string[]) {
          for (const p of paths) storageObjects.delete(p);
          return { data: [], error: null };
        },
      }),
    },
  } as unknown as SupabaseClient<Database>;

  return { supabase, tables, storageObjects };
}

async function callMcpWire(
  context: AIExecutionContext,
  toolName: string,
  args: Record<string, unknown>,
  protocolVersion: '2026-07-28' | '2025-11-25' = '2026-07-28'
) {
  const handler = createMcpHandler(() => createMcpServer(context), {
    legacy: 'stateless',
    responseMode: 'json',
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': protocolVersion,
  };
  const params: Record<string, unknown> = { name: toolName, arguments: args };
  if (protocolVersion === '2026-07-28') {
    headers['MCP-Method'] = 'tools/call';
    headers['MCP-Name'] = toolName;
    params._meta = {
      [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
      [CLIENT_CAPABILITIES_META_KEY]: {},
    };
  }
  const req = new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
  });
  const res = await handler.fetch(req);
  const raw = await res.text();
  const jsonText = raw.startsWith('{')
    ? raw
    : raw
        .split('\n')
        .find((l) => l.startsWith('data:'))
        ?.slice(5)
        .trim() ?? raw;
  return { status: res.status, body: JSON.parse(jsonText) };
}

describe('Bidirectional MCP Media Retrieval, Visual Inspection & Original Fidelity', () => {
  const WS_A = '11111111-1111-4111-8111-111111111111';
  const WS_B = '22222222-2222-4222-8222-222222222222';
  const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  let db: ReturnType<typeof createInMemoryMediaSupabase>;
  let ctxA: AIExecutionContext;
  let ctxB: AIExecutionContext;
  let ctxNoContentRead: AIExecutionContext;

  beforeEach(() => {
    db = createInMemoryMediaSupabase();
    ctxA = {
      supabase: db.supabase,
      workspaceId: WS_A,
      userId: USER_A,
      actorId: 'tok-a',
      scopes: ['content:read', 'content:write'],
      timeZone: 'UTC',
    };
    ctxB = {
      supabase: db.supabase,
      workspaceId: WS_B,
      userId: USER_B,
      actorId: 'tok-b',
      scopes: ['content:read', 'content:write'],
      timeZone: 'UTC',
    };
    ctxNoContentRead = {
      ...ctxA,
      scopes: ['task:read'],
    };
  });

  it('preserves native MCP image content blocks + metadata on both 2026-07-28 and 2025-11-25 wire responses', async () => {
    const pngBytes = await sharp({
      create: { width: 120, height: 80, channels: 4, background: { r: 146, g: 47, b: 57, alpha: 0.8 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const expectedSha = computeSha256(pngBytes);

    const post = await dispatchTool(
      'create_content_item',
      { platform: 'x', title: 'Saturday First Post', body: 'Irwin waitlist launch' },
      ctxA
    );
    const contentId = (post.data as any).id;

    const up = await dispatchTool(
      'upload_media_base64',
      {
        filename: 'irwin-waitlist-screenshot.png',
        base64_data: pngBytes.toString('base64'),
        expected_sha256: expectedSha,
        content_item_id: contentId,
      },
      ctxA
    );
    expect(up.success).toBe(true);
    const assetId = (up.data as any).asset.id;

    // Verify wire-level multimodal CallToolResult on BOTH protocol versions
    for (const ver of ['2026-07-28', '2025-11-25'] as const) {
      const wire = await callMcpWire(ctxA, 'get_media_image', { content_item_id: contentId }, ver);
      expect(wire.status).toBe(200);
      const result = wire.body.result;
      expect(result.isError).toBe(false);
      expect(result.content).toHaveLength(2);
      expect(result.content[0].type).toBe('image');
      expect(result.content[0].mimeType).toBe('image/png');
      expect(result.content[0].annotations).toEqual({
        audience: ['user', 'assistant'],
        priority: 1,
      });

      // Decoded image bytes match original byte-for-byte
      const decoded = Buffer.from(result.content[0].data, 'base64');
      expect(computeSha256(decoded)).toBe(expectedSha);
      expect(Buffer.compare(decoded, pngBytes)).toBe(0);

      // Companion text metadata block & display_url for Skybridge widget
      expect(result.content[1].type).toBe('text');
      const meta = JSON.parse(result.content[1].text);
      expect(meta.image.media_asset_id).toBe(assetId);
      expect(meta.image.representation).toBe('original');
      expect(meta.image.sha256).toBe(expectedSha);
      expect(meta.image.attachment_references[0].content_item_id).toBe(contentId);
      expect(meta.image.display_url).toContain('https://storage.local/signed/');
      expect(meta.image.original_download_url).toContain('https://storage.local/signed/');
    }
  });

  it('separates visual inspection preview from untouched original retrieval for high-res & TIFF images', async () => {
    const highResPng = await sharp({
      create: { width: 2400, height: 1600, channels: 4, background: { r: 30, g: 90, b: 160, alpha: 0.9 } },
    })
      .withIccProfile('srgb')
      .png({ compressionLevel: 1 })
      .toBuffer();
    const tiffBytes = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 200, g: 120, b: 40 } },
    })
      .tiff()
      .toBuffer();

    const highResSha = computeSha256(highResPng);
    const tiffSha = computeSha256(tiffBytes);

    const upHighRes = await dispatchTool(
      'upload_media_base64',
      { filename: '4k-screenshot.png', base64_data: highResPng.toString('base64') },
      ctxA
    );
    const upTiff = await dispatchTool(
      'upload_media_base64',
      { filename: 'print.tiff', base64_data: tiffBytes.toString('base64') },
      ctxA
    );
    const highResId = (upHighRes.data as any).asset.id;
    const tiffId = (upTiff.data as any).asset.id;

    // 1. Standard visual inspection on 2400px PNG returns explicit preview (<=1600px) without touching original
    const visHighRes = await callMcpWire(ctxA, 'get_media_image', {
      media_asset_id: highResId,
      detail: 'standard',
    });
    expect(visHighRes.body.result.content[0].type).toBe('image');
    const visHighMeta = JSON.parse(visHighRes.body.result.content[1].text).image;
    expect(visHighMeta.representation).toBe('preview');
    expect(visHighMeta.preview_reason).toContain('1600px');
    expect(visHighMeta.returned_dimensions.width).toBeLessThanOrEqual(1600);
    expect(visHighMeta.original_dimensions).toEqual({ width: 2400, height: 1600 });

    // 2. Visual inspection on TIFF returns vision-compatible WebP preview
    const visTiff = await callMcpWire(ctxA, 'get_media_image', { media_asset_id: tiffId });
    expect(visTiff.body.result.content[0].type).toBe('image');
    expect(visTiff.body.result.content[0].mimeType).toBe('image/webp');
    const visTiffMeta = JSON.parse(visTiff.body.result.content[1].text).image;
    expect(visTiffMeta.representation).toBe('preview');
    expect(visTiffMeta.preview_reason).toContain('TIFF');

    // 3. Original retrieval on BOTH returns 100% untouched original binary as embedded resource!
    const origHigh = await callMcpWire(ctxA, 'get_media_original', { media_asset_id: highResId });
    expect(origHigh.body.result.content[0].type).toBe('resource');
    expect(origHigh.body.result.content[0].resource.mimeType).toBe('image/png');
    const decodedHigh = Buffer.from(origHigh.body.result.content[0].resource.blob, 'base64');
    expect(computeSha256(decodedHigh)).toBe(highResSha);
    expect(Buffer.compare(decodedHigh, highResPng)).toBe(0);

    const origTiff = await callMcpWire(ctxA, 'get_media_original', { media_asset_id: tiffId });
    expect(origTiff.body.result.content[0].type).toBe('resource');
    expect(origTiff.body.result.content[0].resource.mimeType).toBe('image/tiff');
    const decodedTiff = Buffer.from(origTiff.body.result.content[0].resource.blob, 'base64');
    expect(computeSha256(decodedTiff)).toBe(tiffSha);
    expect(Buffer.compare(decodedTiff, tiffBytes)).toBe(0);
  });

  it('falls back to signed_download_url without compressing when original exceeds 2.8 MB inline ceiling', async () => {
    const pngBytes = await sharp({
      create: { width: 50, height: 50, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();
    const up = await dispatchTool(
      'upload_media_base64',
      { filename: 'huge-master.png', base64_data: pngBytes.toString('base64') },
      ctxA
    );
    const assetId = (up.data as any).asset.id;

    // Simulate oversized 12 MB original record
    const row = db.tables.media_assets.find((a) => a.id === assetId)!;
    row.size_bytes = MCP_ORIGINAL_INLINE_MAX_BYTES + 10_000_000;

    const orig = await callMcpWire(ctxA, 'get_media_original', {
      media_asset_id: assetId,
      delivery: 'auto',
    });
    expect(orig.body.result.isError).toBe(false);
    // No inline resource block, no compression — only signed_download_url metadata
    expect(orig.body.result.content).toHaveLength(1);
    expect(orig.body.result.content[0].type).toBe('text');
    const meta = JSON.parse(orig.body.result.content[0].text);
    expect(meta.delivery_method).toBe('signed_download_url');
    expect(meta.reason).toContain('exceeds');
    expect(meta.download_url).toContain('https://storage.local/signed/');
  });

  it('supports multi-image retrieval (include_all), filename search, and content-based download URL resolution', async () => {
    const img1 = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
    const img2 = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 0, g: 255, b: 0 } } }).jpeg().toBuffer();

    const post = await dispatchTool(
      'create_content_item',
      { platform: 'linkedin', title: 'Compare Carousel', body: 'Two visuals' },
      ctxA
    );
    const contentId = (post.data as any).id;

    await dispatchTool(
      'upload_media_base64',
      { filename: 'irwin-waitlist-v1.png', base64_data: img1.toString('base64'), content_item_id: contentId },
      ctxA
    );
    await dispatchTool(
      'upload_media_base64',
      { filename: 'dashboard-v2.jpg', base64_data: img2.toString('base64'), content_item_id: contentId },
      ctxA
    );

    // Search library by filename substring
    const searchRes = await dispatchTool('list_workspace_media', { search: 'waitlist' }, ctxA);
    expect(searchRes.success).toBe(true);
    expect((searchRes.data as any[]).length).toBe(1);
    expect((searchRes.data as any[])[0].original_filename).toBe('irwin-waitlist-v1.png');

    // Multi-image visual retrieval (include_all=true)
    const multi = await callMcpWire(ctxA, 'get_media_image', {
      content_item_id: contentId,
      include_all: true,
    });
    expect(multi.body.result.content).toHaveLength(3); // 2 image blocks + 1 text metadata block
    expect(multi.body.result.content[0].type).toBe('image');
    expect(multi.body.result.content[1].type).toBe('image');
    expect(multi.body.result.content[2].type).toBe('text');
    expect(JSON.parse(multi.body.result.content[2].text).count).toBe(2);

    // Content-based get_media_download_url for 2nd attachment
    const dl2 = await dispatchTool(
      'get_media_download_url',
      { content_item_id: contentId, attachment_index: 2 },
      ctxA
    );
    expect(dl2.success).toBe(true);
    expect((dl2.data as any).original_filename).toBe('dashboard-v2.jpg');
  });

  it('enforces cross-workspace isolation, scope boundaries, read-time integrity checks, and concurrent safety', async () => {
    const pngBytes = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 40, g: 80, b: 120 } },
    })
      .png()
      .toBuffer();

    const up = await dispatchTool(
      'upload_media_base64',
      { filename: 'secret.png', base64_data: pngBytes.toString('base64') },
      ctxA
    );
    const assetId = (up.data as any).asset.id;
    const storagePath = (up.data as any).asset.storage_path;

    // Cross-workspace rejection
    const crossImg = await dispatchTool('get_media_image', { media_asset_id: assetId }, ctxB);
    expect(crossImg.success).toBe(false);
    expect(crossImg.error?.code).toBe('NOT_FOUND');

    const crossOrig = await dispatchTool('get_media_original', { media_asset_id: assetId }, ctxB);
    expect(crossOrig.success).toBe(false);
    expect(crossOrig.error?.code).toBe('NOT_FOUND');

    // Missing content:read scope rejection
    const forbidden = await dispatchTool('get_media_image', { media_asset_id: assetId }, ctxNoContentRead);
    expect(forbidden.success).toBe(false);
    expect(forbidden.error?.code).toBe('FORBIDDEN');

    // Concurrent retrievals all succeed identically
    const concurrent = await Promise.all([
      callMcpWire(ctxA, 'get_media_image', { media_asset_id: assetId }),
      callMcpWire(ctxA, 'get_media_original', { media_asset_id: assetId }),
      callMcpWire(ctxA, 'get_media_image', { media_asset_id: assetId }),
    ]);
    for (const r of concurrent) {
      expect(r.status).toBe(200);
      expect(r.body.result.isError).toBe(false);
    }

    // Read-time SHA-256 tamper detection
    db.storageObjects.set(storagePath, Buffer.from('corrupted-bytes'));
    const tampered = await dispatchTool('get_media_original', { media_asset_id: assetId }, ctxA);
    expect(tampered.success).toBe(false);
    expect(tampered.error?.code).toBe('INVALID_OPERATION');
    expect((tampered.error?.details as any)?.media_error_code).toBe('INTEGRITY_MISMATCH');
  });

  it('exposes OpenAI Apps SDK outputTemplate metadata on get_media_image and serves the Skybridge widget resource via MCP resources/list and resources/read on both 2026-07-28 and 2025-11-25', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://zcpdpizrbaaekteurwup.supabase.co';
    try {
      const handler = createMcpHandler(() => createMcpServer(ctxA), {
        legacy: 'stateless',
        responseMode: 'json',
      });

      async function sendMethod(
        method: string,
        params: Record<string, unknown>,
        protocolVersion: '2026-07-28' | '2025-11-25'
      ) {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': protocolVersion,
        };
        const reqParams: Record<string, unknown> = { ...params };
        if (protocolVersion === '2026-07-28') {
          headers['MCP-Method'] = method;
          if (typeof params.uri === 'string') {
            headers['MCP-Name'] = params.uri;
          }
          reqParams._meta = {
            [PROTOCOL_VERSION_META_KEY]: protocolVersion,
            [CLIENT_CAPABILITIES_META_KEY]: {},
          };
        }
        const req = new Request('http://localhost:3000/api/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: reqParams,
          }),
        });
        const res = await handler.fetch(req);
        expect(res.status).toBe(200);
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('text/event-stream')) {
          const raw = await res.text();
          const dataLine = raw
            .split('\n')
            .map((line) => line.trim())
            .find((line) => line.startsWith('data: '));
          expect(dataLine).toBeDefined();
          return JSON.parse(dataLine!.slice(6)) as { result: Record<string, any> };
        }
        return (await res.json()) as { result: Record<string, any> };
      }

      for (const ver of ['2026-07-28', '2025-11-25'] as const) {
        // 1. tools/list advertises openai/outputTemplate on get_media_image
        const toolsRes = await sendMethod('tools/list', {}, ver);
        const imgTool = toolsRes.result.tools.find((t: any) => t.name === 'get_media_image');
        expect(imgTool?._meta?.['openai/outputTemplate']).toBe(ZAHI_MEDIA_VIEWER_WIDGET_URI);
        expect(imgTool?._meta?.['openai/widgetAccessible']).toBe(true);

        // 2. resources/list advertises ui://widget/zahi-media-viewer.html with text/html+skybridge
        const listRes = await sendMethod('resources/list', {}, ver);
        const widgetRes = listRes.result.resources.find(
          (r: any) => r.uri === ZAHI_MEDIA_VIEWER_WIDGET_URI
        );
        expect(widgetRes).toBeDefined();
        expect(widgetRes.mimeType).toBe(ZAHI_MEDIA_VIEWER_MIME_TYPE);

        // 3. resources/read returns self-contained XSS-safe HTML + strict CSP allowlist
        const readRes = await sendMethod('resources/read', { uri: ZAHI_MEDIA_VIEWER_WIDGET_URI }, ver);
        const content = readRes.result.contents[0];
        expect(content.uri).toBe(ZAHI_MEDIA_VIEWER_WIDGET_URI);
        expect(content.mimeType).toBe(ZAHI_MEDIA_VIEWER_MIME_TYPE);
        expect(content._meta?.['openai/widgetCSP']?.resource_domains).toContain(
          'https://zcpdpizrbaaekteurwup.supabase.co'
        );
        expect(content._meta?.['openai/widgetCSP']?.resource_domains).not.toContain('*');
        expect(content.text).toContain('openai:set_globals');
        expect(content.text).toContain('Download original');
        expect(content.text).toContain('short-lived signed link may have expired');
        expect(content.text).not.toContain('innerHTML');
      }

      // Direct helper invariants
      const csp = getMediaWidgetCspConfig();
      expect(csp.connect_domains).toEqual([]);
      expect(buildMediaViewerWidgetMeta()['openai/widgetPrefersBorder']).toBe(true);
      expect(renderZahiMediaViewerWidgetHtml()).toContain('object-fit: contain');
    } finally {
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    }
  });
});

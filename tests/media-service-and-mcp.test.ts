import { describe, it, expect, beforeEach } from 'vitest';
import sharp from 'sharp';
import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import type { AIExecutionContext } from '@/lib/mcp/types';
import { dispatchTool, TOOL_REGISTRY } from '@/lib/mcp/dispatcher';
import { createMcpServer } from '@/lib/mcp/server';
import {
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
} from '@modelcontextprotocol/server';
import { computeSha256 } from '@/lib/media/inspect';
import {
  cleanupExpiredPendingMedia,
  deleteUnreferencedMediaAsset,
} from '@/lib/services/media-service';

/**
 * Stateful in-memory fake Supabase + Storage client that enforces workspace
 * filtering, unique constraints, and stores raw binary buffers untouched.
 */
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

  function applyFilters(rows: Array<Record<string, any>>, filters: Array<(r: any) => boolean>) {
    return rows.filter((r) => filters.every((fn) => fn(r)));
  }

  function createQueryBuilder(table: string) {
    const filters: Array<(r: any) => boolean> = [];
    let selectCols = '*';
    let orderCols: Array<{ col: string; ascending: boolean }> = [];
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
          if (table === 'media_assets' && row.status === 'ready' && row.sha256) {
            const dup = store.find(
              (r) => r.workspace_id === row.workspace_id && r.sha256 === row.sha256 && r.status === 'ready'
            );
            if (dup) {
              return { data: null, error: { message: 'duplicate key value violates unique constraint' } };
            }
          }
          store.push(row);
          inserted.push(row);
        }
        return { data: inserted, error: null };
      }

      if (pendingOp === 'update') {
        const matched = applyFilters(store, filters);
        for (const row of matched) {
          Object.assign(row, opPayload, { updated_at: new Date().toISOString() });
        }
        return { data: matched, error: null };
      }

      if (pendingOp === 'delete') {
        const matched = applyFilters(store, filters);
        // Enforce ON DELETE RESTRICT on media_assets referenced by attachments
        if (table === 'media_assets') {
          for (const asset of matched) {
            const hasRef = tables.content_media_attachments.some(
              (a) => a.media_asset_id === asset.id
            );
            if (hasRef) {
              return {
                data: null,
                error: { message: 'update or delete on table "media_assets" violates foreign key constraint' },
              };
            }
          }
        }
        tables[table] = store.filter((r) => !matched.includes(r));
        return { data: matched, error: null };
      }

      // SELECT
      let result = applyFilters(store, filters).map((r) => ({ ...r }));

      if (table === 'content_media_attachments' && selectCols.includes('media_assets')) {
        result = result.map((r) => ({
          ...r,
          media_assets: tables.media_assets.find((a) => a.id === r.media_asset_id) ?? null,
        }));
      }

      for (const { col, ascending } of [...orderCols].reverse()) {
        result.sort((a, b) => {
          if (a[col] === b[col]) return 0;
          return (a[col] < b[col] ? -1 : 1) * (ascending ? 1 : -1);
        });
      }

      const count = result.length;
      if (rangeSlice) {
        result = result.slice(rangeSlice[0], rangeSlice[1] + 1);
      } else if (limitCount !== null) {
        result = result.slice(0, limitCount);
      }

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
      lt(col: string, val: any) {
        filters.push((r) => r[col] !== null && r[col] < val);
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
        if (res.error) return res;
        return { data: res.data?.[0] ?? null, error: null };
      },
      async single() {
        const res = await execute();
        if (res.error) return res;
        if (!res.data || res.data.length === 0) {
          return { data: null, error: { message: 'Row not found' } };
        }
        return { data: res.data[0], error: null };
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
        async createSignedUploadUrl(path: string) {
          return {
            data: {
              signedUrl: `https://storage.local/upload/${encodeURIComponent(path)}`,
              token: `tok_${path}`,
              path,
            },
            error: null,
          };
        },
        async upload(path: string, data: Buffer | Uint8Array) {
          storageObjects.set(path, Buffer.from(data));
          return { data: { path }, error: null };
        },
        async download(path: string) {
          const buf = storageObjects.get(path);
          if (!buf) return { data: null, error: { message: 'Object not found' } };
          return {
            data: new Blob([new Uint8Array(buf)]),
            error: null,
          };
        },
        async createSignedUrl(path: string, ttl: number, opts?: { download?: string | boolean }) {
          const dl = opts?.download ? `&download=${encodeURIComponent(String(opts.download))}` : '';
          return {
            data: {
              signedUrl: `https://storage.local/signed/${encodeURIComponent(path)}?ttl=${ttl}${dl}`,
            },
            error: null,
          };
        },
        async remove(paths: string[]) {
          for (const p of paths) storageObjects.delete(p);
          return { data: paths.map((name) => ({ name })), error: null };
        },
      }),
    },
  } as unknown as SupabaseClient<Database>;

  return { supabase, tables, storageObjects };
}

describe('End-to-End Media Service & MCP Media Tools', () => {
  const WS_A = '11111111-1111-4111-8111-111111111111';
  const WS_B = '22222222-2222-4222-8222-222222222222';
  const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  let db: ReturnType<typeof createInMemoryMediaSupabase>;
  let ctxA: AIExecutionContext;
  let ctxAReadOnly: AIExecutionContext;
  let ctxB: AIExecutionContext;

  beforeEach(() => {
    db = createInMemoryMediaSupabase();
    ctxA = {
      supabase: db.supabase,
      workspaceId: WS_A,
      userId: USER_A,
      actorId: 'token-a',
      scopes: ['content:read', 'content:write', 'task:read', 'task:write'],
      timeZone: 'UTC',
    };
    ctxAReadOnly = {
      ...ctxA,
      scopes: ['content:read'],
    };
    ctxB = {
      supabase: db.supabase,
      workspaceId: WS_B,
      userId: USER_B,
      actorId: 'token-b',
      scopes: ['content:read', 'content:write'],
      timeZone: 'UTC',
    };
  });

  it('registers ChatGPT openai/fileParams metadata on upload_media_from_file and emits it on the MCP tools/list wire response', async () => {
    const tool = TOOL_REGISTRY.upload_media_from_file;
    expect(tool).toBeDefined();
    expect(tool.meta).toEqual({ 'openai/fileParams': ['file'] });
    expect(tool.requiredScopes).toEqual(['content:write']);

    // Verify actual JSON-RPC wire response from @modelcontextprotocol/server
    const handler = createMcpHandler(() => createMcpServer(ctxA), {
      legacy: 'stateless',
      responseMode: 'json',
    });

    for (const protocolVersion of ['2026-07-28', '2025-11-25']) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocolVersion,
      };
      const params: Record<string, unknown> = {};
      if (protocolVersion === '2026-07-28') {
        headers['MCP-Method'] = 'tools/list';
        params._meta = {
          [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
          [CLIENT_CAPABILITIES_META_KEY]: {},
        };
      }
      const req = new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params,
        }),
      });
      const res = await handler.fetch(req);
      expect(res.status).toBe(200);
      const rawText = await res.text();
      const jsonText = rawText.startsWith('{')
        ? rawText
        : rawText
            .split('\n')
            .find((line) => line.startsWith('data:'))
            ?.slice(5)
            .trim() ?? '';
      const json = JSON.parse(jsonText) as { result: { tools: Array<Record<string, unknown>> } };
      const wireTool = json.result.tools.find((t) => t.name === 'upload_media_from_file');
      expect(wireTool).toBeDefined();
      expect(wireTool?._meta).toEqual({ 'openai/fileParams': ['file'] });
      expect((wireTool?.inputSchema as Record<string, unknown>)?.properties).toHaveProperty('file');
    }
  });

  it('runs full two-phase MCP upload, attaches to content, verifies byte-for-byte SHA-256 round-trip', async () => {
    const pngBytes = await sharp({
      create: { width: 120, height: 90, channels: 4, background: { r: 20, g: 160, b: 190, alpha: 0.6 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const expectedHash = computeSha256(pngBytes);

    // 1. Create content item
    const contentRes = await dispatchTool(
      'create_content_item',
      { platform: 'linkedin', title: 'Launch Post', body: 'Hello world' },
      ctxA
    );
    expect(contentRes.success).toBe(true);
    const contentId = (contentRes.data as any).id;

    // 2. Request signed upload ticket via MCP
    const ticketRes = await dispatchTool(
      'create_media_upload',
      {
        filename: 'launch-hero.png',
        mime_type: 'image/png',
        size_bytes: pngBytes.length,
        content_item_id: contentId,
      },
      ctxA
    );
    expect(ticketRes.success).toBe(true);
    const ticket = ticketRes.data as any;
    expect(ticket.upload_url).toContain('https://storage.local/upload/');

    // 3. Simulate client HTTP PUT of untouched raw bytes to staging path
    db.storageObjects.set(ticket.storage_path, Buffer.from(pngBytes));

    // 4. Finalize upload with expected_sha256
    const finalRes = await dispatchTool(
      'finalize_media_upload',
      {
        asset_id: ticket.asset_id,
        expected_sha256: expectedHash,
        content_item_id: contentId,
        alt_text: 'Launch hero diagram',
      },
      ctxA
    );
    expect(finalRes.success).toBe(true);
    const finalized = finalRes.data as any;
    expect(finalized.asset.sha256).toBe(expectedHash);
    expect(finalized.asset.width).toBe(120);
    expect(finalized.asset.height).toBe(90);
    expect(finalized.asset.has_alpha).toBe(true);
    expect(finalized.deduplicated).toBe(false);
    // Staging object must be cleaned up
    expect(db.storageObjects.has(ticket.storage_path)).toBe(false);

    // 5. Verify stored original binary is byte-for-byte identical to uploaded bytes
    const storedOriginal = db.storageObjects.get(finalized.asset.storage_path);
    expect(storedOriginal).toBeDefined();
    expect(Buffer.compare(storedOriginal!, pngBytes)).toBe(0);
    expect(computeSha256(storedOriginal!)).toBe(expectedHash);

    // 6. Retrieve authorized original download URL via MCP
    const dlRes = await dispatchTool(
      'get_media_download_url',
      { media_asset_id: finalized.asset.id },
      ctxA
    );
    expect(dlRes.success).toBe(true);
    expect((dlRes.data as any).sha256).toBe(expectedHash);
    expect((dlRes.data as any).download_url).toContain(encodeURIComponent(finalized.asset.storage_path));
  });

  it('deduplicates identical uploads within a workspace and supports safe shared-attachment deletion', async () => {
    const webpBytes = await sharp({
      create: { width: 40, height: 40, channels: 4, background: { r: 255, g: 100, b: 50, alpha: 0.8 } },
    })
      .webp({ lossless: true })
      .toBuffer();
    const expectedHash = computeSha256(webpBytes);
    const b64 = webpBytes.toString('base64');

    const post1 = await dispatchTool(
      'create_content_item',
      { platform: 'x', title: 'Post 1', body: 'Body 1' },
      ctxA
    );
    const post2 = await dispatchTool(
      'create_content_item',
      { platform: 'threads', title: 'Post 2', body: 'Body 2' },
      ctxA
    );
    const post1Id = (post1.data as any).id;
    const post2Id = (post2.data as any).id;

    // Upload once and attach to Post 1
    const up1 = await dispatchTool(
      'upload_media_base64',
      {
        filename: 'shared-graphic.webp',
        base64_data: b64,
        expected_sha256: expectedHash,
        content_item_id: post1Id,
      },
      ctxA
    );
    expect(up1.success).toBe(true);
    const asset1Id = (up1.data as any).asset.id;

    // Upload identical bytes again for Post 2 -> must deduplicate!
    const up2 = await dispatchTool(
      'upload_media_base64',
      {
        filename: 'shared-graphic-copy.webp',
        base64_data: b64,
        expected_sha256: expectedHash,
        content_item_id: post2Id,
      },
      ctxA
    );
    expect(up2.success).toBe(true);
    expect((up2.data as any).deduplicated).toBe(true);
    expect((up2.data as any).asset.id).toBe(asset1Id);
    expect(db.tables.media_assets.length).toBe(1);

    // Detach from Post 1 with delete_if_unreferenced=true -> must NOT delete because Post 2 still references it
    const list1 = await dispatchTool('list_content_media', { content_item_id: post1Id }, ctxA);
    const att1Id = (list1.data as any)[0].id;

    const rm1 = await dispatchTool(
      'remove_content_media',
      { content_item_id: post1Id, attachment_id: att1Id, delete_if_unreferenced: true },
      ctxA
    );
    expect(rm1.success).toBe(true);
    expect((rm1.data as any).remaining_references).toBe(1);
    expect((rm1.data as any).asset_deleted).toBe(false);
    expect(db.tables.media_assets.length).toBe(1);

    // Post 2 still has the intact original!
    const list2 = await dispatchTool('list_content_media', { content_item_id: post2Id }, ctxA);
    expect((list2.data as any).length).toBe(1);
    expect((list2.data as any)[0].asset.sha256).toBe(expectedHash);

    // Direct deletion while still referenced must be refused
    const refusedDel = await deleteUnreferencedMediaAsset(db.supabase, WS_A, asset1Id);
    expect(refusedDel.deleted).toBe(false);
  });

  it('enforces strict cross-workspace isolation and token scope boundaries', async () => {
    const pngBytes = await sharp({
      create: { width: 20, height: 20, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();

    const up = await dispatchTool(
      'upload_media_base64',
      { filename: 'private.png', base64_data: pngBytes.toString('base64') },
      ctxA
    );
    expect(up.success).toBe(true);
    const assetId = (up.data as any).asset.id;

    // Workspace B cannot access metadata or download URL of Workspace A's asset
    const metaB = await dispatchTool('get_media_metadata', { media_asset_id: assetId }, ctxB);
    expect(metaB.success).toBe(false);
    expect(metaB.error?.code).toBe('NOT_FOUND');

    const dlB = await dispatchTool('get_media_download_url', { media_asset_id: assetId }, ctxB);
    expect(dlB.success).toBe(false);
    expect(dlB.error?.code).toBe('NOT_FOUND');

    // Read-only token cannot upload media
    const forbiddenUp = await dispatchTool(
      'upload_media_base64',
      { filename: 'blocked.png', base64_data: pngBytes.toString('base64') },
      ctxAReadOnly
    );
    expect(forbiddenUp.success).toBe(false);
    expect(forbiddenUp.error?.code).toBe('FORBIDDEN');
  });

  it('cleans up staging object and pending DB row when finalize validation fails', async () => {
    const ticketRes = await dispatchTool(
      'create_media_upload',
      { filename: 'fake.png', mime_type: 'image/png', size_bytes: 64 },
      ctxA
    );
    expect(ticketRes.success).toBe(true);
    const ticket = ticketRes.data as any;

    // Put malicious SVG bytes instead of a real PNG
    db.storageObjects.set(ticket.storage_path, Buffer.from('<svg><script>alert(1)</script></svg>'));

    const finalRes = await dispatchTool('finalize_media_upload', { asset_id: ticket.asset_id }, ctxA);
    expect(finalRes.success).toBe(false);

    // Zero orphaned staging objects or DB rows remain
    expect(db.storageObjects.has(ticket.storage_path)).toBe(false);
    expect(db.tables.media_assets.length).toBe(0);
  });

  it('purges expired pending uploads cleanly', async () => {
    const ticketRes = await dispatchTool(
      'create_media_upload',
      { filename: 'abandoned.png', mime_type: 'image/png', size_bytes: 100 },
      ctxA
    );
    const ticket = ticketRes.data as any;
    db.storageObjects.set(ticket.storage_path, Buffer.from('partial'));

    // Advance time past expiry
    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const cleaned = await cleanupExpiredPendingMedia(db.supabase, futureIso);
    expect(cleaned.cleanedCount).toBe(1);
    expect(db.storageObjects.size).toBe(0);
    expect(db.tables.media_assets.length).toBe(0);
  });

  it('reorders and replaces attachments on a content item', async () => {
    const img1 = await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
    const img2 = await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 0, g: 255, b: 0 } } }).png().toBuffer();
    const img3 = await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 0, g: 0, b: 255 } } }).png().toBuffer();

    const a1 = ((await dispatchTool('upload_media_base64', { filename: '1.png', base64_data: img1.toString('base64') }, ctxA)).data as any).asset.id;
    const a2 = ((await dispatchTool('upload_media_base64', { filename: '2.png', base64_data: img2.toString('base64') }, ctxA)).data as any).asset.id;
    const a3 = ((await dispatchTool('upload_media_base64', { filename: '3.png', base64_data: img3.toString('base64') }, ctxA)).data as any).asset.id;

    // Create content with media_asset_ids attached inline
    const created = await dispatchTool(
      'create_content_item',
      { platform: 'linkedin', title: 'Carousel', body: 'Swipe through', media_asset_ids: [a1, a2] },
      ctxA
    );
    expect(created.success).toBe(true);
    const contentId = (created.data as any).id;
    const initialAtts = (created.data as any).attachments;
    expect(initialAtts.map((x: any) => x.media_asset_id)).toEqual([a1, a2]);

    // Reorder [att2, att1]
    const reordered = await dispatchTool(
      'reorder_content_media',
      { content_item_id: contentId, attachment_ids: [initialAtts[1].id, initialAtts[0].id] },
      ctxA
    );
    expect(reordered.success).toBe(true);
    expect((reordered.data as any).map((x: any) => x.media_asset_id)).toEqual([a2, a1]);

    // Replace first attachment (a2) with a3
    const replaced = await dispatchTool(
      'replace_content_media',
      { content_item_id: contentId, attachment_id: initialAtts[1].id, new_media_asset_id: a3 },
      ctxA
    );
    expect(replaced.success).toBe(true);
    expect((replaced.data as any).map((x: any) => x.media_asset_id)).toEqual([a3, a1]);
  });
});

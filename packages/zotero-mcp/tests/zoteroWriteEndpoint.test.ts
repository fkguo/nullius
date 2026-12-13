import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { handleToolCall } from '../src/tools/index.js';
import { resolveZoteroWriteToken, resetZoteroWriteTokenCache } from '../src/shared/zotero/writeApi.js';

const BASE = 'http://127.0.0.1:23119';

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function parsePreview(result: { content: { text: string }[]; isError?: boolean }) {
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text);
}

describe('zotero-mcp: write endpoint (attach via zotero-inspire + delete)', () => {
  let originalBaseUrl: string | undefined;
  let originalToken: string | undefined;
  let originalFetch: typeof fetch | undefined;
  let tmpFile: string;

  beforeEach(() => {
    vi.clearAllMocks();
    originalBaseUrl = process.env.ZOTERO_BASE_URL;
    originalToken = process.env.ZOTERO_WRITE_TOKEN;
    originalFetch = globalThis.fetch;
    process.env.ZOTERO_BASE_URL = BASE;
    process.env.ZOTERO_WRITE_TOKEN = 'test-token-123';
    resetZoteroWriteTokenCache();
    tmpFile = path.join(os.tmpdir(), `zotero-mcp-write-test-${process.pid}-${Date.now()}.pdf`);
    fs.writeFileSync(tmpFile, '%PDF-1.7\n% test\n');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalFetch) globalThis.fetch = originalFetch;
    if (originalBaseUrl !== undefined) process.env.ZOTERO_BASE_URL = originalBaseUrl;
    else delete process.env.ZOTERO_BASE_URL;
    if (originalToken !== undefined) process.env.ZOTERO_WRITE_TOKEN = originalToken;
    else delete process.env.ZOTERO_WRITE_TOKEN;
    resetZoteroWriteTokenCache();
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  });

  it('resolveZoteroWriteToken prefers the ZOTERO_WRITE_TOKEN env var', () => {
    expect(resolveZoteroWriteToken()).toBe('test-token-123');
  });

  it('zotero_add with file_path attaches via the write endpoint (import default) and reports it', async () => {
    const seen: { attachBody?: any; attachToken?: string } = {};
    const fetchStub = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      const method = init?.method || 'GET';

      if (u.pathname === '/api/users/0/items' && method === 'POST') {
        return jsonResponse({ successful: { '0': { key: 'ITEMAAAA', version: 1 } } });
      }
      if (u.pathname === '/connector/zinspireWrite' && method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.op === 'ping') {
          return jsonResponse({ ok: true, version: '3.0.3', capabilities: ['ping', 'attach_file', 'trash_item', 'erase_item'] });
        }
        if (body.op === 'attach_file') {
          seen.attachBody = body;
          seen.attachToken = init.headers?.['x-zinspire-token'];
          return jsonResponse({
            ok: true,
            op: 'attach_file',
            mode: body.mode,
            attachment_key: 'ATTBBBB',
            link_mode_label: body.mode === 'import' ? 'imported_file' : 'linked_file',
          });
        }
        return jsonResponse({ ok: false, error: `unexpected op ${body.op}` }, 400);
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const preview = parsePreview(
      await handleToolCall('zotero_add', {
        source: { type: 'item', item: { itemType: 'journalArticle', title: 'Attach Test' } },
        collection_keys: ['COLL0001'],
        file_path: tmpFile,
        open_in_zotero: false,
      })
    );
    expect(preview.status).toBe('needs_confirm');
    // endpoint pinged available during preview -> no "unavailable" warning
    expect((preview.warnings as string[]).some(w => w.includes('unavailable'))).toBe(false);

    const confirmed = parsePreview(await handleToolCall('zotero_confirm', { confirm_token: preview.confirm_token }));
    expect(confirmed.status).toBe('executed');
    expect(confirmed.result.status).toBe('created');
    expect(confirmed.result.item_key).toBe('ITEMAAAA');
    expect(confirmed.result.summary.file_attached).toBe(true);
    expect(confirmed.result.summary.attach_mode).toBe('import');
    expect(confirmed.result.summary.attachment_key).toBe('ATTBBBB');
    expect(confirmed.result.summary.attach_error).toBeUndefined();

    // import mode + token header propagated to the endpoint
    expect(seen.attachBody.op).toBe('attach_file');
    expect(seen.attachBody.mode).toBe('import');
    expect(seen.attachBody.parent_item_key).toBe('ITEMAAAA');
    expect(seen.attachBody.file_path).toBe(tmpFile);
    expect(seen.attachToken).toBe('test-token-123');
  });

  it('attach failure (endpoint missing) is non-fatal: item created, attach_error reported, not silent', async () => {
    const fetchStub = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      const method = init?.method || 'GET';
      if (u.pathname === '/api/users/0/items' && method === 'POST') {
        return jsonResponse({ successful: { '0': { key: 'ITEMCCCC', version: 1 } } });
      }
      // write endpoint absent -> 404 for every op (plugin not installed)
      if (u.pathname === '/connector/zinspireWrite' && method === 'POST') {
        return new Response('No endpoint found', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const preview = parsePreview(
      await handleToolCall('zotero_add', {
        source: { type: 'item', item: { itemType: 'journalArticle', title: 'Attach Fail Test' } },
        collection_keys: ['COLL0001'],
        file_path: tmpFile,
        open_in_zotero: false,
      })
    );
    // preview pinged the endpoint and found it unavailable -> warns
    expect((preview.warnings as string[]).some(w => w.includes('unavailable'))).toBe(true);

    const confirmed = parsePreview(await handleToolCall('zotero_confirm', { confirm_token: preview.confirm_token }));
    expect(confirmed.result.status).toBe('created');
    expect(confirmed.result.item_key).toBe('ITEMCCCC');
    expect(confirmed.result.summary.file_attached).toBe(false);
    expect(confirmed.result.summary.attach_error).toBeDefined();
    expect(String(confirmed.result.summary.attach_error.message)).toMatch(/endpoint not found|404/i);
  });

  it.each([
    ['existing', 'none'], ['existing', 'missing'], ['existing', 'success'],
    ['updated', 'none'], ['updated', 'missing'], ['updated', 'success'],
    ['created', 'none'],
  ] as const)('keeps item outcome separate from attachment state (%s, %s)', async (outcome, attachment) => {
    const item = { itemType: 'journalArticle', DOI: '10.8000/test', title: 'Article' };
    const current = {
      key: 'EXISTING', version: 3,
      data: { ...item, collections: outcome === 'existing' ? ['COLL0001'] : [] },
    };
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const pathname = new URL(input).pathname;
      if (init.method === 'GET') {
        if (pathname === '/api/users/0/items') return jsonResponse(outcome === 'created' ? [] : [current]);
        if (pathname === '/api/users/0/items/EXISTING') return jsonResponse(current);
      }
      if (pathname === '/connector/zinspireWrite') {
        const body = JSON.parse(String(init.body));
        requests.push(body.op);
        if (attachment === 'missing') return new Response('missing', { status: 404 });
        if (body.op === 'ping') return jsonResponse({ ok: true });
        if (body.op === 'attach_file' && body.parent_item_key === current.key) {
          return jsonResponse({ ok: true, attachment_key: 'ATTACH01' });
        }
      }
      requests.push(String(init.method));
      if (init.method === 'PUT') {
        current.data = JSON.parse(String(init.body)).data;
        current.version++;
        return jsonResponse({});
      }
      if (init.method === 'POST') return jsonResponse({ successful: { '0': { key: 'CREATED1' } } });
      return new Response('unexpected request', { status: 404 });
    });
    const params = {
      source: { type: 'item', item }, collection_keys: ['COLL0001'],
      file_path: attachment === 'none' ? undefined : tmpFile,
    };
    if (outcome === 'existing' && attachment !== 'none') {
      const found = parsePreview(await handleToolCall('zotero_add', params));
      expect(found.summary).toMatchObject({ file_attached: false, attach_error: { code: 'EXISTING_ITEM' } });
      expect(found.confirm_token).toBeUndefined();
      expect(requests).toEqual([]);
    }
    const p = parsePreview(await handleToolCall('zotero_add', { ...params, dedupe: 'update_existing' }));
    expect(requests).toEqual(attachment === 'none' ? [] : ['ping']);
    const { result } = parsePreview(await handleToolCall('zotero_confirm', { confirm_token: p.confirm_token }));
    expect(result.status).toBe(attachment === 'success' ? 'updated' : outcome);
    expect(result.item_key).toBe(outcome === 'created' ? 'CREATED1' : current.key);
    expect(requests.filter(m => m === 'PUT')).toHaveLength(outcome === 'updated' ? 1 : 0);
    if (attachment === 'none') {
      expect(result.summary).not.toHaveProperty('file_attached');
      expect(result.summary).not.toHaveProperty('attach_error');
      expect(requests).not.toContain('attach_file');
    } else if (attachment === 'missing') {
      expect(result.summary).toMatchObject({ file_attached: false, attach_error: { code: 'UPSTREAM_ERROR' } });
      expect(result.summary).not.toHaveProperty('attachment_key');
      expect(requests.filter(m => m === 'attach_file')).toHaveLength(1);
    } else {
      expect(result.summary).toMatchObject({ file_attached: true, attachment_key: 'ATTACH01' });
      expect(result.summary).not.toHaveProperty('attach_error');
    }
  });

  it.each(['old title', 'read failure', 'new DOI'])('attaches only to a verified Connector creation (%s)', async scenario => {
    const item = { itemType: 'journalArticle', title: 'Identical title',
      ...(scenario === 'old title' ? {} : { DOI: '10.8000/unique(1)' }) };
    const key = scenario === 'old title' ? 'OLDITEM1' : 'NEWITEM2';
    const effects: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/connector/getSelectedCollection') {
        return jsonResponse({ id: 'L1', targets: [{ id: 'L1', name: 'Library', level: 0 }] });
      }
      if (path === '/connector/zinspireWrite') {
        const body = JSON.parse(String(init.body));
        if (body.op === 'ping') return jsonResponse({ ok: true });
        effects.push('attach:' + body.parent_item_key);
        return jsonResponse({ ok: true, attachment_key: 'ATTACH01' });
      }
      if (path === '/api/users/0/items' && init.method === 'GET') {
        if (effects.length && scenario === 'read failure') return new Response('offline', { status: 503 });
        return jsonResponse(effects.length || scenario === 'old title' ? [{ key, data: item }] : []);
      }
      if (path === '/connector/saveItems') {
        effects.push('save');
        return new Response(null, { status: 204 });
      }
      if (path === '/api/users/0/items' && init.method === 'POST') {
        const [body] = JSON.parse(String(init.body));
        if (body.itemType === 'note') {
          effects.push('note:' + body.parentItem);
          return jsonResponse({ successful: { '0': { key: 'NOTE0001', data: body } }, failed: {} });
        }
        return new Response('Endpoint does not support method', { status: 400 });
      }
      throw new Error('Unexpected request');
    });
    const p = parsePreview(await handleToolCall('zotero_add', {
      source: { type: 'item', item }, allow_library_root: true, note: 'Review', file_path: tmpFile,
    }));
    expect(effects).toEqual([]);
    const c = await handleToolCall('zotero_confirm', { confirm_token: p.confirm_token });
    if (scenario === 'new DOI') {
      expect(parsePreview(c).result.item_key).toBe(key);
      expect(effects).toEqual(['save', 'note:' + key, 'attach:' + key]);
    } else {
      expect(c.isError).toBe(true);
      expect(JSON.parse(c.content[0].text).error.data).toMatchObject({ may_have_been_created: true, retry_safe: false });
      expect(effects).toEqual(['save']);
    }
  });

  it.each([true, false])('reports the attachment outcome even when availability changes (preview available: %s)', async available => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/api/users/0/items') return jsonResponse({ successful: { '0': { key: 'CREATED1' } } });
      if (path !== '/connector/zinspireWrite') throw new Error('Unexpected request');
      const { op } = JSON.parse(String(init.body));
      calls.push(op);
      if ((op === 'ping') !== available) return new Response('Unavailable', { status: 404 });
      return jsonResponse({ ok: true, op, attachment_key: 'ATTACH01' });
    });
    const p = parsePreview(await handleToolCall('zotero_add', {
      source: { type: 'item', item: { title: 'Item', itemType: 'journalArticle' } },
      collection_keys: ['COLL0001'], file_path: tmpFile,
    }));
    expect(p.warnings.join(' ')).not.toMatch(/will NOT be attached/);
    if (!available) expect(p.warnings.join(' ')).toMatch(/unavailable during preview.*attempt/);
    const c = parsePreview(await handleToolCall('zotero_confirm', { confirm_token: p.confirm_token }));
    expect(c.result.summary.file_attached).toBe(!available);
    expect(calls).toEqual(['ping', 'attach_file']);
  });

  it('zotero_add with attach_mode=link warns about file-management plugins', async () => {
    const fetchStub = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      const method = init?.method || 'GET';
      if (u.pathname === '/connector/zinspireWrite' && method === 'POST') {
        return jsonResponse({ ok: true, version: '3.0.3', capabilities: ['ping'] });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const preview = parsePreview(
      await handleToolCall('zotero_add', {
        source: { type: 'item', item: { itemType: 'journalArticle', title: 'Link Mode' } },
        collection_keys: ['COLL0001'],
        file_path: tmpFile,
        attach_mode: 'link',
        open_in_zotero: false,
      })
    );
    expect((preview.warnings as string[]).some(w => w.includes('link') && w.includes('rename'))).toBe(true);
  });

  it('zotero_delete previews then trashes items via the write endpoint', async () => {
    const trashed: string[] = [];
    const fetchStub = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      const method = init?.method || 'GET';

      if (u.pathname === '/api/users/0/items/KEYAAAAA' && method === 'GET') {
        return jsonResponse({ key: 'KEYAAAAA', version: 1, data: { title: 'Item A', itemType: 'journalArticle' } });
      }
      if (u.pathname === '/api/users/0/items/KEYBBBBB' && method === 'GET') {
        return jsonResponse({ key: 'KEYBBBBB', version: 2, data: { title: 'Item B', itemType: 'journalArticle' } });
      }
      if (u.pathname === '/connector/zinspireWrite' && method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.op === 'trash_item') {
          trashed.push(body.item_key);
          return jsonResponse({ ok: true, op: 'trash_item', item_key: body.item_key, trashed: true });
        }
        return jsonResponse({ ok: false, error: `unexpected op ${body.op}` }, 400);
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const preview = parsePreview(
      await handleToolCall('zotero_delete', { item_keys: ['KEYAAAAA', 'KEYBBBBB'], mode: 'trash' })
    );
    expect(preview.status).toBe('needs_confirm');
    expect(preview.plan.will).toBe('trash');
    expect(preview.plan.count).toBe(2);
    expect(preview.plan.items.map((i: any) => i.title)).toEqual(['Item A', 'Item B']);

    const confirmed = parsePreview(await handleToolCall('zotero_confirm', { confirm_token: preview.confirm_token }));
    expect(confirmed.status).toBe('executed');
    expect(confirmed.result.status).toBe('deleted');
    expect(confirmed.result.summary).toEqual({ requested: 2, succeeded: 2, skipped: 0, failed: 0 });
    expect(trashed.sort()).toEqual(['KEYAAAAA', 'KEYBBBBB']);
  });

  it.each(['wrong-key', 'child', 'version', 'title', 'wrong-receipt', 'wrong-op', 'no-ack'])(
    'does not report a deletion on %s', async fault => {
      let reads = 0;
      let writes = 0;
      vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          writes++;
          return jsonResponse({
            ok: fault === 'no-ack' ? undefined : true,
            op: fault === 'wrong-op' ? 'trash_item' : 'erase_item',
            item_key: fault === 'wrong-receipt' ? 'OTHER001' : 'KEYAAAAA',
          });
        }
        reads++;
        return jsonResponse({
          key: fault === 'wrong-key' ? 'OTHER001' : 'KEYAAAAA',
          version: fault === 'version' && reads > 1 ? 5 : 4,
          data: { parentItem: fault === 'child' ? 'PARENT01' : undefined, itemType: 'journalArticle', title: fault === 'title' && reads > 1 ? 'B' : 'A' },
        });
      }));
      const preview = await handleToolCall('zotero_delete', { item_keys: ['KEYAAAAA'], mode: 'erase' });
      if (fault === 'wrong-key' || fault === 'child') {
        expect(preview.isError).toBe(true);
        expect(writes).toBe(0);
        return;
      }
      const { confirm_token, plan } = parsePreview(preview);
      expect(plan.items[0].version).toBe(4);
      const { result } = parsePreview(await handleToolCall('zotero_confirm', { confirm_token }));
      expect(result.status).toBe('failed');
      expect(result.summary.succeeded).toBe(0);
      expect(writes).toBe(['version', 'title'].includes(fault) ? 0 : 1);
    },
  );

  it('zotero_delete mode=erase warns about permanence and skips missing keys', async () => {
    const fetchStub = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      const method = init?.method || 'GET';
      if (u.pathname === '/api/users/0/items/GONE0001' && method === 'GET') {
        return new Response('Zotero resource not found', { status: 404 });
      }
      if (u.pathname === '/connector/zinspireWrite' && method === 'POST') {
        return jsonResponse({ ok: false, error: 'should not be called for missing key' }, 400);
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const preview = parsePreview(await handleToolCall('zotero_delete', { item_keys: ['GONE0001'], mode: 'erase' }));
    expect((preview.warnings as string[]).some(w => w.toLowerCase().includes('permanent'))).toBe(true);
    expect((preview.warnings as string[]).some(w => w.includes('not found'))).toBe(true);
    expect(preview.plan.missing_count).toBe(1);

    const confirmed = parsePreview(await handleToolCall('zotero_confirm', { confirm_token: preview.confirm_token }));
    expect(confirmed.result.summary).toEqual({ requested: 1, succeeded: 0, skipped: 1, failed: 0 });
  });
});

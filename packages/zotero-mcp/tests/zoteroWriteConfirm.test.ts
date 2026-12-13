import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { handleToolCall } from '../src/tools/index.js';

describe('zotero-mcp: write confirmation', () => {
  let originalZoteroBaseUrl: string | undefined;
  let originalFetch: typeof fetch | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    originalZoteroBaseUrl = process.env.ZOTERO_BASE_URL;
    originalFetch = globalThis.fetch;
    process.env.ZOTERO_BASE_URL = 'http://127.0.0.1:23119';
  });

  afterEach(() => {
    vi.unstubAllGlobals();

    if (originalFetch) {
      globalThis.fetch = originalFetch;
    }

    if (originalZoteroBaseUrl !== undefined) {
      process.env.ZOTERO_BASE_URL = originalZoteroBaseUrl;
    } else {
      delete process.env.ZOTERO_BASE_URL;
    }
  });

  it('zotero_add returns confirm_token and does not write during preview', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('fetch should not be called during zotero_add preview');
      }) as any
    );

    const preview = await handleToolCall('zotero_add', {
      source: { type: 'item', item: { itemType: 'journalArticle', title: 'Test Item' } },
      collection_keys: ['COLL1234'],
      tags: ['hep'],
      open_in_zotero: false,
    });
    expect(preview.isError).not.toBe(true);

    const previewPayload = JSON.parse(preview.content[0].text) as {
      status: string;
      confirm_token?: string;
    };
    expect(previewPayload.status).toBe('needs_confirm');
    expect(typeof previewPayload.confirm_token).toBe('string');

    const token = String(previewPayload.confirm_token);

    const fetchStub = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);

      if (u.pathname === '/api/users/0/items' && (init?.method || 'GET') === 'POST') {
        return new Response(JSON.stringify({ successful: { '0': { key: 'ITEM12345', version: 1 } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const confirmed = await handleToolCall('zotero_confirm', { confirm_token: token });
    expect(confirmed.isError).not.toBe(true);

    const confirmedPayload = JSON.parse(confirmed.content[0].text) as {
      status: string;
      tool: string;
      result: { status: string; item_key: string };
    };
    expect(confirmedPayload.status).toBe('executed');
    expect(confirmedPayload.tool).toBe('zotero_add');
    expect(confirmedPayload.result.status).toBe('created');
    expect(confirmedPayload.result.item_key).toBe('ITEM12345');

    const second = await handleToolCall('zotero_confirm', { confirm_token: token });
    expect(second.isError).toBe(true);
    const secondPayload = JSON.parse(second.content[0].text) as { error?: { code?: string } };
    expect(secondPayload.error?.code).toBe('INVALID_PARAMS');
  });
});


const article = (recid: string, key = 'TARGET72', version = 8) => ({
  key, version,
  data: {
    itemType: 'journalArticle', title: 'Paper ' + recid, DOI: '10.8000/dup',
    archive: 'INSPIRE', archiveLocation: recid,
  },
});

describe('zotero_add identity and version checks', () => {
  const target = article('72');
  const other = article('71', 'OTHER071');
  const request = {
    source: { type: 'item', item: target.data },
    collection_keys: ['COLL1234'],
    open_in_zotero: false,
  };
  const update = { ...request, dedupe: 'update_existing' };
  const preview = async (params = update) => JSON.parse((await handleToolCall('zotero_add', params)).content[0].text);
  const confirm = async (confirm_token: string) => JSON.parse((await handleToolCall('zotero_confirm', { confirm_token })).content[0].text);

  let candidates: (query: string) => unknown;
  let detail: unknown;
  let total: number | undefined;
  let queries: string[];
  let writes: Array<{ path: string; method: string; version: string | null; body: unknown }>;
  let putStatus: number;

  beforeEach(() => {
    queries = [];
    writes = [];
    candidates = () => [target];
    detail = target;
    total = undefined;
    putStatus = 200;
    vi.stubEnv('ZOTERO_BASE_URL', 'http://127.0.0.1:23119');
    vi.stubEnv('ZOTERO_CONFIRM_TTL_MS', '600000');
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const path = url.pathname;
      const method = init.method ?? 'GET';
      if (method === 'GET' && path === '/api/users/0/items') {
        const query = url.searchParams.get('q')!;
        queries.push(query);
        return Response.json(candidates(query), {
          headers: total === undefined ? {} : { 'Total-Results': String(total) },
        });
      }
      if (method === 'GET' && path === '/api/users/0/items/TARGET72') return Response.json(detail);
      if (method === 'GET') return new Response('not found', { status: 404 });
      const version = new Headers(init.headers).get('If-Unmodified-Since-Version');
      writes.push({ path, method, version, body: JSON.parse(String(init.body)) });
      if (method === 'PUT' && putStatus === 200) {
        const body = JSON.parse(String(init.body));
        detail = { ...body, version: body.version + 1 };
      }
      return Response.json({}, { status: putStatus });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([[other, target], [target, other], [target]])('matches every strong identifier independent of order (%#)', async (...rows) => {
    candidates = () => rows;
    const existing = JSON.parse((await handleToolCall('zotero_add', request)).content[0].text);
    expect(existing).toMatchObject({ status: 'existing', item_key: target.key });
    expect(queries).toEqual(['10.8000/dup', '72']);
    const p = await preview();
    expect(p.plan).toMatchObject({
      identifiers: { inspire_recid: '72' },
      target: { item_key: target.key, version: 8, identifiers: { inspire_recid: '72', doi: '10.8000/dup' } },
    });
    expect(writes).toEqual([]);
    candidates = () => [...rows].reverse();
    expect((await confirm(p.confirm_token)).result).toMatchObject({ status: 'updated', item_key: target.key });
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      path: '/api/users/0/items/TARGET72', method: 'PUT', version: '8',
      body: { key: target.key, version: 8, data: { ...target.data, collections: ['COLL1234'] } },
    });
  });

  it('collects distinct keys across DOI, arXiv and record number searches', async () => {
    const data = { ...target.data, extra: 'arXiv:2301.00001' };
    detail = { ...target, data };
    candidates = q => q === data.DOI ? [other] : q === '2301.00001' ? [detail] : [];
    const p = await preview({ ...update, source: { type: 'item', item: data } });
    expect(queries).toEqual([data.DOI, '2301.00001', '72']);
    expect(p.plan.target.item_key).toBe(target.key);
    candidates = q => q === '72' ? [detail, { ...target, data, key: 'DUPLICAT' }] : [detail];
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect(writes).toEqual([]);
  });

  it.each([
    ['contradictory only', [other]],
    ['two full matches', [target, article('72', 'OTHER072')]],
    ['one incomplete match', [article('')]],
    ['unresolved competitor', [target, article('', 'UNKNOWN1')]],
    ['unknown candidate', [{ key: 'INVALID1' }]],
    ['conflicting item metadata', [{ ...target, data: { ...target.data, extra: 'INSPIRE: 72\nINSPIRE: 71' } }]],
    ['invalid list', {}],
    ['full page without total', Array.from({ length: 20 }, () => target)],
    ['truncated list', [target], 2],
    ['empty truncated list', [], 1],
  ] as const)('does not issue a token for %s', async (_label, rows, count) => {
    candidates = () => rows;
    total = count;
    for (const dedupe of ['update_existing', 'return_existing']) {
      const p = await preview({ ...update, dedupe });
      expect(p.error).toBeDefined();
      expect(p.confirm_token).toBeUndefined();
    }
    expect(writes).toEqual([]);
  });

  it.each([
    ['new record number', article('71')],
    ['new version', article('72', 'TARGET72', 9)],
    ['new key', article('72', 'REPLACED')],
    ['missing version', { ...target, version: undefined }],
    ['conflicting nested key', { ...target, data: { ...target.data, key: 'OTHER071' } }],
    ['changed identifier outside the request', { ...target, data: { ...target.data, extra: 'arXiv:2301.00001' } }],
  ] as const)('checks item detail at both preview and confirm for %s', async (_label, changed) => {
    const p = await preview();
    expect(p.confirm_token).toBeTypeOf('string');
    detail = changed;
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect((await preview()).confirm_token).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('catches one key with inconsistent identity across searches', async () => {
    candidates = q => q === target.data.DOI ? [target] : [article('71')];
    expect((await preview()).error.message).toMatch(/changed/);
    expect(writes).toEqual([]);
  });

  it('retains existing tag types and preserves the target bibliographic fields', async () => {
    const tags = [{ tag: 'Imported', type: 1 }];
    const data = { ...target.data, title: 'Local title', tags };
    detail = { ...target, data };
    candidates = () => [detail];
    const p = JSON.parse((await handleToolCall('zotero_add', { ...update, tags: ['imported', 'new'] })).content[0].text);
    expect(p.plan.tags_added).toBe(1);
    expect((await confirm(p.confirm_token)).result.status).toBe('updated');
    expect(writes[0].body).toMatchObject({ data: { ...data, tags: [...tags, { tag: 'new' }] } });
  });

  it('does not select a DOI prefix and rejects loss of the final character after preview', async () => {
    const doi = '10.8100/test(72)';
    const full = { ...target, data: { ...target.data, DOI: doi } };
    const partial = { ...target, data: { ...target.data, DOI: doi.slice(0, -1) } };
    const input = { ...update, source: { type: 'item', item: full.data } };
    candidates = () => [partial];
    expect((await preview(input)).confirm_token).toBeUndefined(); // same record number, different DOI
    candidates = () => [full];
    detail = full;
    const p = await preview(input);
    expect(p.plan.target.identifiers.doi).toBe(doi);
    detail = partial;
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect(writes).toEqual([]);
  });

  it('does not merge two explicitly different arXiv revisions', async () => {
    const stored = { ...target, data: { ...target.data, extra: 'arXiv:2401.00001v1' } };
    candidates = () => [stored];
    detail = stored;
    const item = { ...target.data, extra: 'arXiv:2401.00001v2' };
    const p = await preview({ ...update, source: { type: 'item', item } });
    expect(p.error.code).toBe('INVALID_PARAMS');
    expect(p.confirm_token).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('requires another preview if a conflicting item appears or a match disappears', async () => {
    const p = await preview();
    const p2 = await preview();
    candidates = () => [other, target];
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    candidates = () => [];
    expect((await confirm(p2.confirm_token)).error.code).toBe('INVALID_PARAMS');
    candidates = () => [target];
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect(writes).toEqual([]);
  });

  it('never silently upgrades an approved creation to an update', async () => {
    candidates = () => [];
    const p = await preview();
    expect(p.plan.will).toBe('created');
    candidates = () => [target];
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect(writes).toEqual([]);
  });

  it.each([1, 2])('checks the %i matching item(s) after Connector save before writing a note', async count => {
    let saved = false;
    const notes: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/connector/getSelectedCollection') {
        return Response.json({ id: 'L1', targets: [{ id: 'L1', name: 'Library', level: 0 }] });
      }
      if (path === '/api/users/0/items' && init.method === 'GET') {
        return Response.json(saved ? [target, article('72', 'DUPLICAT')].slice(0, count) : []);
      }
      if (path === '/connector/saveItems') {
        saved = true;
        return new Response(null, { status: 204 });
      }
      if (path === '/api/users/0/items' && init.method === 'POST') {
        const [body] = JSON.parse(String(init.body));
        if (body.itemType === 'note') {
          notes.push(body.parentItem);
          return Response.json({ successful: { '0': { key: 'NOTE0001', data: body } }, failed: {} });
        }
        return new Response('Endpoint does not support method', { status: 400 });
      }
      return new Response('not found', { status: 404 });
    });
    const p = JSON.parse((await handleToolCall('zotero_add', {
      source: request.source, allow_library_root: true, note: 'Check this result',
    })).content[0].text);
    expect(saved).toBe(false);
    const result = await confirm(p.confirm_token);
    expect(saved).toBe(true);
    if (count === 1) {
      expect(result.result).toMatchObject({ item_key: target.key, status: 'created' });
      expect(notes).toEqual([target.key]);
    } else {
      expect(result.error.message).toMatch(/after Connector save/);
      expect(notes).toEqual([]);
    }
  });

  it.each(['same', 'library', 'library ID', 'collection', 'during fallback'])(
    'rechecks the previewed library root before Connector save (%s)', async scenario => {
      const targets = [
        { id: 'L1', name: 'Library', level: 0 }, { id: 'L1/C1', name: 'Folder', level: 1 },
        { id: 'L2', name: 'Library', level: 0 },
      ];
      let id = 'L1';
      let libraryID = 1;
      const effects: string[] = [];
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === '/connector/getSelectedCollection') return Response.json({ id, libraryID, targets });
        if (path === '/api/users/0/collections') return Response.json([{ key: 'COLL1234', data: { name: 'Folder' } }]);
        if (path === '/api/users/0/items' && init.method === 'GET') {
          return Response.json(effects.includes('save:L1') ? [target] : []);
        }
        if (path === '/api/users/0/items' && init.method === 'POST') {
          effects.push('rejected POST');
          if (scenario === 'during fallback') id = 'L2';
          return new Response('Endpoint does not support method', { status: 400 });
        }
        if (path === '/connector/saveItems') {
          effects.push('save:' + id);
          return new Response(null, { status: 204 });
        }
        throw new Error('Unexpected request');
      });
      const p = JSON.parse((await handleToolCall('zotero_add', {
        source: request.source, allow_library_root: true,
      })).content[0].text);
      expect(p.plan.selection).toMatchObject({ kind: 'library_root', target_id: id, library_id: libraryID });
      if (scenario === 'library') id = 'L2';
      if (scenario === 'library ID') libraryID = 2;
      if (scenario === 'collection') id = 'L1/C1';
      const c = await confirm(p.confirm_token);
      if (scenario === 'same') {
        expect(c.result.item_key).toEqual(target.key);
        expect(effects).toEqual(['rejected POST', 'save:L1']);
      } else {
        expect(c.error.message).toMatch(/preview again/i);
        expect(effects).toEqual(scenario === 'during fallback' ? ['rejected POST'] : []);
      }
    }
  );

  it.each(['user', 'group', 'unknown', 'wrong library ID'])(
    'does not infer a personal collection from an identical path (%s)', async scenario => {
      const saves: string[] = [];
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === '/connector/getSelectedCollection') {
          return Response.json({
            id: 'C7', libraryID: scenario === 'wrong library ID' ? 8 : 7,
            targets: [
              { id: 'L7', name: 'Library', level: 0, libraryType: scenario === 'unknown' ? undefined : scenario === 'group' ? 'group' : 'user' },
              { id: 'C7', name: 'Folder', level: 1 },
            ],
          });
        }
        if (path === '/api/users/0/collections') {
          return Response.json([{ key: 'COLL1234', library: { type: 'user' }, data: { name: 'Folder' } }]);
        }
        if (path === '/api/users/0/items' && init.method === 'GET') return Response.json(saves.length ? [target] : []);
        if (path === '/api/users/0/items' && init.method === 'POST') return new Response('unsupported', { status: 400 });
        if (path === '/connector/saveItems') {
          saves.push('save');
          return new Response(null, { status: 204 });
        }
        throw new Error('Unexpected request');
      });
      const p = await preview();
      const c = await confirm(p.confirm_token);
      if (scenario === 'user') {
        expect(c.result.item_key).toBe(target.key);
        expect(saves).toEqual(['save']);
      } else {
        expect(c.error.message).toMatch(/personal Zotero library/);
        expect(saves).toEqual([]);
      }
    }
  );

  it('consumes an expired token without any write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const p = await preview();
    expect(p.confirm_token).toBeTypeOf('string');
    vi.setSystemTime(new Date(p.expires_at));
    expect((await confirm(p.confirm_token)).error.code).toBe('INVALID_PARAMS');
    expect(writes).toEqual([]);
  });

  it('never retries a rejected version or writes the pending note', async () => {
    const p = JSON.parse((await handleToolCall('zotero_add', { ...update, note: 'Note' })).content[0].text);
    putStatus = 412;
    expect((await confirm(p.confirm_token)).error.message).toMatch(/preview again/i);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: 'PUT', version: '8' });
  });
});

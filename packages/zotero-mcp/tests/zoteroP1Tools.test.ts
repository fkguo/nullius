import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { handleToolCall } from '../src/tools/index.js';

describe('zotero-mcp: zotero_local(list_collection_paths)', () => {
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

  it('returns key → path mapping', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/collections') {
        return new Response(
          JSON.stringify([
            { key: 'PARENT1', data: { name: 'Physics' } },
            { key: 'CHILD1', data: { name: 'HEP', parentCollection: 'PARENT1' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_local', { mode: 'list_collection_paths', query: 'physics', match: 'contains' });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as {
      collection_paths: Array<{ collection_key: string; path: string }>;
      summary: { returned: number; total: number };
    };
    expect(payload.summary.total).toBe(2);
    expect(payload.summary.returned).toBe(2);
    expect(payload.collection_paths.map(p => p.path)).toEqual(['Physics', 'Physics / HEP']);
  });
});

describe('zotero_find_items attachment membership', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('does not request children for an inconsistent parent identifier', async () => {
    vi.stubEnv('ZOTERO_BASE_URL', 'http://127.0.0.1:23119');
    const fetchStub = vi.fn(async () => Response.json([{
      key: 'ITEM1234', data: { key: 'OTHER', itemType: 'journalArticle', DOI: '10.9999/sample' },
    }]));
    vi.stubGlobal('fetch', fetchStub);
    const res = await handleToolCall('zotero_find_items', {
      identifiers: { doi: '10.9999/sample' }, include_attachments: true,
    });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.message).toMatch(/item key/);
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it.each([{ item_key: 'ITEM1234' }, { doi: '10.9999/sample' }])(
    'validates the whole child list when searching by %o', async identifiers => {
      vi.stubEnv('ZOTERO_BASE_URL', 'http://127.0.0.1:23119');
      const item = { key: 'ITEM1234', data: { itemType: 'journalArticle', DOI: '10.9999/sample' } };
      const child = { key: 'FILE5678', data: { parentItem: item.key, itemType: 'attachment' } };
      const note = { key: 'NOTE0001', data: { itemType: 'note' } };
      const find = (include_attachments: boolean) =>
        handleToolCall('zotero_find_items', { identifiers, include_attachments });

      for (const [children, reported, valid] of [
        [[child, note], '2', true],
        [[child], '2', false],
        [[child, child], '2', false],
        [[{ ...child, data: { ...child.data, parentItem: 'OTHER' } }], '1', false],
      ] as const) {
        const fetchStub = vi.fn(async (input: unknown) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/items')) return Response.json([item]);
          if (url.pathname.endsWith('/items/ITEM1234')) return Response.json(item);
          if (url.pathname.endsWith('/items/ITEM1234/children')) {
            return Response.json(children, { headers: { 'Total-Results': reported } });
          }
          throw Error('Unexpected request ' + url);
        });
        vi.stubGlobal('fetch', fetchStub);
        const onlyItems = await find(false);
        expect(onlyItems.isError).not.toBe(true);
        expect(JSON.parse(onlyItems.content[0].text).items[0]).not.toHaveProperty('attachment_keys');
        expect(fetchStub).toHaveBeenCalledOnce();
        const res = await find(true);
        expect(fetchStub).toHaveBeenCalledTimes(3);
        if (valid) {
          expect(JSON.parse(res.content[0].text).items[0].attachment_keys).toEqual([child.key]);
        } else {
          expect(res.isError).toBe(true);
          expect(JSON.parse(res.content[0].text).error.code).toBe('UPSTREAM_ERROR');
        }
      }
    },
  );
});

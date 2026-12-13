import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { extractZoteroItemIdentifiers, normalizeZoteroArxivId, normalizeZoteroDoi, normalizeZoteroInspireRecid } from '../src/shared/zotero/identifiers.js';
import { handleToolCall } from '../src/tools/index.js';

describe('zotero-mcp: read tools (tags/export)', () => {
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

  it('zotero_local(list_tags) returns summarized tags', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/tags') {
        return new Response(JSON.stringify([{ tag: 'hep', type: 0, numItems: 2 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_local', { mode: 'list_tags' });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as { tags?: Array<{ tag: string }>; summary?: { returned: number } };
    expect(payload.tags?.[0]?.tag).toBe('hep');
    expect(payload.summary?.returned).toBe(1);
  });

  it('zotero_export_items returns export content (truncation aware)', async () => {
    const raw = '@article{key, title={Test}}\\n' + 'x'.repeat(2500);
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/items') {
        return new Response(raw, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_export_items', {
      scope: { kind: 'item_keys', item_keys: ['ITEM12345'] },
      format: 'bibtex',
      max_chars: 1000,
    });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as { format: string; truncated: boolean; content: string; total_chars: number };
    expect(payload.format).toBe('bibtex');
    expect(payload.total_chars).toBeGreaterThan(1000);
    expect(payload.truncated).toBe(true);
    expect(payload.content.length).toBe(1000);
  });

  it('zotero_search_items returns summarized items', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/items/top') {
        expect(u.searchParams.get('q')).toBe('higgs');
        expect(u.searchParams.get('qmode')).toBe('everything');
        expect(u.searchParams.get('tag')).toBe('hep');
        expect(u.searchParams.get('itemType')).toBe('journalArticle');
        expect(u.searchParams.get('includeTrashed')).toBe('1');
        expect(u.searchParams.get('sort')).toBe('dateModified');
        expect(u.searchParams.get('direction')).toBe('desc');
        expect(u.searchParams.get('limit')).toBe('2');
        expect(u.searchParams.get('start')).toBe('5');

        return new Response(
          JSON.stringify([
            {
              key: 'ITEM1',
              data: {
                itemType: 'journalArticle',
                title: 'Higgs boson',
                creators: [{ creatorType: 'author', firstName: 'A', lastName: 'Smith' }],
                date: '2012',
                DOI: '10.1234/abcd',
                publicationTitle: 'PRL',
              },
            },
            {
              key: 'ITEM2',
              data: {
                itemType: 'preprint',
                title: 'Search',
                creators: [{ creatorType: 'author', name: 'Doe' }],
                date: '2010-01-01',
                extra: 'arXiv:1234.5678\nINSPIRE: 123456\n',
              },
            },
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'Total-Results': '100' },
          }
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_search_items', {
      q: 'higgs',
      qmode: 'everything',
      tag: 'hep',
      item_type: 'journalArticle',
      include_trashed: true,
      sort: 'dateModified',
      direction: 'desc',
      limit: 2,
      start: 5,
    });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as {
      items?: Array<{ item_key: string; identifiers?: { doi?: string; arxiv_id?: string; inspire_recid?: string }; select_uri?: string }>;
      summary?: { returned: number; total_results_header?: number };
    };
    expect(payload.summary?.returned).toBe(2);
    expect(payload.summary?.total_results_header).toBe(100);

    expect(payload.items?.[0]?.item_key).toBe('ITEM1');
    expect((payload.items?.[0] as any)?.item_type).toBe('journalArticle');
    expect(payload.items?.[0]?.identifiers?.doi).toBe('10.1234/abcd');
    expect(payload.items?.[0]?.select_uri).toBe('zotero://select/library/items/ITEM1');

    expect(payload.items?.[1]?.item_key).toBe('ITEM2');
    expect((payload.items?.[1] as any)?.item_type).toBe('preprint');
    expect(payload.items?.[1]?.identifiers?.arxiv_id).toBe('1234.5678');
    expect(payload.items?.[1]?.identifiers?.inspire_recid).toBe('123456');
  });

  it('zotero_find_items can scope candidate search to a collection', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/collections/COLL1/items') {
        expect(u.searchParams.get('q')).toBe('10.1234/abcd');
        expect(u.searchParams.get('itemType')).toBe('-attachment');
        expect(u.searchParams.get('limit')).toBe('2');
        expect(u.searchParams.get('start')).toBe('0');

        return new Response(
          JSON.stringify([
            { key: 'ITEM1', data: { itemType: 'journalArticle', title: 'T1', DOI: '10.1234/abcd' } },
            { key: 'ITEM2', data: { itemType: 'journalArticle', title: 'T2', DOI: '10.9999/nope' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json', 'Total-Results': '10' } }
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_find_items', {
      collection_key: 'COLL1',
      identifiers: { doi: '10.1234/abcd' },
      limit: 2,
      match: 'exact',
    });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as {
      query?: { collection_key?: string };
      items?: Array<{ item_key: string }>;
      summary?: { matched: number; scanned?: number; total_results_header?: number };
    };
    expect(payload.query?.collection_key).toBe('COLL1');
    expect(payload.items?.map(m => m.item_key)).toEqual(['ITEM1']);
    expect((payload.items?.[0] as any)?.item_type).toBe('journalArticle');
    expect(payload.summary?.matched).toBe(1);
    expect(payload.summary?.scanned).toBe(2);
    expect(payload.summary?.total_results_header).toBe(10);
  });

  it('zotero_find_items rejects item_key outside scoped collection', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/items/ITEM1') {
        return new Response(JSON.stringify({ key: 'ITEM1', data: { itemType: 'journalArticle', title: 'T1', collections: ['COLL2'] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_find_items', {
      collection_key: 'COLL1',
      identifiers: { item_key: 'ITEM1' },
      match: 'exact',
    });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as {
      items?: Array<{ item_key: string }>;
      summary?: { matched: number; scanned?: number };
    };
    expect(payload.items?.length).toBe(0);
    expect(payload.summary?.matched).toBe(0);
    expect(payload.summary?.scanned).toBe(1);
  });

  it('zotero_find_items can include descendant collections', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);

      if (u.pathname === '/api/users/0/collections') {
        return new Response(
          JSON.stringify([
            { key: 'PARENT1', data: { name: 'Root' } },
            { key: 'CHILD1', data: { name: 'Child', parentCollection: 'PARENT1' } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (u.pathname === '/api/users/0/collections/PARENT1/items') {
        expect(u.searchParams.get('q')).toBe('10.1234/abcd');
        return new Response(JSON.stringify([{ key: 'MISS1', data: { itemType: 'journalArticle', title: 'X', DOI: '10.9999/nope' } }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (u.pathname === '/api/users/0/collections/CHILD1/items') {
        expect(u.searchParams.get('q')).toBe('10.1234/abcd');
        return new Response(JSON.stringify([{ key: 'HIT1', data: { itemType: 'journalArticle', title: 'Hit', DOI: '10.1234/abcd' } }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_find_items', {
      collection_key: 'PARENT1',
      include_children: true,
      identifiers: { doi: '10.1234/abcd' },
      limit: 5,
      match: 'exact',
    });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as {
      query?: { collection_key?: string; include_children?: boolean };
      items?: Array<{ item_key: string }>;
      summary?: { matched: number };
    };
    expect(payload.query?.collection_key).toBe('PARENT1');
    expect(payload.query?.include_children).toBe(true);
    expect(payload.items?.map(m => m.item_key)).toEqual(['HIT1']);
    expect(payload.summary?.matched).toBe(1);
  });
});

describe('Zotero INSPIRE numbers', () => {
  const extract = (archiveLocation: string, extra: string) =>
    extractZoteroItemIdentifiers({ key: '123ABCDE', data: { archive: 'INSPIRE', archiveLocation, extra } });
  it('rejects conflicting archive/extra and never truncates a malformed identifier', () => {
    expect(extract('001', 'INSPIRE: 2').inspire_recid).toBeUndefined();
    for (const id of ['00', '0', '1.4', '-2', '2e4', '123broken']) {
      expect(extract(id, 'INSPIRE: ' + id).inspire_recid).toBeUndefined();
    }
    expect(extract('00', 'INSPIRE: 0009007199254740993;').inspire_recid).toBe('9007199254740993');
    expect(normalizeZoteroInspireRecid(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
  });
});

describe('Complete Zotero identifiers', () => {
  const ids = (data: Record<string, unknown>) => extractZoteroItemIdentifiers({ key: 'ITEM1234', data });

  it.each([
    '10.8100/one(72)', '10.8100/one(72', '10.8100/one+', '10.8100/one-', '10.8100/one;',
    '10.8100/one&two', '10.8100/one?two#3', '10.8100.1/(SICI)1234<44::AID>A;2-X',
  ])('preserves the full DOI %s', doi => {
    expect(normalizeZoteroDoi(doi)).toBe(doi);
    expect(normalizeZoteroDoi('doi: ' + doi)).toBe(doi);
    const url = 'https://dx.doi.org/' + encodeURIComponent(doi) + '?view=full#section';
    expect(normalizeZoteroDoi(url)).toBe(doi);
    expect(ids({ DOI: doi, url, extra: 'DOI: ' + doi.toLowerCase() })).toMatchObject({ doi, warnings: [] });
  });

  it('distinguishes a labeled field from an incidental citation', () => {
    const text = 'See 10.8100/other and arXiv:2301.00001';
    expect(normalizeZoteroDoi(text)).toBeUndefined();
    expect(normalizeZoteroDoi('https://doi.org/10.8100/invalid%')).toBeUndefined();
    expect(ids({ extra: text, publicationTitle: 'Volume 2201.33333' })).toEqual({ zotero_item_key: 'ITEM1234', warnings: [] });
    expect(ids({ extra: 'DOI: 10.8100/direct\n' + text })).toMatchObject({ doi: '10.8100/direct', warnings: [] });
    expect(ids({ DOI: '10.8100/ok', archive: 'INSPIRE', archiveLocation: '000' })).toMatchObject({ doi: '10.8100/ok' });
    expect(ids({ DOI: '10.8100/ok', archive: 'INSPIRE', archiveLocation: '000' }).conflicts).toBeUndefined();
  });

  it('checks complete arXiv IDs and only strips URL syntax in recognized links', () => {
    expect(normalizeZoteroArxivId('https://arxiv.org/pdf/math.GT/0306083v2.pdf#p3')).toBe('math.GT/0306083v2');
    expect(normalizeZoteroArxivId('arXiv: hep-ph/9701234V2')).toBe('hep-ph/9701234v2');
    for (const malformed of ['2401.00001v0', '2401.00001-copy', '2401.00001v1.5', 'path/2401.00001',
      'https://arxiv.org/abs/../2401.00001', 'https://notarxiv.org/abs/2401.00001', 'hep-th/9701234-no']) {
      expect(normalizeZoteroArxivId(malformed)).toBeUndefined();
    }
    expect(ids({ extra: 'arXiv:2401.00001v2 [hep-ph]', url: 'https://arxiv.org/abs/2401.00001' }))
      .toMatchObject({ arxiv_id: '2401.00001v2', warnings: [] });
  });

  it.each([
    ['doi', { DOI: '10.8100/a', doi: '10.8100/a+' }],
    ['doi', { DOI: '10.8100/a', url: 'https://doi.org/10.8100/b' }],
    ['doi', { extra: 'DOI: 10.8100/a\nDOI: 10.8100/b\nDOI: 10.8100/a' }],
    ['arxiv_id', { archive: 'arXiv', archiveLocation: '2401.00001', extra: 'arXiv:2401.00002' }],
    ['arxiv_id', { extra: 'arXiv:2401.00001v1; _eprint:2401.00001v2' }],
    ['inspire_recid', { archive: 'INSPIRE', archiveLocation: '72', extra: 'INSPIRE:71' }],
    ['inspire_recid', { extra: 'INSPIRE:72; INSPIRE:71' }],
  ] as const)('reports %s conflicts without selecting the first field', (field, fields) => {
    const parsed = ids(fields);
    expect(parsed.conflicts).toEqual([field]);
    expect(parsed[field]).toBeUndefined();
    expect(parsed.warnings.join(' ')).toMatch(/conflicting/i);
  });

  it('returns unresolved conflicts for inspection and excludes them from exact matches', async () => {
    const row = { key: 'ITEM1234', data: { DOI: '10.1234/x', extra: 'INSPIRE: 1\nINSPIRE: 2' } };
    vi.stubGlobal('fetch', async () => Response.json([row]));
    try {
      const search = await handleToolCall('zotero_search_items', { q: 'x' });
      expect(JSON.parse(search.content[0].text).items[0].conflicts).toEqual(['inspire_recid']);
      const exact = await handleToolCall('zotero_find_items', { identifiers: { doi: row.data.DOI } });
      expect(JSON.parse(exact.content[0].text).items).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

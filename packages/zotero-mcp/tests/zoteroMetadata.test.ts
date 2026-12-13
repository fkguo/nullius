import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleToolCall } from '../src/tools/index.js';
import { consumeConfirmAction } from '../src/zotero/confirm.js';

const journal = {
  journal_title: 'Journal', journal_volume: '17', journal_issue: '6', year: 2024,
  page_start: '10', page_end: '20',
};

describe('Zotero bibliographic metadata', () => {
  let metadata: Record<string, unknown>;
  let crossref: Record<string, unknown> | undefined;
  let reads: string[];
  let writes: string[];

  beforeEach(() => {
    metadata = {
      control_number: 72, titles: [{ title: 'Test' }],
      earliest_date: '2021-07-08', publication_info: [journal],
    };
    crossref = undefined;
    reads = [];
    writes = [];
    vi.stubEnv('ZOTERO_BASE_URL', 'http://127.0.0.1:23119');
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const u = new URL(input);
      if ((init?.method ?? 'GET') !== 'GET') {
        writes.push(input);
        throw new Error('Unexpected write during preview');
      }
      reads.push(u.pathname + u.search);
      if (u.pathname === '/api/users/0/items') return Response.json([]);
      if (u.hostname === 'api.crossref.org') return Response.json({ message: crossref });
      return crossref ? new Response('not found', { status: 404 }) : Response.json({ metadata });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    expect(writes).toEqual([]);
  });

  async function preview(source: Record<string, string> = { type: 'inspire', recid: '72' }) {
    const r = await handleToolCall('zotero_add', { source, collection_keys: ['COLL1234'] });
    return JSON.parse(r.content[0].text);
  }

  function prepared(token: string) {
    const { action } = consumeConfirmAction(token);
    if (action.kind !== 'zotero_add_v1') throw new Error('Expected an add preview');
    return action.payload.params.prepared_item;
  }

  it.each(['2021-07-08', '2024'])('keeps the journal year separate from earliest date %s', async earliest => {
    metadata.earliest_date = earliest;
    metadata.publication_info = [{ year: 2020 }, journal, journal];
    const p = await preview();
    const expected = {
      itemType: 'journalArticle', publicationTitle: 'Journal', volume: '17',
      issue: '6', pages: '10-20', date: '2024',
    };
    expect(p.plan.earliest_date).toBe(earliest);
    expect(p.plan.item_preview).toMatchObject(expected);
    expect(prepared(p.confirm_token)).toMatchObject({ earliest_date: earliest, data: expected });
  });

  it('does not borrow the preprint year or an unrelated publication year', async () => {
    metadata.publication_info = [{ ...journal, year: undefined }, { year: 2022 }];
    const p = await preview();
    expect(p.plan.item_preview).toMatchObject({ itemType: 'journalArticle', publicationTitle: 'Journal' });
    expect(p.plan.item_preview.date).toBeUndefined();
    expect(prepared(p.confirm_token).data.date).toBeUndefined();
    expect(p.warnings.join(' ')).toMatch(/year unavailable/);
  });

  it('uses the earliest year for a preprint', async () => {
    metadata.publication_info = [];
    metadata.arxiv_eprints = [{ value: '2107.00001' }];
    const p = await preview();
    expect(prepared(p.confirm_token).data).toMatchObject({ itemType: 'preprint', date: '2021' });
  });

  it('exposes the publication choices without an actionable token', async () => {
    metadata.publication_info = [journal, { ...journal, year: 2025 }];
    const p = await preview();
    expect(p.error.data.publications.map((r: { year: number }) => r.year)).toEqual([2024, 2025]);
    expect(p.error.data.earliest_date).toBe('2021-07-08');
    expect(p.confirm_token).toBeUndefined();
  });

  it.each([3, 199, 200, 201, 1000])('retains all %i authors in order, limiting the preview only', async count => {
    const names = Array.from({ length: count }, (_, i) => 'Family' + i);
    metadata.authors = names.map(last => ({ full_name: last + ', First' }));
    const p = await preview();
    expect(p.plan.item_preview.creators).toHaveLength(Math.min(10, count));
    expect(p.plan.item_preview.creator_count).toBe(count);
    expect(p.plan.item_preview.creators_truncated).toBe(count > 10);
    const creators = prepared(p.confirm_token).data.creators;
    expect(creators).toEqual(names.map(lastName => ({ lastName, firstName: 'First', creatorType: 'author' })));
  });

  it('also preserves the full creator list and journal year on Crossref fallback', async () => {
    crossref = {
      DOI: '10.8000/test', type: 'journal-article', 'container-title': ['Journal'], 'published-print': { 'date-parts': [[2024]] },
      author: Array.from({ length: 201 }, (_, i) => ({ family: 'Family' + i, given: 'First' })),
    };
    const p = await preview({ type: 'doi', doi: '10.8000/test' });
    expect(p.plan.item_preview).toMatchObject({ date: '2024', creator_count: 201 });
    const creators = prepared(p.confirm_token).data.creators as unknown[];
    expect(creators).toHaveLength(201);
    expect(creators.at(-1)).toMatchObject({ lastName: 'Family200' });
  });

  it('keeps multiword family names and literal organization names in provider order', async () => {
    crossref = {
      DOI: '10.8000/test', type: 'journal-article', 'container-title': ['Journal'],
      author: [
        { given: 'Ana', family: 'de Silva' },
        { name: 'Research Centre, Theory Division' },
        { family: 'van der Meer' },
        { name: 'International Study Group' },
      ],
    };
    const p = await preview({ type: 'doi', doi: '10.8000/test' });
    const creators = [
      { creatorType: 'author', firstName: 'Ana', lastName: 'de Silva' },
      { creatorType: 'author', name: 'Research Centre, Theory Division' },
      { creatorType: 'author', firstName: '', lastName: 'van der Meer' },
      { creatorType: 'author', name: 'International Study Group' },
    ];
    expect(p.plan.item_preview.creators).toEqual(creators);
    expect(p.plan.item_preview.author_count).toBe(4);
    expect(prepared(p.confirm_token).data.creators).toEqual(creators);
  });

  it.each(['book-chapter', 'proceedings-article', 'posted-content', undefined])(
    'requires an explicit item for unsupported or unclear Crossref type %s', async type => {
      crossref = { DOI: '10.8000/test', type, 'container-title': ['Collected Works'] };
      const p = await preview({ type: 'doi', doi: '10.8000/test' });
      expect(p.error?.code).toBe('INVALID_PARAMS');
      expect(p.error.message).toContain('source.type=item');
      expect(p.confirm_token).toBeUndefined();
      expect(reads.some(url => url.startsWith('/api/users'))).toBe(false);
    },
  );

  it('uses the explicit Crossref type even with a missing journal or a preprint server name', async () => {
    const source = { type: 'doi', doi: '10.8000/test' };
    crossref = { DOI: source.doi, type: 'journal-article', issued: { 'date-parts': [[2024]] } };
    expect(prepared((await preview(source)).confirm_token).data).toMatchObject({ itemType: 'journalArticle', date: '2024' });
    crossref = { DOI: source.doi, type: 'posted-content', subtype: 'preprint', 'container-title': ['Server'] };
    const record = prepared((await preview(source)).confirm_token).data;
    expect(record.itemType).toBe('preprint');
    expect(record.publicationTitle).toBeUndefined();
  });

  it.each([
    { document_type: ['thesis'] },
    { document_type: ['conference paper'], publication_info: [], arxiv_eprints: [{ value: '2107.00001' }] },
    { publication_info: [] },
  ])('stops before guessing an INSPIRE item type from %j', async fields => {
    Object.assign(metadata, fields);
    const p = await preview();
    expect(p.error?.code).toBe('INVALID_PARAMS');
    expect(p.error.message).toContain('source.type=item');
    expect(p.confirm_token).toBeUndefined();
  });

  it('shows collaboration-only attribution without inventing a byline', async () => {
    metadata.collaborations = [{ value: 'Fixture Collaboration' }];
    const p = await preview();
    expect(p.warnings.join(' ')).toContain('Fixture Collaboration');
    expect(p.plan.item_preview.author_count).toBe(0);
    expect(prepared(p.confirm_token).data.creators).toEqual([]);
  });

  it('reports total creators and authors independently of the ten-name preview in search and find', async () => {
    const creators = Array.from({ length: 12 }, (_, i) => ({
      creatorType: i === 0 ? 'editor' : 'author', name: 'Name ' + i,
    }));
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') !== 'GET') writes.push(input);
      return Response.json([{ key: 'ITEM1234', data: { creators, itemType: 'journalArticle', DOI: '10.8000/test' } }]);
    });
    for (const [tool, args] of [
      ['zotero_search_items', { q: 'Name' }],
      ['zotero_find_items', { identifiers: { doi: '10.8000/test' } }],
    ] as const) {
      const r = await handleToolCall(tool, args);
      const [item] = JSON.parse(r.content[0].text).items;
      expect(item.creators).toEqual(creators.slice(0, 10));
      expect(item).toMatchObject({ creator_count: 12, author_count: 11, creators_truncated: true });
    }
  });

  it('stops before confirmation on oversized or incomplete creator data', async () => {
    metadata.authors = Array.from({ length: 2000 }, () => ({ full_name: '姓'.repeat(30) }));
    const p = await preview();
    expect(p.error.data.creator_count).toBe(2000);
    expect(p.error.data.bytes).toBeGreaterThan(200000);
    expect(p.confirm_token).toBeUndefined();
    metadata.authors = [{ full_name: 'Smith' }, {}];
    expect((await preview()).error.data.named_authors).toBe(1);
    metadata.authors = [{ full_name: 'Smith' }];
    metadata.author_count = 2;
    expect((await preview()).error.data.author_count).toBe(2);
  });

  it('normalizes without numeric conversion and rejects zero before any search', async () => {
    for (const recid of ['0', '000', '-1', '12.7']) {
      expect((await preview({ type: 'inspire', recid })).error.code).toBe('INVALID_PARAMS');
      for (const match of ['exact', 'fuzzy']) {
        expect((await handleToolCall('zotero_find_items', { identifiers: { inspire_recid: recid }, match })).isError).toBe(true);
      }
    }
    expect(reads).toEqual([]);
    const large = '9'.repeat(520);
    metadata.control_number = large;
    const p = await preview({ type: 'inspire', recid: '000' + large });
    expect(p.plan.identifiers.inspire_recid).toBe(large);
    expect(prepared(p.confirm_token).data.archiveLocation).toBe(large);
    expect(reads[0]).toMatch(new RegExp('/literature/' + large + '$'));
    const found = await handleToolCall('zotero_find_items', { identifiers: { inspire_recid: '00' + large } });
    expect(found.isError).not.toBe(true);
    expect(reads.at(-1)).toContain('q=' + large);
  });

  it.each([0, '000', 73, Number.MAX_SAFE_INTEGER + 1])('refuses mismatched or invalid provider record %s', async recid => {
    metadata.control_number = recid;
    const p = await preview();
    expect(p.error.code).toBe('INVALID_PARAMS');
    expect(p.confirm_token).toBeUndefined();
    expect(reads).toHaveLength(1);
  });

  it('keeps a DOI suffix in lookup, preview, URL and confirmation data', async () => {
    const doi = '10.8100/' + 'a'.repeat(520) + '(72)+#end';
    metadata.dois = [{ value: doi }];
    const p = await preview({ type: 'doi', doi: 'https://doi.org/' + encodeURIComponent(doi) });
    expect(decodeURIComponent(reads[0])).toMatch('/doi/' + doi);
    expect(p.plan.identifiers.doi).toBe(doi);
    expect(p.plan.item_preview.DOI).toBe(doi);
    const data = prepared(p.confirm_token).data;
    expect(data.DOI).toBe(doi);
    expect(data.url).toContain('%23end');
  });

  it('rejects mismatching, invalid and multiple provider identifiers before local deduplication', async () => {
    for (const values of [['10.8100/test(72'], ['10.8100/test(72)', '10.8100/test2'], ['see 10.8100/test(72)']]) {
      metadata.dois = values.map(value => ({ value }));
      const p = await preview({ type: 'doi', doi: '10.8100/test(72)' });
      expect(p.error.code).toBe('INVALID_PARAMS');
      expect(p.confirm_token).toBeUndefined();
    }
    metadata.dois = [];
    for (const values of [['2401.00001v2'], ['2401.00001v1', '2401.00002'], ['2401.00001v1-pdf']]) {
      metadata.arxiv_eprints = values.map(value => ({ value }));
      const p = await preview({ type: 'arxiv', arxiv_id: '2401.00001v1' });
      expect(p.error.code).toBe('INVALID_PARAMS');
      expect(p.confirm_token).toBeUndefined();
    }
    expect(reads.filter(path => path.startsWith('/api/users'))).toEqual([]);
  });

  it('preserves an explicit revision when the provider identifies only the work', async () => {
    metadata.arxiv_eprints = [{ value: '2401.00001', categories: ['hep-ph'] }];
    const p = await preview({ type: 'arxiv', arxiv_id: '2401.00001v2' });
    expect(p.plan.identifiers.arxiv_id).toBe('2401.00001v2');
    expect(prepared(p.confirm_token).data.extra).toBe('arXiv:2401.00001v2 [hep-ph]');
  });

});

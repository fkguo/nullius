import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function makeListResponse(items: Array<{ id: string; [k: string]: unknown }>) {
  return {
    results: items,
    meta: { count: items.length, page: 1, per_page: 25, next_cursor: null },
  };
}

describe('handleBatch entity routing', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
    vi.resetModules();
  });

  afterEach(() => {
    fetchSpy.mockReset();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('routes Work IDs (W...) to /works endpoint', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(makeListResponse([{ id: 'https://openalex.org/W123' }])), {
        status: 200,
      }),
    );

    const { handleBatch } = await import('../api/client.js');
    const result = await handleBatch({ ids: ['W123'] });

    const calledUrl = fetchSpy.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('/works?');
    expect(result.results[0]?.status).toBe('found');
  });

  it('routes Author IDs (A...) to /authors endpoint', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(makeListResponse([{ id: 'https://openalex.org/A456' }])), {
        status: 200,
      }),
    );

    const { handleBatch } = await import('../api/client.js');
    const result = await handleBatch({ ids: ['A456'] });

    const calledUrl = fetchSpy.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('/authors?');
    expect(result.results[0]?.status).toBe('found');
  });

  it('issues separate requests for mixed W and A IDs', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeListResponse([{ id: 'https://openalex.org/W123' }])), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeListResponse([{ id: 'https://openalex.org/A456' }])), {
          status: 200,
        }),
      );

    const { handleBatch } = await import('../api/client.js');
    const result = await handleBatch({ ids: ['W123', 'A456'] });

    const calledUrls = fetchSpy.mock.calls.map(c => c[0] as string);
    expect(calledUrls.some(u => u.includes('/works?'))).toBe(true);
    expect(calledUrls.some(u => u.includes('/authors?'))).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.results.every(r => r.status === 'found')).toBe(true);
  });

  it('does not match W1 to W10 or W100 — exact path-segment comparison', async () => {
    // Response contains W10 and W100 but NOT W1 — the mismatch cannot establish absence
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify(
          makeListResponse([
            { id: 'https://openalex.org/W10' },
            { id: 'https://openalex.org/W100' },
          ]),
        ),
        { status: 200 },
      ),
    );

    const { handleBatch } = await import('../api/client.js');
    const result = await handleBatch({ ids: ['W1'] });

    expect(result.results[0]?.status).toBe('error');
  });

  it('distinguishes clean partial results from foreign or malformed records', async () => {
    const { handleBatch } = await import('../api/client.js');
    for (const id of [undefined, 'A8', 'https://elsewhere.test/W8', 'W80']) {
      const rows = id === undefined ? [{ id: 'W7' }] : [{ id: 'W7' }, { id }];
      fetchSpy.mockResolvedValueOnce(Response.json(makeListResponse(rows)));
      const batch = await handleBatch({ ids: ['W7', 'W8'] });
      expect(batch.results.map(row => row.status)).toEqual(['found', id === undefined ? 'not_found' : 'error']);
    }
  });

  it('correctly finds W1 when W10 and W100 are also in the response', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify(
          makeListResponse([
            { id: 'https://openalex.org/W10' },
            { id: 'https://openalex.org/W1' },
            { id: 'https://openalex.org/W100' },
          ]),
        ),
        { status: 200 },
      ),
    );

    const { handleBatch } = await import('../api/client.js');
    const result = await handleBatch({ ids: ['W1'] });

    expect(result.results[0]?.status).toBe('found');
  });
});

describe('identity checks on the wire', () => {
  const fetchSpy = vi.fn();
  const orcid = '0000-0001-2345-6789';
  const author = { id: 'https://openalex.org/A77', orcid: `https://orcid.org/${orcid}` };

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
    vi.resetModules();
  });

  afterEach(() => {
    fetchSpy.mockReset();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('adds the filter field once and requests the evidence for each ID', async () => {
    const { handleGet } = await import('../api/client.js');
    for (const [ids, entity, filter, field, record] of [
      [[orcid, `orcid:${orcid}`, author.orcid], 'authors', `orcid:${orcid}`, 'orcid', author],
      [['04a9tmd77', 'ror:04a9tmd77', 'https://ror.org/04a9tmd77'], 'institutions',
        'ror:04a9tmd77', 'ror', { id: 'I3', ror: 'https://ror.org/04a9tmd77' }],
      [['1234-567X', 'issn:1234-567x'], 'sources', 'issn:1234-567X', 'issn',
        { id: 'S2', issn: ['0000-0001', '1234-567X'] }],
      [['pmid:12345678', '12345678'], 'works', 'ids.pmid:12345678', 'ids',
        { id: 'W707', ids: { pmid: 'https://pubmed.ncbi.nlm.nih.gov/12345678/' } }],
      [['10.1234/abc', 'https://doi.org/10.1234/abc?ref=x#p2', 'http://dx.doi.org/10.1234%2F%41bc#page'],
        'works', 'doi:https://doi.org/10.1234/abc', 'doi', { id: 'W708', doi: '10.1234/abc' }],
      [['10.1038/ABC', 'doi:10.1038/abc', 'https://doi.org/10.1038/abc'], 'works',
        'doi:https://doi.org/10.1038/abc', 'doi', { id: 'W707', doi: 'https://doi.org/10.1038/ABC' }],
    ] as const) {
      for (const id of ids) {
        fetchSpy.mockResolvedValueOnce(Response.json(makeListResponse([record])));
        const { result } = await handleGet({ id, select: 'display_name' });
        const url = new URL(fetchSpy.mock.calls.at(-1)![0]);
        expect(url.pathname).toBe('/' + entity);
        expect(url.searchParams.get('filter')).toBe(filter);
        expect(url.searchParams.get('select')?.split(',')).toEqual(
          expect.arrayContaining(['id', 'display_name', field]),
        );
        expect(result.id).toBe(record.id);
      }
    }
  });

  it('requires a unique exact match, independent of list order', async () => {
    const { handleGet } = await import('../api/client.js');
    const get = () => handleGet({ id: orcid, select: 'display_name' });
    const other = { id: 'A88', orcid: '0000-0001-2345-6780' };
    for (const rows of [[author, other], [other, author]]) {
      fetchSpy.mockResolvedValueOnce(Response.json(makeListResponse(rows)));
      expect((await get()).result).toEqual(author);
    }
    for (const response of [
      makeListResponse([{ ...author, id: 'W707' }]),
      makeListResponse([{ id: 'A77' }]),
      makeListResponse([other]),
      makeListResponse([{ ...author, ids: { orcid: other.orcid } }]),
      makeListResponse([{ ...author, ids: { openalex: 'A88' } }]),
      makeListResponse([author, { ...author, id: 'A88' }]),
      { results: [author], meta: { count: 2 } },
      author,
    ]) {
      fetchSpy.mockResolvedValueOnce(Response.json(response));
      await expect(get()).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    }
    fetchSpy.mockResolvedValueOnce(Response.json(makeListResponse([])));
    await expect(get()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('verifies direct IDs, the root work and URL path before trusting references', async () => {
    const { handleGet, handleCitations, handleReferences } = await import('../api/client.js');
    const work = { id: 'https://openalex.org/W707', referenced_works: [] };
    for (const work_id of ['W707', work.id, work.id + '/']) {
      fetchSpy.mockResolvedValueOnce(Response.json(work))
        .mockResolvedValueOnce(Response.json(work))
        .mockResolvedValueOnce(Response.json(makeListResponse([])));
      await handleGet({ id: work_id });
      const refs = await handleReferences({ work_id, per_page: 2 });
      expect(refs).toMatchObject({ complete: true, returned_count: 0 });
      await handleCitations({ work_id, per_page: 2, page: 1 });
      const [get, references, citations] = fetchSpy.mock.calls.slice(-3).map(([url]) => new URL(url));
      expect(get.pathname).toBe('/works/W707');
      expect(references.pathname).toBe(get.pathname);
      expect(citations.searchParams.get('filter')).toBe('cites:W707');
    }
    fetchSpy.mockClear();
    for (const bad of [work.id + '//', work.id + '/W777', 'https://other.example/W707']) {
      await expect(handleGet({ id: bad })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      await expect(handleReferences({ work_id: bad, per_page: 2 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      await expect(handleCitations({ work_id: bad, per_page: 2, page: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    await expect(handleGet({ id: 'W707', entity: 'authors' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handleReferences({ work_id: 'A77', per_page: 2 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handleCitations({ work_id: orcid, per_page: 2, page: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const response of [{ ...work, id: 'W777' }, { ...work, id: 'https://other.example/W707' }, { id: 'W707' }]) {
      fetchSpy.mockResolvedValueOnce(Response.json(response));
      await expect(handleReferences({ work_id: 'W707', per_page: 2 })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('keeps original inputs and rejects ambiguous, foreign or missing batch matches', async () => {
    const { handleBatch } = await import('../api/client.js');
    const ids = ['https://openalex.org/w707/', 'W2', 'W3', orcid];
    fetchSpy.mockResolvedValueOnce(Response.json(makeListResponse([
      { id: 'W707' }, { id: 'W2' }, { id: 'W2' }, { id: 'https://other.example/W3' },
    ]))).mockResolvedValueOnce(Response.json(makeListResponse([author])));
    const batch = await handleBatch({ ids, select: 'display_name' });
    expect(batch.results.map(r => r.id_input)).toEqual(ids);
    expect(batch.results.map(r => r.status)).toEqual(['found', 'error', 'error', 'found']);
    const [works, authors] = fetchSpy.mock.calls.map(([url]) => new URL(url));
    expect(works.searchParams.get('filter')).toBe('ids.openalex:W707|W2|W3');
    expect(authors.searchParams.get('select')).not.toContain('doi');
  });

  it('counts DOI resolution and page reads against the same budget, including on resume', async () => {
    const { handleCitations } = await import('../api/client.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openalex-citations-'));
    const args = { work_id: '10.1038/abc', per_page: 2, page: 1, max_results: 4 };
    const headers = { 'x-ratelimit-cost-usd': '0.125' };
    const root = makeListResponse([{ id: 'W707', doi: args.work_id }]);
    const page = (ids: string[], cursor: string | null) => Response.json({
      results: ids.map(id => ({ id })), meta: { count: 4, next_cursor: cursor },
    }, { headers });
    fetchSpy.mockResolvedValueOnce(Response.json(root, { headers }))
      .mockResolvedValueOnce(page(['W1', 'W2'], 'next'))
      .mockResolvedValueOnce(Response.json(root, { headers }))
      .mockResolvedValueOnce(page(['W3', 'W4'], null));
    vi.stubEnv('OPENALEX_DATA_DIR', dir);
    vi.stubEnv('OPENALEX_MAX_COST_USD', '0.25');
    try {
      const first = await handleCitations(args);
      expect(first).toMatchObject({
        complete: false, stop_reason: 'budget_exceeded', cursor: expect.any(String), returned_count: 2,
        cost: { cumulative_usd: 0.25 }, _meta: { pages_fetched: 2 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      vi.stubEnv('OPENALEX_MAX_COST_USD', '0.50');
      const last = await handleCitations({ ...args, cursor: first.cursor });
      expect(last).toMatchObject({
        complete: true, returned_count: 2, cost: { cumulative_usd: 0.5 }, _meta: { pages_fetched: 4 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(new URL(fetchSpy.mock.calls[3][0]).searchParams.get('cursor')).toBe('next');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles each reference batch by ID, including reversed, missing and replaced records', async () => {
    const { handleReferences } = await import('../api/client.js');
    const root = { id: 'W707', referenced_works: ['https://openalex.org/W1/', 'W2'] };
    for (const received of [['W1', 'W2'], ['W2', 'W1'], ['W1'], ['W1', 'W808'], ['W1', 'W1']]) {
      fetchSpy.mockResolvedValueOnce(Response.json(root))
        .mockResolvedValueOnce(Response.json(makeListResponse(received.map(id => ({ id })))));
      const result = await handleReferences({ work_id: 'W707', per_page: 2 });
      expect(result.has_more).toBe(false);
      expect(result.returned_count).toBe(result.results?.length);
      expect(result.complete).toBe(received.includes('W2'));
      expect(result.results?.some(r => r.id === 'W808')).toBe(false);
      if (result.complete) expect(result.results?.map(r => r.id)).toEqual(['W1', 'W2']);
      else {
        expect(result.unresolved_ids).toEqual(['W2']);
        expect(result.results?.map(r => r.id)).toEqual(['W1']);
      }
    }
    // An ID in another chunk is not a match for the chunk being resolved.
    fetchSpy.mockResolvedValueOnce(Response.json(root))
      .mockResolvedValueOnce(Response.json(makeListResponse([{ id: 'W2' }])))
      .mockResolvedValueOnce(Response.json(makeListResponse([{ id: 'W1' }])));
    const swapped = await handleReferences({ work_id: 'W707', per_page: 1 });
    expect(swapped).toMatchObject({
      complete: false, has_more: false, returned_count: 0, unresolved_ids: ['W1', 'W2'], unexpected_ids: ['W2', 'W1'],
    });
  });
});

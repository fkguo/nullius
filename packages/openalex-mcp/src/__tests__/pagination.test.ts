import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const { openalexFetchMock } = vi.hoisted(() => ({
  openalexFetchMock: vi.fn(),
}));

vi.mock('../api/rateLimiter.js', () => ({
  openalexFetch: openalexFetchMock,
  openalexFetchFullUrl: openalexFetchMock,
  getCostSummary: vi.fn(() => ({ cumulative_usd: 0, remaining_usd: 1, pages_fetched: 0, retries: 0 })),
  getResponseMeta: vi.fn(() => ({ request_count: 0, last_status: 200 })),
  isBudgetExceeded: vi.fn(() => false),
}));

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openalex-test-'));
  vi.stubEnv('OPENALEX_DATA_DIR', tmpDir);
});

function makeWorkListResponse(count: number, results: object[], nextCursor?: string) {
  return new Response(
    JSON.stringify({
      meta: { count, page: 1, per_page: results.length, next_cursor: nextCursor ?? null },
      results,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeWork(id: string) {
  return { id: `https://openalex.org/${id}`, doi: null, title: `Work ${id}` };
}

afterEach(() => {
  openalexFetchMock.mockReset();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Pagination engine (interactive mode)', () => {
  it('returns results and cursor on single page', async () => {
    openalexFetchMock.mockResolvedValueOnce(
      makeWorkListResponse(100, [makeWork('W1'), makeWork('W2')], 'cursor-abc'),
    );

    const { handleSearch } = await import('../api/client.js');
    const result = await handleSearch({ query: 'dark matter', per_page: 25, page: 1 });

    expect(result.returned_count).toBe(2);
    expect(result.total_count).toBe(100);
    expect(result.cursor).toMatch(/^oa-resume:/);
    expect(result.has_more).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.results_file).toBeUndefined();
  });

  it('sets has_more=false and stop_reason=end_of_results when no next cursor', async () => {
    openalexFetchMock.mockResolvedValueOnce(
      makeWorkListResponse(2, [makeWork('W1'), makeWork('W2')]),
    );

    const { handleSearch } = await import('../api/client.js');
    const result = await handleSearch({ query: 'test', per_page: 25, page: 1 });

    expect(result.has_more).toBe(false);
    expect(result.stop_reason).toBe('end_of_results');
  });

  it('passes cursor param when provided', async () => {
    openalexFetchMock.mockResolvedValueOnce(
      makeWorkListResponse(100, [makeWork('W3')]),
    );

    const { handleSearch } = await import('../api/client.js');
    const result = await handleSearch({ query: 'test', per_page: 25, page: 1, cursor: 'cursor-abc' });
    expect(result).toMatchObject({ has_more: false, complete: false, stop_reason: 'unverified_cursor' });

    const calledUrl = openalexFetchMock.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('cursor=cursor-abc');
  });
});

describe('Pagination engine (bulk mode)', () => {
  it.each([4, 50])('writes four JSONL records and checks the reported count of %i', async count => {
    // Two pages: first has cursor, second has no next_cursor
    openalexFetchMock
      .mockResolvedValueOnce(makeWorkListResponse(count, [makeWork('W1'), makeWork('W2')], 'next-cursor'))
      .mockResolvedValueOnce(makeWorkListResponse(count, [makeWork('W3'), makeWork('W4')]));

    const { handleSearch } = await import('../api/client.js');
    const result = await handleSearch({ query: 'bulk test', per_page: 2, page: 1, max_results: 4 });

    expect(result.results_file).toBeDefined();
    expect(result.returned_count).toBe(4);
    expect(result.complete).toBe(count === 4);
    expect(result.stop_reason).toBe(count === 4 ? 'end_of_results' : 'incomplete_page');

    // Verify JSONL file was written
    const content = fs.readFileSync(result.results_file!, 'utf-8').trim().split('\n');
    expect(content).toHaveLength(4);
    expect(JSON.parse(content[0]!).id).toContain('W1');
  });

  it('stops at max_results and sets complete=false', async () => {
    openalexFetchMock.mockResolvedValue(
      makeWorkListResponse(1000, [makeWork('W1'), makeWork('W2')], 'always-has-next'),
    );

    const { handleSearch } = await import('../api/client.js');
    const result = await handleSearch({ query: 'paginated', per_page: 2, page: 1, max_results: 2 });

    expect(result.complete).toBe(false);
    expect(result.stop_reason).toBe('max_results');
    // max_results == per_page → interactive mode (single page), no file
    expect(result.results_file).toBeUndefined();
    expect(result.returned_count).toBe(2);
  });
});

describe('lossless continuation', () => {
  const second = 'n+ex/t==';
  const ids = ['W1', 'W2', 'W3', 'W4'].map(id => makeWork(id).id);

  function servePages(url: string): Response {
    const qs = new URL(url, 'https://api.openalex.org').searchParams;
    expect(qs.get('per-page')).toBe('2');
    expect(qs.has('max_results')).toBe(false);
    if (qs.get('cursor') === second || qs.get('page') === '2') {
      return makeWorkListResponse(4, [makeWork('W3'), makeWork('W4')]);
    }
    expect(qs.get('cursor')).toBe('*');
    return makeWorkListResponse(4, [makeWork('W1'), makeWork('W2')], second);
  }

  function resultIds(result: { results?: { id: string }[]; results_file?: string }): string[] {
    if (result.results_file) {
      return fs.readFileSync(result.results_file, 'utf8').trim().split('\n').map(row => JSON.parse(row).id);
    }
    return result.results!.map(row => row.id);
  }

  for (const name of ['search', 'filter', 'citations']) {
    it(`reconstructs all IDs from ${name} at each cap and without a cap`, async () => {
      const { handleSearch, handleFilter, handleCitations } = await import('../api/client.js');
      openalexFetchMock.mockImplementation(servePages);
      for (const max_results of [1, 2, 3, 4, undefined]) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 4; i++) {
          const paging = { per_page: 2, page: 1, max_results, cursor };
          const result = name === 'search' ? await handleSearch({ ...paging, query: 'test' })
            : name === 'filter' ? await handleFilter({ ...paging, entity: 'works', filter: 'is_oa:true' })
            : await handleCitations({ ...paging, work_id: 'W707' });
          const rows = resultIds(result);
          expect(result.returned_count).toBe(rows.length);
          expect(rows.length).toBeLessThanOrEqual(max_results ?? 2);
          expect(!!result.results_file).toBe((max_results ?? 0) > 2);
          seen.push(...rows);
          expect(result.complete).toBe(seen.length === 4);
          expect(result.has_more).toBe(seen.length < 4);
          if (max_results) expect(result.stop_reason).toBe(result.has_more ? 'max_results' : 'end_of_results');
          if (!result.has_more) break;
          expect(result.cursor).toBeTruthy();
          cursor = result.cursor;
        }
        expect(seen).toEqual(ids);
      }
    });
  }

  it('rejects a conflicting page before even resolving a work, preserving explicit starts', async () => {
    const { handleSearch, handleFilter, handleCitations } = await import('../api/client.js');
    const args = { per_page: 2, page: 2, max_results: 3 };
    await expect(handleSearch({ ...args, query: 'x' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handleFilter({ ...args, entity: 'works', filter: 'is_oa:true' })).rejects.toThrow(/cursor/);
    await expect(handleCitations({ ...args, work_id: '10.1038/abc' })).rejects.toThrow(/cursor/);
    expect(openalexFetchMock).not.toHaveBeenCalled();
    openalexFetchMock.mockImplementation(servePages);
    const input = { ...args, query: 'x' };
    expect(resultIds(await handleSearch({ ...input, cursor: second }))).toEqual(ids.slice(2));
    expect(resultIds(await handleSearch({ ...input, max_results: undefined }))).toEqual(ids.slice(2));
    const first = await handleSearch({ ...input, max_results: 1 });
    expect(resultIds(first)).toEqual(ids.slice(2, 3));
    const last = await handleSearch({ ...input, cursor: first.cursor, max_results: 1 });
    expect(resultIds(last)).toEqual(ids.slice(3));
    expect(last.complete).toBe(true);
  });

  it('can continue with a different cap, but never skips into a changed query or reordered page', async () => {
    const { handleSearch } = await import('../api/client.js');
    openalexFetchMock.mockImplementation(servePages);
    const input = { query: 'test', page: 1, per_page: 2, max_results: 1 };
    const { cursor } = await handleSearch(input);
    const rest = await handleSearch({ ...input, max_results: 3, cursor });
    expect(resultIds(rest)).toEqual(ids.slice(1));
    expect(rest.complete).toBe(true);
    openalexFetchMock.mockClear();
    await expect(handleSearch({ ...input, cursor, query: 'changed' })).rejects.toThrow(/cursor/);
    await expect(handleSearch({ ...input, cursor, per_page: 5 })).rejects.toThrow(/cursor/);
    await expect(handleSearch({ ...input, cursor: 'oa-resume:invalid' })).rejects.toThrow(/cursor/);
    expect(openalexFetchMock).not.toHaveBeenCalled();
    openalexFetchMock.mockResolvedValueOnce(makeWorkListResponse(4, [makeWork('W2'), makeWork('W1')], second));
    await expect(handleSearch({ ...input, cursor })).rejects.toThrow(/changed/);
  });

  it.each(['W1', 'W5'])('checks earlier IDs across a split-page resumption ending in %s', async last => {
    const { handleSearch } = await import('../api/client.js');
    const middle = () => makeWorkListResponse(5, [makeWork('W3'), makeWork('W4')], 'tail');
    openalexFetchMock.mockResolvedValueOnce(makeWorkListResponse(5, [makeWork('W1'), makeWork('W2')], 'middle'))
      .mockResolvedValueOnce(middle()).mockResolvedValueOnce(middle())
      .mockResolvedValueOnce(makeWorkListResponse(5, [makeWork(last)]));
    const input = { query: 'test', page: 1, per_page: 2, max_results: 3 };
    const first = await handleSearch(input);
    const next = handleSearch({ ...input, cursor: first.cursor });
    if (last === 'W1') await expect(next).rejects.toThrow(/repeated entity/);
    else expect(await next).toMatchObject({ complete: true, returned_count: 2, total_count: 5 });
  });

  it('does not assert coverage after the bounded cursor has dropped earlier identities', async () => {
    const { handleSearch } = await import('../api/client.js');
    const rows = Array.from({ length: 200 }, (_, i) => makeWork('W' + (i + 1)));
    openalexFetchMock.mockResolvedValueOnce(makeWorkListResponse(202, rows, 'middle'))
      .mockResolvedValueOnce(makeWorkListResponse(202, [makeWork('W201')], 'tail'))
      .mockResolvedValueOnce(makeWorkListResponse(202, [makeWork('W202')]));
    const input = { query: 'test', page: 1, per_page: 200 };
    const first = await handleSearch(input);
    const middle = await handleSearch({ ...input, cursor: first.cursor });
    const tail = await handleSearch({ ...input, cursor: middle.cursor });
    expect(tail).toMatchObject({ complete: false, has_more: false, stop_reason: 'unverified_cursor' });
  });

  it('keeps untrusted cursor values in query parameters and stops on repeated cursors', async () => {
    const { handleSearch } = await import('../api/client.js');
    const cursor = 'https://elsewhere.example/path?x=y&per-page=99';
    const input = { query: 'test', page: 1, per_page: 2, max_results: 3, cursor };
    openalexFetchMock.mockResolvedValueOnce(makeWorkListResponse(4, [makeWork('W1')], cursor));
    await expect(handleSearch(input)).rejects.toThrow(/no progress/);
    expect(openalexFetchMock).toHaveBeenCalledOnce();
    const url = new URL(openalexFetchMock.mock.calls[0][0], 'https://api.openalex.org');
    expect(url.origin + url.pathname).toBe('https://api.openalex.org/works');
    expect(url.searchParams.get('cursor')).toBe(cursor);
    expect(url.searchParams.getAll('per-page')).toEqual(['2']);
    expect(fs.readdirSync(path.join(tmpDir, 'results'))).toEqual([]);
  });

  it('reports a missing next page without claiming exhaustion', async () => {
    const { handleSearch } = await import('../api/client.js');
    openalexFetchMock.mockResolvedValueOnce(makeWorkListResponse(4, [makeWork('W1'), makeWork('W2')]));
    const result = await handleSearch({ query: 'test', per_page: 2, page: 1, max_results: 4 });
    expect(result).toMatchObject({ complete: false, stop_reason: 'incomplete_page', returned_count: 2 });
    expect(resultIds(result)).toEqual(ids.slice(0, 2));
  });

  it('reports the same shortfall after a whole-page or partial-page resume as in bulk', async () => {
    const { handleSearch } = await import('../api/client.js');
    openalexFetchMock.mockImplementation((url: string) =>
      new URL(url, 'https://api.openalex.org').searchParams.get('cursor') === second
        ? makeWorkListResponse(6, [makeWork('W3'), makeWork('W4')])
        : makeWorkListResponse(6, [makeWork('W1'), makeWork('W2')], second));
    const input = { query: 'test', per_page: 2, page: 1 };
    const full = await handleSearch({ ...input, max_results: 6 });
    expect(resultIds(full)).toEqual(ids);
    expect(full).toMatchObject({ complete: false, has_more: false, stop_reason: 'incomplete_page' });
    for (const max_results of [2, 3]) {
      const first = await handleSearch({ ...input, max_results });
      const last = await handleSearch({ ...input, cursor: first.cursor });
      expect([...resultIds(first), ...resultIds(last)]).toEqual(ids);
      expect(last).toMatchObject({ complete: false, has_more: false, stop_reason: 'incomplete_page' });
    }
  });

  it.each([
    { count: 2, id: 'https://openalex.org/w1/' },
    { count: 3, id: 'W2' },
  ])('refuses a repeated identity or count drift in bulk and across calls ($count, $id)', async ({ count, id }) => {
    const { handleSearch } = await import('../api/client.js');
    const input = { query: 'test', per_page: 1, page: 1 };
    openalexFetchMock.mockImplementation((url: string) =>
      new URL(url, 'https://api.openalex.org').searchParams.get('cursor') === second
        ? makeWorkListResponse(count, [{ id }])
        : makeWorkListResponse(2, [{ id: 'W1' }], second));
    await expect(handleSearch({ ...input, max_results: 2 })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(fs.readdirSync(path.join(tmpDir, 'results'))).toEqual([]);
    const first = await handleSearch(input);
    await expect(handleSearch({ ...input, cursor: first.cursor })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it.each([
    { count: 0, rows: [{ id: 'W1' }] },
    { count: 1, rows: [{ id: 'W1' }, { id: 'W2' }] },
    { count: 1, rows: [{ title: 'Missing ID' }] },
    { count: 1, rows: [{ id: 'https://other.example/W1' }] },
    { count: 1, rows: [{ id: 'A1' }] },
    { count: 2, rows: [makeWork('W1'), { id: 'w1' }] },
  ])('rejects inconsistent work results ($count, $rows)', async ({ count, rows }) => {
    const { handleSearch } = await import('../api/client.js');
    openalexFetchMock.mockResolvedValueOnce(makeWorkListResponse(count, rows));
    await expect(handleSearch({ query: 'test', per_page: 2, page: 1 })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('checks the requested entity for filters and citations without requiring IDs on semantic hits', async () => {
    const { handleFilter, handleCitations, handleSemanticSearch } = await import('../api/client.js');
    openalexFetchMock
      .mockResolvedValueOnce(makeWorkListResponse(1, [{ id: 'A3' }]))
      .mockResolvedValueOnce(makeWorkListResponse(1, [{ id: 'W3' }]))
      .mockResolvedValueOnce(makeWorkListResponse(1, [{ id: 'A3' }]))
      .mockResolvedValueOnce(makeWorkListResponse(1, [{ title: 'Match' }]));
    const page = { per_page: 2, page: 1 };
    const authors = { ...page, entity: 'authors' as const, filter: 'works_count:>10' };
    expect((await handleFilter(authors)).complete).toBe(true);
    await expect(handleFilter(authors)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    await expect(handleCitations({ ...page, work_id: 'W7' })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect((await handleSemanticSearch({ ...page, query: 'test' })).results).toEqual([{ title: 'Match' }]);
  });

  it('distinguishes a missing query page from a requested sample or an empty result set', async () => {
    const { handleSearch, handleSemanticSearch } = await import('../api/client.js');
    const input = { query: 'test', per_page: 2, page: 1 };
    openalexFetchMock
      .mockResolvedValueOnce(makeWorkListResponse(2, [{ title: 'Match' }]))
      .mockResolvedValueOnce(makeWorkListResponse(2, [{ id: 'W7' }]))
      .mockResolvedValueOnce(makeWorkListResponse(0, []));
    expect(await handleSemanticSearch(input)).toMatchObject({ complete: false, stop_reason: 'incomplete_page' });
    expect(await handleSearch({ ...input, sample: 1 })).toMatchObject({ complete: true, returned_count: 1 });
    expect(await handleSearch(input)).toMatchObject({ complete: true, returned_count: 0 });
  });

  it('resumes from the unrequested page after a budget stop', async () => {
    const { handleSearch } = await import('../api/client.js');
    const { isBudgetExceeded } = await import('../api/rateLimiter.js');
    openalexFetchMock.mockImplementation(servePages);
    vi.mocked(isBudgetExceeded).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const input = { query: 'test', per_page: 2, page: 1, max_results: 4 };
    const result = await handleSearch(input);
    expect(openalexFetchMock).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ complete: false, has_more: true, cursor: expect.any(String), stop_reason: 'budget_exceeded' });
    const resumed = await handleSearch({ ...input, cursor: result.cursor });
    expect([...resultIds(result), ...resultIds(resumed)]).toEqual(ids);
    expect(openalexFetchMock).toHaveBeenCalledTimes(2);
  });
});

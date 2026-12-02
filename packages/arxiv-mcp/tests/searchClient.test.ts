import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchArxiv, fetchArxivMetadata } from '../src/api/searchClient.js';

const EMPTY_FEED = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">',
  '<opensearch:totalResults>0</opensearch:totalResults>',
  '<opensearch:startIndex>0</opensearch:startIndex>',
  '</feed>',
].join('');

function getSearchQueryArg(fetchCallArg: unknown): string {
  const url = new URL(String(fetchCallArg));
  return decodeURIComponent(url.searchParams.get('search_query') ?? '');
}

describe('searchArxiv hardening', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    fetchSpy.mockReset();
    vi.unstubAllGlobals();
  });

  it('normalizes ISO-like date filters to YYYYMMDD query syntax', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(EMPTY_FEED, { status: 200 }));

    await searchArxiv({
      query: 'all:agent',
      categories: ['cs.AI'],
      date_from: '2024-01-01',
      date_to: '2024/12/31',
      max_results: 5,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const searchQuery = getSearchQueryArg(fetchSpy.mock.calls[0][0]);
    expect(searchQuery).toContain('submittedDate:[20240101 TO 20241231]');
  });

  it('omits malformed date filters that cannot be normalized safely', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(EMPTY_FEED, { status: 200 }));

    await searchArxiv({
      query: 'all:benchmark',
      categories: ['cs.LG'],
      date_from: 'from-yesterday',
      date_to: 'tomorrow',
      max_results: 5,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const searchQuery = getSearchQueryArg(fetchSpy.mock.calls[0][0]);
    expect(searchQuery).not.toContain('submittedDate:[');
  });

  it('probes once without date filter but fails closed when date-constrained query gets a 5xx', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('upstream fail', { status: 500, statusText: 'Internal Server Error' }))
      .mockResolvedValueOnce(new Response(EMPTY_FEED, { status: 200 }));

    await expect(searchArxiv({
      query: 'all:agent',
      categories: ['cs.AI'],
      date_from: '20240101',
      date_to: '20241231',
      max_results: 5,
    })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'arXiv API could not satisfy the requested date-constrained search; retry without date filters to allow a broader fallback query',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstQuery = getSearchQueryArg(fetchSpy.mock.calls[0][0]);
    const secondQuery = getSearchQueryArg(fetchSpy.mock.calls[1][0]);
    expect(firstQuery).toContain('submittedDate:[20240101 TO 20241231]');
    expect(secondQuery).not.toContain('submittedDate:[');
  });

  it('does not retry 5xx errors when no date filter is present', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('upstream fail', { status: 500, statusText: 'Internal Server Error' }));

    await expect(searchArxiv({
      query: 'all:agent',
      categories: ['cs.AI'],
      max_results: 5,
    })).rejects.toThrow('arXiv API error: 500 Internal Server Error');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

// A throttle used to be swallowed as "no metadata" or as a hang until the MCP
// client gave up. Both now come back as errors within the search budget.
describe('searchArxiv and fetchArxivMetadata under throttling', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    fetchSpy.mockReset();
    vi.unstubAllGlobals();
  });

  it('reports a 429 on search as RATE_LIMIT without retrying', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('Rate exceeded.', { status: 429 }));

    await expect(searchArxiv({ query: 'all:agent' })).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('returns null only for a missing paper and raises a throttle or outage otherwise', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(EMPTY_FEED, { status: 200 }));
    await expect(fetchArxivMetadata('2301.99999')).resolves.toBeNull();

    fetchSpy.mockResolvedValueOnce(new Response('Rate exceeded.', { status: 429 }));
    await expect(fetchArxivMetadata('2301.99999')).rejects.toMatchObject({ code: 'RATE_LIMIT' });

    fetchSpy.mockResolvedValueOnce(new Response('unavailable', { status: 503, statusText: 'Service Unavailable' }));
    await expect(fetchArxivMetadata('2301.99999')).rejects.toThrow('arXiv API error: 503 Service Unavailable');
  });

  // An HTTP error from arXiv is the provider's failure; the tool description
  // promises UPSTREAM_ERROR for it, not an internal defect of this server.
  it('reports arXiv HTTP errors as UPSTREAM_ERROR up to the tool boundary', async () => {
    const { handleToolCall } = await import('../src/tools/dispatcher.js');
    fetchSpy.mockImplementation(async () => new Response('unavailable', { status: 503, statusText: 'Service Unavailable' }));

    await expect(searchArxiv({ query: 'all:agent' })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
      message: 'arXiv API error: 503 Service Unavailable',
    });

    const result = await handleToolCall('arxiv_search', { query: 'all:agent' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('UPSTREAM_ERROR');
  });

  it('reports arxiv_get_metadata throttles and outages with their codes at the tool boundary', async () => {
    const { handleToolCall } = await import('../src/tools/dispatcher.js');

    fetchSpy.mockResolvedValueOnce(new Response('Rate exceeded.', { status: 429 }));
    const throttled = await handleToolCall('arxiv_get_metadata', { arxiv_id: '2301.99999' });
    expect(throttled.isError).toBe(true);
    expect(JSON.parse(throttled.content[0].text).error.code).toBe('RATE_LIMIT');

    fetchSpy.mockResolvedValueOnce(new Response('unavailable', { status: 503, statusText: 'Service Unavailable' }));
    const outage = await handleToolCall('arxiv_get_metadata', { arxiv_id: '2301.99999' });
    expect(outage.isError).toBe(true);
    expect(JSON.parse(outage.content[0].text).error.code).toBe('UPSTREAM_ERROR');
  });

  it('reports caller-side 4xx arXiv errors as non-retryable parameter or not-found errors', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('bad query', { status: 400, statusText: 'Bad Request' }));
    await expect(searchArxiv({ query: 'all:(' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      retryable: false,
      message: 'arXiv API error: 400 Bad Request',
    });

    fetchSpy.mockResolvedValueOnce(new Response('bad id', { status: 400, statusText: 'Bad Request' }));
    await expect(fetchArxivMetadata('bad-id')).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      retryable: false,
      message: 'arXiv API error: 400 Bad Request',
    });

    fetchSpy.mockResolvedValueOnce(new Response('missing', { status: 404, statusText: 'Not Found' }));
    await expect(fetchArxivMetadata('2301.99999')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      retryable: false,
      message: 'arXiv API error: 404 Not Found',
    });

    const { handleToolCall } = await import('../src/tools/dispatcher.js');
    fetchSpy.mockResolvedValueOnce(
      new Response('<feed><opensearch:totalResults>0</opensearch:totalResults></feed>', { status: 200 }),
    );
    const missing = await handleToolCall('arxiv_get_metadata', { arxiv_id: '2301.99999' });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0].text).error.code).toBe('NOT_FOUND');
  });
});

// The budget used to end with the response headers: a body that stalled after
// them kept the call open beyond it.
describe('searchArxiv budget covers the answer body', () => {
  const fetchSpy = vi.fn();
  const savedTimeout = process.env.ARXIV_SEARCH_TIMEOUT_MS;

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    fetchSpy.mockReset();
    vi.unstubAllGlobals();
    vi.resetModules();
    if (savedTimeout !== undefined) process.env.ARXIV_SEARCH_TIMEOUT_MS = savedTimeout;
    else delete process.env.ARXIV_SEARCH_TIMEOUT_MS;
  });

  it('ends the search when the body stalls after the headers', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '100';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    // Headers arrive at once; the body never ends.
    fetchSpy.mockImplementationOnce(async () => new Response(
      new ReadableStream({ start() { /* never pushes */ } }),
      { status: 200, headers: { 'content-type': 'application/atom+xml' } },
    ));

    const startedAt = Date.now();
    const failure = await freshSearchArxiv({ query: 'all:agent' }).catch((err: unknown) => err);

    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(failure).toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: expect.stringContaining('did not answer within 100 ms'),
      data: { timeout_ms: 100 },
    });
  });

  it('passes on a successful answer that has no body', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '1000';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 204 }));

    const result = await freshSearchArxiv({ query: 'all:agent' });
    expect(result.total_results).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('still returns an answer that arrives within the budget', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '1000';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    fetchSpy.mockImplementationOnce(async () => new Response(EMPTY_FEED, { status: 200 }));
    const result = await freshSearchArxiv({ query: 'all:agent' });
    expect(result.total_results).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

// The probe without date filters used to get a second full budget of its own,
// so one search could run for twice the budget. It now gets only what remains.
describe('searchArxiv budget across the date-filter fallback', () => {
  const fetchSpy = vi.fn();
  const savedTimeout = process.env.ARXIV_SEARCH_TIMEOUT_MS;

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    fetchSpy.mockReset();
    vi.unstubAllGlobals();
    vi.resetModules();
    if (savedTimeout !== undefined) process.env.ARXIV_SEARCH_TIMEOUT_MS = savedTimeout;
    else delete process.env.ARXIV_SEARCH_TIMEOUT_MS;
  });

  // The probe shares the budget: it is given what is left, and when it runs
  // out of that share the primary answer is reported, not the probe's timeout.
  it('gives the fallback only the time left in the search budget and reports the primary failure when the probe runs out of it', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '2000';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    // The primary answer costs about 150 ms of the 2000 ms budget before it fails.
    fetchSpy
      .mockImplementationOnce(async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 150));
        return new Response('upstream fail', { status: 503, statusText: 'Service Unavailable' });
      })
      .mockImplementationOnce((_target: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      }));

    const startedAt = Date.now();
    const failure = await freshSearchArxiv({
      query: 'all:agent',
      date_from: '20240101',
      date_to: '20241231',
      max_results: 5,
    }).catch((err: unknown) => err);
    const elapsed = Date.now() - startedAt;

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // The probe ran on what was left after the primary request and never answered.
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    // The whole search ended within about one budget, not two.
    expect(elapsed).toBeLessThan(2400);
    // The primary failure is the report, not the probe's timeout.
    expect(failure).toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'arXiv API error: 503 Service Unavailable',
    });
  });

  it('skips the fallback when too little of the budget is left to send it', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '400';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    // The primary answer costs 300 ms of the 400 ms budget: less than half is left.
    fetchSpy.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 300));
      return new Response('upstream fail', { status: 503, statusText: 'Service Unavailable' });
    });

    await expect(freshSearchArxiv({
      query: 'all:agent',
      date_from: '20240101',
      date_to: '20241231',
      max_results: 5,
    })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'arXiv API error: 503 Service Unavailable',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('skips the fallback when the primary answer leaves too little of the budget', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '3000';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    // The primary answer arrives at 2.6 s of the 3 s budget: under the share a probe needs.
    fetchSpy.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 2600));
      return new Response('upstream fail', { status: 503, statusText: 'Service Unavailable' });
    });

    await expect(freshSearchArxiv({
      query: 'all:agent',
      date_from: '20240101',
      date_to: '20241231',
      max_results: 5,
    })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'arXiv API error: 503 Service Unavailable',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports the budget, not a late answer, when the answer arrives after it', async () => {
    process.env.ARXIV_SEARCH_TIMEOUT_MS = '200';
    vi.resetModules();
    const { searchArxiv: freshSearchArxiv } = await import('../src/api/searchClient.js');

    // A transport that ignores the abort and answers late, as a stalled socket would not.
    fetchSpy.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 400));
      return new Response('late', { status: 200 });
    });

    await expect(freshSearchArxiv({ query: 'all:agent' })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: expect.stringContaining('did not answer within 200 ms'),
    });
  });
});

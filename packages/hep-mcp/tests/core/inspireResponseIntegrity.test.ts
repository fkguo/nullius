import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../src/api/client.js';
import { matchesLiteratureIdentity } from '../../src/api/literatureIdentity.js';
import { clearAllCaches } from '../../src/cache/memoryCache.js';
import { handleToolCall } from '../../src/tools/index.js';
import { buildResearchTimeline } from '../../src/tools/research/timeline.js';
import { makeProjectRoot, readProjectFile } from '../support/projectFiles.js';

const fetchMock = vi.fn<typeof fetch>();
const requests = () => fetchMock.mock.calls.map(([url]) => new URL(String(url)));
const respond = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(Response.json(body, { status }));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const hit = (id: number | string) => ({ id: String(id), metadata: { control_number: id, titles: [{ title: `Work ${id}` }] } });
const page = (hits: unknown[], total = hits.length, next?: string) => ({ hits: { hits, total }, links: { next } });
const nextUrl = 'https://inspirehep.net/api/literature?q=test&page=2&size=2';
const author = (recid: number, ...names: string[]) => ({
  metadata: { control_number: recid, ids: names.map(value => ({ schema: 'INSPIRE BAI', value })) },
});

let tmp: string;
let root: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inspire-integrity-'));
  root = makeProjectRoot(tmp);
  clearAllCaches();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>, error?: string) {
  const res = await handleToolCall(name, { project_root: root, ...args });
  const body = JSON.parse(res.content[0].text);
  if (error) expect(body.error?.code, res.content[0].text).toBe(error);
  else expect(res.isError, res.content[0].text).not.toBe(true);
  return body;
}
function exportPages(output_dir: string, args: Record<string, unknown> = {}, error?: string) {
  return call('hep_inspire_search_export', { output_dir, query: 'test', size: 2, max_results: 10, ...args }, error);
}
function indexOf(result: { replay: { index_path: string; index_sha256: string } }, project = root) {
  const text = readProjectFile(project, result.replay.index_path);
  expect(digest(text)).toBe(result.replay.index_sha256);
  return JSON.parse(text);
}

describe('identity evidence before caching any projection', () => {
  it.each(['209', '10.1000/209', '2410.00209'])('rejects a different record for %s without caching it', async identifier => {
    const wrong = hit(208);
    const response = { ...wrong, metadata: {
      ...wrong.metadata, dois: [{ value: '10.1000/208' }], arxiv_eprints: [{ value: '2410.00208' }],
    } };
    respond(response);
    const args = { output_dir: 'bad', identifiers: [identifier] };
    await call('hep_inspire_resolve_identifiers', args, 'UPSTREAM_ERROR');
    expect(fs.readdirSync(path.join(root, 'bad'), { recursive: true }).filter(name => String(name).endsWith('.jsonl'))).toEqual([]);
    respond(response);
    await call('inspire_literature', { mode: 'lookup_by_id', identifier }, 'UPSTREAM_ERROR');
    respond({}, 404);
    const retry = await call('hep_inspire_resolve_identifiers', args);
    expect(retry.summary).toMatchObject({ not_found: 1, matched: 0, errors: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('checks the full record and keeps secondary DOI and versioned old-style e-print bindings on disk', async () => {
    const body = { id: '0123', metadata: {
      control_number: 123, dois: [{ value: '10.1000/a' }, { value: '10.1000/B' }],
      arxiv_eprints: [{ value: '1901.12345' }, { value: 'math.AG/0301234', categories: ['math.AG'] }],
    } };
    const identifiers = [' 00123 ', 'https://doi.org/10.1000/b', 'arXiv:math.AG/0301234v2'];
    for (const _id of identifiers) respond(body);
    const first = await call('hep_inspire_resolve_identifiers', { output_dir: 'ids', identifiers });
    expect(first.summary.matched).toBe(3);
    expect(decodeURIComponent(requests()[2].pathname)).toBe('/api/arxiv/math.AG/0301234');
    // The unscoped cache has no access to the project's response.
    respond({}, 404);
    await expect(api.getPaper('123')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    clearAllCaches();
    const disk = await call('hep_inspire_resolve_identifiers', { output_dir: 'again', identifiers });
    expect(disk.summary.matched).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    respond(body);
    const fromDoi = await api.getByDoi('doi:10.1000/b');
    expect(fromDoi.doi).toBe('10.1000/B');
    expect(matchesLiteratureIdentity(fromDoi, { recid: '123', doi: '10.1000/a', arxiv_id: 'math.AG/0301234v2' })).toBe(true);
    expect(matchesLiteratureIdentity(fromDoi, { doi: '10.1000/c' })).toBe(false);
  });

  it('rejects a poisoned disk entry even with a recomputed projection digest', async () => {
    respond(hit(123));
    const first = await call('hep_inspire_resolve_identifiers', { output_dir: 'first', identifiers: ['123'] });
    const index = first.artifacts.find((item: { name: string }) => item.name.startsWith('external_api_calls'));
    const file = fileURLToPath(JSON.parse(readProjectFile(root, index.path)).calls[0].cached_response_uri);
    const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    entry.response.recid = '124';
    entry.response_sha256 = digest(JSON.stringify(entry.response));
    fs.writeFileSync(file, JSON.stringify(entry));
    clearAllCaches();
    await call('hep_inspire_resolve_identifiers', { output_dir: 'poisoned', identifiers: ['123'] }, 'UNSAFE_FS');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('requires a matching canonical redirect for a merged record and rejects conflicting response IDs', async () => {
    for (const url of ['https://example.org/api/literature/2', 'https://inspirehep.net/api/literature/2']) {
      const response = Object.defineProperties(Response.json(hit(2)), { redirected: { value: true }, url: { value: url } });
      fetchMock.mockResolvedValueOnce(response);
    }
    await expect(api.getPaper('1')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(await api.getPaper('1')).toMatchObject({ recid: '2', recid_redirect: { from: '1', to: '2' } });
    clearAllCaches();
    respond({ ...hit(1), id: '2' });
    await expect(api.getPaper('1')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    respond({ metadata: {} });
    await expect(api.getPaper('1')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    await expect(api.getPaper('00')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(api.getByArxiv('math.AG/0301234v0')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  const bai = 'Test.Sample.20';
  const exact = author(20, 'Other.1', bai);
  const similar = author(2, 'Test.Sample.2');
  it.each([true, false])('selects an exact BAI even when the best hit is not first (%s)', async reverse => {
    respond(page(reverse ? [similar, exact] : [exact, similar]));
    respond(page([hit(17)]));
    expect((await api.getAuthorPapers(bai)).author).toMatchObject({ recid: 20, bai });
    expect(requests().map(url => url.searchParams.get('q'))).toEqual([`ids.value:${bai}`, `a:${bai}`]);
  });
  it.each([
    page([similar]), page([exact, author(21, bai)]), page([exact], 2), page([exact], 1, nextUrl),
    page([exact, author(21)]), page([exact, { ...similar, id: '3' }]),
    { hits: { hits: [exact] } },
  ])('never lists papers or counts from unresolved authors %j', async response => {
    respond(response);
    await expect(api.getAuthorPapers(bai)).rejects.toMatchObject({ code: expect.stringMatching(/^(INVALID_PARAMS|NOT_FOUND)$/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('raw literature pages and coverage', () => {
  it.each([
    {}, { hits: { hits: [] } }, { hits: { total: 0 } }, { hits: { total: 0, hits: {} } },
    page([hit(1)], 2, 'https://example.org/api/literature?q=test'), page([hit(1)], 2, '  '),
    page([hit(1)], 2, nextUrl + '&size=3'), page([hit(1)], 2, nextUrl + '&q=other'),
    page([hit(1)], 0), page([], -1), page([], 1.2), page([], 0, nextUrl), page([{}]),
  ])('rejects a malformed page %j before it can become a cached zero', async body => {
    respond(body);
    await expect(api.search('test')).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    respond(page([hit(7)]));
    expect((await api.search('test')).total).toBe(1);
    respond(body);
    await expect(api.searchByUrl(nextUrl)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps genuine zeroes separate from HTTP errors, malformed years and overlapping samples', async () => {
    respond(page([hit(1)], 5));
    respond(page([]));
    respond({});
    respond({}, 400);
    respond(page([hit(1), hit('01')]));
    const result = await buildResearchTimeline({ topic: 'test', start_year: 2020, end_year: 2023 });
    expect(result.phases.map(p => p.paper_count)).toEqual([0, null, null, 2]);
    expect(result.phases.map(p => p.search.sample_complete)).toEqual([true, null, null, false]);
    expect(result.coverage).toEqual({ period_queries: 'partial', paper_samples: 'partial' });
  });

  it('does not silently export another query or request a second page after a changed continuation', async () => {
    respond(page([hit(1)], 2, nextUrl.replace('q=test', 'q=other')));
    await exportPages('drift', {}, 'UPSTREAM_ERROR');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    respond(page([hit(2)], 2, nextUrl));
    respond(page([hit(3)], 2));
    const fixed = await exportPages('drift');
    const next = indexOf(fixed).calls[1];
    const recorded = JSON.parse(readProjectFile(root, next.request_path)).request;
    expect(recorded).toMatchObject({ url: requests()[2].href, effective_query: 'test' });
    expect(fixed.summary.coverage_complete).toBe(true);
  });

  it.each([
    'sort=mostcited', 'q=test', 'q=test&sort=mostrecent', 'q=test&sort=mostcited&sort=mostrecent', '',
  ])('stops before following a page that drops, changes or repeats the requested query or sort (%s)', async params => {
    const args = { sort: 'mostcited' };
    respond(page([hit(1)], 2, '/api/literature?page=2&size=2&' + params));
    await exportPages('drift', args, 'UPSTREAM_ERROR');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    respond(page([hit(1)], 2, nextUrl + '&sort=mostcited'));
    respond(page([hit(2)], 2));
    const fixed = await exportPages('drift', args);
    expect(fixed.summary.coverage_complete).toBe(true);
    expect(requests().map(url => url.searchParams.get('sort'))).toEqual(['mostcited', 'mostcited', 'mostcited']);
  });

  it.each(['mostcited', undefined])('accepts equivalent encodings and an explicit provider default for sort %s', async sort => {
    const next = '/api/literature?sort=mostcited&page=2&size=2&q=one%20two';
    respond(page([hit(1)], 2, next));
    respond(page([hit(2)], 2));
    const result = await exportPages('matching', { query: 'one two', ...(sort && { sort }) });
    expect(result.summary.coverage_complete).toBe(true);
    expect(requests().map(url => url.searchParams.get('q'))).toEqual(['one two', 'one two']);
    expect(requests().map(url => url.searchParams.get('sort'))).toEqual([sort ?? null, 'mostcited']);
  });

  it('checks each actual page including an order introduced by the provider', async () => {
    respond(page([hit(1)], 3, nextUrl + '&sort=mostrecent'));
    respond(page([hit(2)], 3, nextUrl.replace('page=2', 'page=3')));
    await exportPages('third', {}, 'UPSTREAM_ERROR');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rechecks pagination on disk even for a well-formed projection with a matching digest', async () => {
    const args = { sort: 'mostcited' };
    respond(page([hit(1)], 2, nextUrl + '&sort=mostcited'));
    respond(page([hit(2)], 2));
    const result = await exportPages('first', args);
    const cache = fileURLToPath(indexOf(result).calls[0].cached_response_uri);
    const entry = JSON.parse(fs.readFileSync(cache, 'utf8'));
    entry.response.next_url = nextUrl;
    entry.response_sha256 = digest(JSON.stringify(entry.response));
    fs.writeFileSync(cache, JSON.stringify(entry));
    clearAllCaches();
    await exportPages('again', args, 'UNSAFE_FS');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds inline diagnostics but keeps every missing row in the export metadata', async () => {
    const noNumber = { metadata: { titles: [{ title: 'No identifier' }] } };
    respond(page(Array.from({ length: 22 }, () => noNumber), 25));
    const result = await exportPages('unknown', { size: 22, max_results: 25 });
    expect(result.summary.missing_recid_rows_total).toBe(22);
    expect(result.summary.missing_recid_rows).toHaveLength(20);
    const meta = JSON.parse(readProjectFile(root, result.meta_path));
    expect(meta.missing_recid_rows).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
    expect(meta.unreturned_rows).toEqual({ first: 23, last: 25 });
    expect(meta.coverage_complete).toBe(false);
  });

  it('fails without publishing malformed pages, then recovers', async () => {
    respond({});
    await exportPages('first', {}, 'UPSTREAM_ERROR');
    respond(page([hit(1), hit(2)], 4, nextUrl));
    respond(page([hit(3)], 0));
    await exportPages('first', {}, 'UPSTREAM_ERROR');
    respond(page([hit(3), hit(4)], 4));
    const complete = await exportPages('first');
    expect(complete.summary).toMatchObject({ total: 4, exported: 4, unique_papers: 4, coverage_complete: true });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('preserves overlapping rows, identifies missing record numbers, and never overwrites the export', async () => {
    respond(page([hit(1), hit(2)], 4, nextUrl));
    respond(page([hit('002'), hit(3)], 4));
    const overlap = await exportPages('overlap');
    expect(overlap.summary).toMatchObject({
      total: 4, exported: 4, unique_papers: 3, duplicate_recids: ['2'], uncovered_count: 1, coverage_complete: false,
    });
    const text = readProjectFile(root, overlap.export_path);
    expect(text.trim().split('\n').map(line => JSON.parse(line).recid)).toEqual(['1', '2', '2', '3']);
    await exportPages('overlap', { refresh: true }, 'INVALID_PARAMS');
    expect(readProjectFile(root, overlap.export_path)).toBe(text);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    respond(page([hit(1), { metadata: { titles: [{ title: 'Unknown' }] } }]));
    const partial = await exportPages('missing', { refresh: true });
    expect(partial.summary).toMatchObject({ unique_papers: 1, missing_recid_rows: [2], coverage_complete: false });
    respond(page([hit(1), hit(1)]));
    expect((await exportPages('same', { refresh: true })).summary).toMatchObject({
      exported: 2, unique_papers: 1, duplicate_recids: ['1'], coverage_complete: false,
    });
    clearAllCaches();
    const replay = await exportPages('replayed', { replay: overlap.replay });
    expect(readProjectFile(root, replay.export_path)).toBe(text);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(['mixed', 'exclude', 'separate', 'deprioritize'])('keeps upstream totals and continuation with %s', async review_mode => {
    const review = { metadata: { ...hit(1).metadata, publication_type: ['review'] } };
    respond(page([review, hit(2)], 4, nextUrl));
    const first = await call('inspire_search', { query: 'test', size: 2, review_mode });
    expect(first).toMatchObject({ total: 4, next_url: nextUrl, review: { retained: 2, excluded: 0 } });
    if (review_mode !== 'mixed') expect(first.review.classification).toBe('diagnostic');
    expect(first.papers.map((p: { recid: string }) => p.recid)).toEqual(['1', '2']);
    respond(page([hit(3), hit(4)], 4));
    const second = await call('inspire_search_next', { next_url: first.next_url, review_mode });
    expect(second).toMatchObject({ total: 4, has_more: false, review: { retained: 2, excluded: 0 } });
    respond(page([]));
    expect(await call('inspire_search', { query: 'empty', review_mode })).toMatchObject({
      total: 0, review: { retained: 0, excluded: 0 },
    });
  });
});

describe('project-scoped acquisition and pinned offline replay', () => {
  it('distinguishes memory, disk and provider calls and keeps a previous response immutable after refresh', async () => {
    const projectB = makeProjectRoot(tmp, 'other');
    const initial = page([hit(71)]);
    respond(initial);
    const inline = await call('inspire_search', { query: 'test', size: 2 });
    const warm = await exportPages('warm');
    const first = indexOf(warm).calls[0];
    expect(first).toMatchObject({
      source: 'memory', cache_hit: true, representation: 'client_projection', fetched_at: inline.acquisition.fetched_at,
      provider_json_sha256: digest(JSON.stringify(initial)), request_url: requests()[0].href,
    });
    const file = readProjectFile(root, first.response_path);
    const record = JSON.parse(file);
    expect(record.response.papers[0].recid).toBe('71');
    expect(record.response.hits).toBeUndefined();
    expect(first.response_sha256).toBe(digest(JSON.stringify(record.response)));
    expect(first.response_file_sha256).toBe(digest(file));
    respond(page([hit(72)]));
    const other = await exportPages('cold', { project_root: projectB });
    expect(indexOf(other, projectB).calls[0]).toMatchObject({ source: 'network', cache_hit: false });
    expect(JSON.parse(readProjectFile(projectB, other.export_path)).recid).toBe('72');
    clearAllCaches();
    const second = await exportPages('disk');
    expect(indexOf(second).calls[0]).toMatchObject({
      source: 'disk', cache_hit: true, response_sha256: first.response_sha256, fetched_at: first.fetched_at,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    respond(page([hit(73)]));
    const fresh = await call('inspire_search', { query: 'test', output_dir: 'fresh', max_results: 10, size: 2, refresh: true });
    expect(indexOf(fresh).calls[0]).toMatchObject({ source: 'network', cache_hit: false });
    expect(JSON.parse(readProjectFile(root, fresh.export_path)).recid).toBe('73');
    clearAllCaches();
    const replay = await exportPages('replay', { replay: warm.replay });
    expect(indexOf(replay).calls[0]).toMatchObject({ source: 'replay', fetched_at: first.fetched_at, response_sha256: first.response_sha256 });
    expect(JSON.parse(readProjectFile(root, replay.export_path)).recid).toBe('71');
    expect(readProjectFile(root, first.response_path)).toBe(file);
    const live = await exportPages('unchanged');
    expect(JSON.parse(readProjectFile(root, live.export_path)).recid).toBe('73');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not cache caller mutations or restore a stale BAI after a failed refresh', async () => {
    respond(hit(81));
    const paper = await api.getPaper('81');
    paper.title = 'Changed';
    expect((await api.getPaper('81')).title).toBe('Work 81');
    respond(author(721, 'Previous.1'));
    respond(page([hit(80)]));
    const search = await api.search('a:721');
    search.papers[0].title = 'Changed';
    expect((await api.search('a:721')).papers[0].title).toBe('Work 80');
    respond({}, 503);
    respond(page([]));
    expect((await api.search('a:721', { refresh: true })).warning).toBeTruthy();
    respond(author(721, 'Restored.1'));
    respond(page([hit(82)]));
    expect((await api.search('a:721')).papers[0].recid).toBe('82');
    expect(requests().at(-1)?.searchParams.get('q')).toBe('a:Restored.1');
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('resolves numeric authors before selecting a snapshot and binds every request to the effective query', async () => {
    const args = { query: 'a:721 and t:sample' };
    respond({}, 503);
    respond(page([]));
    const degraded = await exportPages('degraded', args);
    expect(degraded.summary).toMatchObject({ coverage_complete: false, warnings_total: 1 });
    const origin = indexOf(degraded);
    expect(origin.author_lookups).toMatchObject([{ recid: '721', outcome: 'unresolved', source: 'network' }]);
    clearAllCaches();
    respond(author(721, 'Sample.Author.1'));
    respond(page([hit(88)]));
    const restored = await exportPages('restored', args);
    const index = indexOf(restored);
    expect(index.author_lookups).toMatchObject([{ recid: '721', outcome: 'resolved', source: 'network', bai: 'Sample.Author.1' }]);
    expect(index.calls[0].request_hash).not.toBe(origin.calls[0].request_hash);
    expect(index.effective_query).toBe('a:Sample.Author.1 and t:sample*');
    const request = JSON.parse(readProjectFile(root, index.calls[0].request_path)).request;
    expect(request.url).toBe(requests()[3].href);
    expect(request.effective_query).toBe(requests()[3].searchParams.get('q'));
    expect(restored.summary).toMatchObject({ exported: 1, coverage_complete: true, warnings_total: 0 });
    const inline = await call('inspire_search', { ...args, size: 2 });
    expect(inline.papers[0].recid).toBe('88');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    respond(author(721, 'Sample.Author.2'));
    respond(page([hit(89)]));
    await exportPages('refreshed', { ...args, refresh: true });
    expect(requests()[5].searchParams.get('q')).toBe('a:Sample.Author.2 and t:sample*');
    clearAllCaches();
    const historical = await call('inspire_search', {
      ...args, output_dir: 'historical', size: 2, max_results: 10, replay: degraded.replay,
    });
    expect(historical.summary).toEqual(degraded.summary);
    expect(indexOf(historical).author_lookups).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('rejects mismatched parameters, damaged files, unknown snapshots and mixed modes without fetching', async () => {
    respond(page([hit(9)]));
    const original = await exportPages('source');
    const replay = original.replay;
    await exportPages('mismatch', { query: 'other', replay }, 'INVALID_PARAMS');
    await exportPages('incompatible', { replay, refresh: true }, 'INVALID_PARAMS');
    await exportPages('unknown', { replay: { ...replay, index_sha256: '1'.repeat(64) } }, 'INVALID_PARAMS');
    await call('inspire_search', { query: 'test', replay }, 'INVALID_PARAMS');
    const file = path.join(root, indexOf(original).calls[0].response_path);
    fs.appendFileSync(file, ' ');
    await exportPages('damaged', { replay }, 'UNSAFE_FS');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

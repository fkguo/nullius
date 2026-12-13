import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CitationNetworkParamsSchema, CitationNetworkSchema, ConnectionsResultSchema } from '@nullius/shared';
import { batchGetPapers } from '../../src/api/client.js';
import { InspireBudgetExhausted, withInspireRequestBudget } from '../../src/api/rateLimiter.js';
import { clearAllCaches } from '../../src/cache/memoryCache.js';
import { handleToolCall } from '../../src/tools/index.js';
import { findConnections } from '../../src/tools/research/findConnections.js';
import { analyzeNetwork } from '../../src/tools/research/networkAnalysis.js';
import { NetworkAnalysisToolSchema } from '../../src/tools/research/schemas.js';
import { traceOriginalSource } from '../../src/tools/research/traceSource.js';

// Intercept at fetch, below retries, cache reads, batching and the concurrency queue.
const sent: string[] = [];
const graph = new Map<string, string[]>();
const overrides = new Map<string, () => Response>();
const paper = (id: string) => ({ id, metadata: { control_number: id, titles: [{ title: 'Paper ' + id }] } });
const ref = (id: string) => id ? { record: { $ref: 'https://inspirehep.net/api/literature/' + id } } : {};
const references = (id: string, refs: unknown[]) => Response.json({ id, metadata: { references: refs } });
function offline(raw: string): Response {
  const url = new URL(raw);
  const id = url.pathname.split('/').at(-1)!;
  const query = url.searchParams.get('q');
  const label = query ?? (url.search ? 'refs:' : 'center:') + id;
  sent.push(label);
  const override = overrides.get(label);
  if (override) return override();
  if (!query) return url.search ? references(id, (graph.get(id) ?? []).map(ref)) : Response.json(paper(id));
  const records = query.startsWith('refersto:')
    ? [...graph].filter(([, row]) => row.includes(query.split(':').at(-1)!)).map(([source]) => source)
    : query.split(' or ').map(term => term.split(':').at(-1)!).reverse();
  const hits = records.slice(0, Number(url.searchParams.get('size'))).map(paper);
  return Response.json({ hits: { total: records.length, hits } });
}

beforeEach(() => {
  clearAllCaches();
  sent.length = 0;
  graph.clear();
  overrides.clear();
  vi.stubGlobal('fetch', vi.fn(async (raw: string) => offline(raw)));
});
afterEach(() => { vi.unstubAllGlobals(); });

const pair = { recids: ['301', '302'], include_external: false, max_external_depth: 1 };
const missing = () => new Response(null, { status: 404 });

describe('public reference observations', () => {
  it.each([1, 2])('retains identifiers and page coverage when size is %i', async size => {
    overrides.set('refs:301', () => references('301', [
      { reference: { dois: ['10.1234/a'] } },
      { ...ref('302'), reference: { dois: ['10.1234/b'] } },
    ]));
    const result = await handleToolCall('inspire_literature', { mode: 'get_references', recid: '301', size });
    expect(result.isError).toBeFalsy();
    const page = JSON.parse(result.content[0].text);
    expect(page).toMatchObject({ returned_count: size, unresolved_count: 1, truncated_by_limit: size === 1 });
    expect(page.papers.map((p: { doi: string }) => p.doi)).toEqual(['10.1234/a', '10.1234/b'].slice(0, size));
    expect(result.structuredContent).toEqual(page);
  });
});

describe('internal connectivity and bounded external reach', () => {
  it('counts only links between distinct papers, even when the source also points to itself', async () => {
    graph.set('301', ['301']);
    const self = await findConnections(pair);
    expect(self).toMatchObject({ internal_edges: [], bridge_papers: [], isolated_papers: pair.recids });
    expect(self.reference_lookups[0]).toMatchObject({ status: 'returned', returned_count: 1 });
    clearAllCaches();
    graph.set('301', ['301', '302']);
    const connected = await findConnections(pair);
    expect(connected.internal_edges).toEqual([{ source: '301', target: '302' }]);
    expect(connected.bridge_papers.map(p => p.connections)).toEqual([1, 1]);
    expect(connected.isolated_papers).toEqual([]);
  });

  it.each([0, 1, 2])('distinguishes successful empty lists from %i failed lookups', async count => {
    for (const recid of pair.recids.slice(0, count)) overrides.set('refs:' + recid, missing);
    const result = await findConnections(pair);
    expect(result.isolated_papers).toEqual(count ? [] : pair.recids);
    expect(result.unknown_papers).toEqual(count ? pair.recids : []);
    expect(result.complete).toBe(count === 0);
    expect(result.reference_lookups.map(l => l.status)).toEqual(pair.recids.map((_, i) => i < count ? 'unavailable' : 'returned'));
    expect(ConnectionsResultSchema.parse(result)).toEqual(result);
    if (count) {
      const trace = await traceOriginalSource({ recid: '301', max_depth: 2 });
      expect(trace.trace_chain[0].reference_lookup.status).toBe('unavailable');
    }
  });

  it('keeps known edges and retries only missing lookups after serialization and cache loss', async () => {
    overrides.set('refs:301', missing);
    graph.set('302', ['303', '303']);
    const params = { ...pair, recids: ['301', '302', '303', '304', '304'] };
    const partial = await findConnections(params);
    expect(partial.internal_edges).toEqual([{ source: '302', target: '303' }]);
    expect(partial.unknown_papers).toEqual(['301', '304']);
    expect(partial.bridge_papers.map(p => p.connections)).toEqual([1, 1]);
    expect(sent).toEqual(['refs:301', 'refs:302', 'refs:303', 'refs:304']);
    clearAllCaches();
    overrides.clear();
    sent.length = 0;
    const resumed = await findConnections(params, ConnectionsResultSchema.parse(JSON.parse(JSON.stringify(partial))));
    expect(sent).toEqual(['refs:301']);
    expect(resumed.complete).toBe(true);
    expect(resumed.internal_edges).toEqual(partial.internal_edges);
    expect(resumed.isolated_papers).toEqual(['301', '304']);
  });

  it('never accepts missing or contradictory recovery targets as a complete adjacency list', async () => {
    overrides.set('refs:301', missing);
    graph.set('302', ['301']);
    const partial = await findConnections(pair);
    partial.reference_lookups[1].targets = [];
    partial.internal_edges = [];
    clearAllCaches();
    sent.length = 0;
    overrides.clear();
    const refreshed = await findConnections(pair, partial);
    expect(sent).toEqual(['refs:301', 'refs:302']);
    expect(refreshed.internal_edges).toEqual([{ source: '302', target: '301' }]);
  });

  it('normalizes equivalent digit strings without rounding the record id', async () => {
    const id = '9999999999999999999';
    graph.set('301', [id]);
    const result = await findConnections({ ...pair, recids: ['000301', '301', id] });
    expect(sent).toEqual(['refs:301', 'refs:' + id]);
    expect(result).toMatchObject({ complete: true, internal_edges: [{ source: '301', target: id }], isolated_papers: [] });
  });

  it('queries a shared external hop once and only retries that hop when it failed', async () => {
    graph.set('301', ['401']);
    graph.set('302', ['401']);
    overrides.set('refs:401', missing);
    const params = { ...pair, include_external: true, max_external_depth: 2 };
    const partial = await findConnections(params);
    expect(sent.filter(key => key.startsWith('refs:'))).toEqual(['refs:301', 'refs:302', 'refs:401']);
    expect(partial.complete).toBe(false);
    expect(partial.reference_lookups[2]).toMatchObject({ recid: '401', status: 'unavailable' });
    expect(partial.external_hubs?.map(p => p.recid)).toEqual(['401']);
    // External reach is incomplete but the induced internal graph is known.
    expect(partial.isolated_papers).toEqual(pair.recids);
    clearAllCaches();
    overrides.clear();
    sent.length = 0;
    graph.set('401', ['402']);
    const resumed = await findConnections(params, partial);
    expect(sent.filter(key => key.startsWith('refs:'))).toEqual(['refs:401']);
    expect(resumed.complete).toBe(true);
    expect(resumed.external_hubs?.map(p => p.recid)).toEqual(['401', '402']);
  });

  it('does not confuse missing hub titles with missing adjacency', async () => {
    graph.set('301', ['401']);
    graph.set('302', ['401']);
    overrides.set('recid:401', missing);
    const result = await findConnections({ ...pair, include_external: true });
    expect(result).toMatchObject({ complete: true, external_hubs: [], external_hubs_missing_metadata: ['401'] });
  });

  it.each([
    ['missing record identity', { metadata: { references: [] } }],
    ['changed record identity', { id: '999', metadata: { references: [] } }],
    ['missing list', { id: '301', metadata: {} }],
    ['malformed list', { id: '301', metadata: { references: 'bad' } }],
  ])('leaves isolation unknown on a 200 response with %s', async (_, data) => {
    overrides.set('refs:301', () => Response.json(data));
    const partial = await findConnections(pair);
    expect(partial).toMatchObject({ complete: false, unknown_papers: pair.recids, isolated_papers: [] });
    expect(partial.reference_lookups[0].status).toBe('unavailable');
  });

  it('distinguishes unresolvable targets from empty lists; incomplete reads never satisfy a retry', async () => {
    overrides.set('refs:301', () => references('301', [
      {}, { record: { $ref: 'https://inspirehep.net/api/authors/302' } },
      { ...ref('302'), reference: { control_number: 309 } },
      { reference: { control_number: 'not-a-record' } }, null,
    ]));
    const partial = await findConnections(pair);
    expect(partial).toMatchObject({ complete: false, internal_edges: [], unknown_papers: pair.recids, isolated_papers: [] });
    expect(partial.reference_lookups[0]).toMatchObject({ status: 'returned', returned_count: 5, unresolved_count: 5 });
    overrides.clear();
    graph.set('301', ['302']);
    const resumed = await findConnections(pair, partial);
    expect(sent).toEqual(['refs:301', 'refs:302', 'refs:301']);
    expect(resumed).toMatchObject({ complete: true, internal_edges: [{ source: '301', target: '302' }] });
  });

  it('retains resolved edges from a truncated provider page and records the same gap on a trace', async () => {
    overrides.set('refs:301', () => Response.json({
      id: '301', metadata: { references: [ref('302')] }, links: { next: 'not-followed' },
    }));
    const partial = await findConnections({ ...pair, recids: ['301', '302', '303'] });
    expect(partial).toMatchObject({ complete: false, unknown_papers: ['303'], internal_edges: [{ source: '301', target: '302' }] });
    expect(partial.reference_lookups[0]).toMatchObject({ status: 'returned', truncated_by_limit: true });
    const trace = await traceOriginalSource({ recid: '301', max_depth: 2 });
    expect(trace.trace_chain[0].reference_lookup).toMatchObject({ status: 'returned', truncated_by_limit: true });
  });
});

async function citation(seed: string, budget: number, direction: 'refs' | 'citations' | 'both' = 'both', depth = 1, limit = 20) {
  const result = await analyzeNetwork({
    mode: 'citation', seed, options: { depth, direction, max_api_calls: budget, limit_per_layer: limit },
  });
  return result.citation!;
}

describe('directional citation evidence and per-request sends', () => {
  it.each([1, 2, 3])('accounts for center, expansion and optional metadata within %i sends', async budget => {
    graph.set('501', ['502']);
    const result = await citation('501', budget, 'refs');
    expect(sent).toEqual(['center:501', 'refs:501', 'recid:502'].slice(0, budget));
    expect(result.api_calls_used).toBe(sent.length);
    expect(result.cache_hits).toBe(0);
    expect(result.api_calls_skipped).toBe(budget === 3 ? 0 : 1);
    expect(result.nodes.map(n => n.recid)).toEqual(budget > 1 ? ['501', '502'] : ['501']);
    if (budget === 1) expect(result.lookups[0]).toMatchObject({ status: 'not_requested', reason: 'budget_exhausted' });
    if (budget === 2) expect(result.key_paper_lookup).toMatchObject({ status: 'not_requested', reason: 'budget_exhausted' });
    if (budget === 3) expect(result.key_papers.map(p => p.recid)).toEqual(['502']);
  });

  it.each(['refs', 'citations', 'both', 'neither'])('queries the independent direction when %s fail', async failure => {
    graph.set('403', ['404']);
    graph.set('405', ['403']);
    const refsFail = failure === 'refs' || failure === 'both';
    const citesFail = failure === 'citations' || failure === 'both';
    if (refsFail) overrides.set('refs:403', missing);
    if (citesFail) overrides.set('refersto:recid:403', missing);
    const result = await citation('403', 3);
    expect(sent).toEqual(['center:403', 'refs:403', 'refersto:recid:403']);
    expect(result.api_calls_used).toBe(sent.length);
    expect(result.lookups).toMatchObject([
      { recid: '403', direction: 'refs', status: refsFail ? 'unavailable' : 'returned' },
      { recid: '403', direction: 'citations', status: citesFail ? 'unavailable' : 'returned' },
    ]);
    expect(result.nodes.map(p => p.recid)).toEqual(['403', ...(refsFail ? [] : ['404']), ...(citesFail ? [] : ['405'])]);
  });

  it('records an unqueried direction separately from a successful zero', async () => {
    const result = await citation('501', 2);
    expect(sent).toEqual(['center:501', 'refs:501']);
    expect(result.lookups).toMatchObject([
      { direction: 'refs', status: 'returned', returned_count: 0 },
      { direction: 'citations', status: 'not_requested', reason: 'budget_exhausted' },
    ]);
  });

  it('retains the observed graph when optional metadata fails', async () => {
    graph.set('501', ['502']);
    overrides.set('recid:502', missing);
    const result = await citation('501', 3, 'refs');
    expect(result.nodes.map(n => n.recid)).toEqual(['501', '502']);
    expect(result.key_paper_lookup).toMatchObject({ status: 'unavailable', missing_recids: ['502'] });
    expect(result.api_calls_used).toBe(sent.length);
  });

  it('does not charge cached center, adjacency or summaries to a later request', async () => {
    graph.set('501', ['502']);
    await citation('501', 4);
    sent.length = 0;
    const warm = await citation('501', 1);
    expect(sent).toEqual([]);
    expect(warm).toMatchObject({ api_calls_used: 0, cache_hits: 4, api_calls_skipped: 0 });
    expect(warm.key_papers.map(p => p.recid)).toEqual(['502']);
  });

  it('debits every attempt, including a rate-limit retry', async () => {
    let first = true;
    overrides.set('refs:501', () => {
      if (!first) return references('501', [ref('502')]);
      first = false;
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
    });
    const result = await citation('501', 3);
    expect(sent).toEqual(['center:501', 'refs:501', 'refs:501']);
    expect(result.api_calls_used).toBe(sent.length);
    expect(result.lookups[1]).toMatchObject({ direction: 'citations', status: 'not_requested' });
    expect(result.nodes.map(n => n.recid)).toEqual(['501', '502']);
  });

  it('retains the independent budget of concurrent graphs across the shared queue', async () => {
    for (const seed of ['1', '2']) graph.set(seed, ['1', '2', '3', '4', '5', '6'].map(n => seed + n));
    const graphs = await Promise.all([citation('1', 5, 'refs', 2), citation('2', 7, 'refs', 2)]);
    for (const [i, result] of graphs.entries()) {
      const calls = sent.filter(s => s.split(':')[1].startsWith(String(i + 1))).length;
      expect(calls).toBe([5, 7][i]);
      expect(result.api_calls_used).toBe(calls);
      expect(result.lookups).toHaveLength(7);
    }
    // Local budget refusals must not trip the shared provider circuit breaker.
    expect((await citation('9', 2, 'refs')).api_calls_used).toBe(2);
  });

  it('charges each metadata batch and reports each cache hit or skipped batch separately', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => String(i + 1));
    const errors: unknown[] = [];
    const read = (limit: number) => withInspireRequestBudget(limit, async budget => {
      const papers = await batchGetPapers(ids, error => errors.push(error));
      return { budget, records: papers.map(p => p.recid) };
    });
    expect(await read(1)).toMatchObject({ budget: { sent: 1, skipped: 2, cache_hits: 0 }, records: ids.slice(0, 25) });
    expect(sent).toHaveLength(1);
    expect(errors).toHaveLength(2);
    expect(errors.every(error => error instanceof InspireBudgetExhausted)).toBe(true);
    expect(await read(2)).toMatchObject({ budget: { sent: 2, skipped: 0, cache_hits: 25 }, records: ids });
    expect(await read(1)).toMatchObject({ budget: { sent: 0, skipped: 0, cache_hits: 51 }, records: ids });
    expect(sent).toHaveLength(3);
  });

  it('does not relabel a failed attempt as never attempted when its retry would exceed the allowance', async () => {
    overrides.set('refs:501', () => { throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' }); });
    const result = await citation('501', 3);
    expect(sent).toEqual(['center:501', 'refs:501', 'refs:501']);
    expect(result).toMatchObject({ api_calls_used: 3, api_calls_skipped: 2 });
    expect(result.lookups).toMatchObject([
      { direction: 'refs', status: 'unavailable' },
      { direction: 'citations', status: 'not_requested', reason: 'budget_exhausted' },
    ]);
  });

  it('keeps the send count on an unavailable center, without an implicit redirect or retry', async () => {
    overrides.set('center:501', () => new Response(null, { status: 429 }));
    await expect(citation('501', 1)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', data: { status: 429, api_calls_used: 1, api_calls_skipped: 1, cache_hits: 0 },
    });
    expect(sent).toEqual(['center:501']);
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'manual' }));
  });

  it('separates a page cutoff from a skipped traversal branch and a zero-depth stop', async () => {
    graph.set('501', ['502', '503']);
    graph.set('504', ['501']);
    graph.set('505', ['501']);
    const result = await citation('501', 8, 'both', 2, 1);
    expect(result.lookups.slice(0, 2)).toMatchObject([
      { direction: 'refs', returned_count: 1, truncated_by_limit: true },
      { direction: 'citations', returned_count: 1, truncated_by_limit: true },
    ]);
    expect(result.lookups.filter(l => l.recid === '504')).toMatchObject([
      { direction: 'refs', status: 'not_requested', reason: 'layer_limit' },
      { direction: 'citations', status: 'not_requested', reason: 'layer_limit' },
    ]);
    expect(sent).not.toContain('refs:504');
    const center = await citation('601', 2, 'refs', 0);
    expect(center.lookups).toMatchObject([{ recid: '601', status: 'not_requested', reason: 'depth_limit' }]);
    expect(center.api_calls_used).toBe(1);
  });

  it('refuses to silently ignore a send budget on an unsupported network mode', async () => {
    await expect(analyzeNetwork({
      mode: 'collaboration', seed: 'example', options: { max_api_calls: 1 },
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(sent).toEqual([]);
  });

  it('accepts digit-string budgets and rejects malformed traversal bounds before dispatch', () => {
    const input = { mode: 'citation', seed: '1' };
    expect(NetworkAnalysisToolSchema.parse({ ...input, options: { max_api_calls: '2' } }).options?.max_api_calls).toBe(2);
    for (const extra of [{ limit: 0 }, { options: { depth: -1 } }, { options: { limit_per_layer: 0 } },
      { options: { max_api_call: 1 } }]) {
      expect(NetworkAnalysisToolSchema.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  });

  it('caps the incoming search page while allowing a larger local reference slice', async () => {
    await expect(citation('501', 3, 'both', 1, 1001)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(sent).toEqual([]);
    expect((await citation('501', 3, 'refs', 1, 1001)).api_calls_used).toBe(2);
  });

  it.each([0, -1, 1.5, 'bad', null])('rejects a malformed explicit allowance of %s', budget => {
    expect(NetworkAnalysisToolSchema.safeParse({ mode: 'citation', seed: '1', options: { max_api_calls: budget } }).success).toBe(false);
  });
});

describe('one unit of weight per distinct directed edge', () => {
  it.each(['refs', 'both', 'permuted'] as const)('gives the same scores and rank order for the same graph (%s)', async mode => {
    graph.set('701', mode === 'permuted' ? ['703', '702'] : ['702', '703']);
    graph.set('702', mode === 'permuted' ? ['704', '703'] : ['703', '704']);
    const result = await citation('701', 10, mode === 'refs' ? 'refs' : 'both', 2);
    const scores = new Map(result.nodes.map(n => [n.recid, n.pagerank]));
    // Exact stationary distribution of the four-node stochastic matrix.
    [1600, 2280, 3249, 2569].forEach((numerator, i) =>
      expect(Math.abs(scores.get(String(701 + i))! - numerator / 9698)).toBeLessThan(6e-10));
    expect(result.key_papers.map(p => p.recid)).toEqual(['703', '704', '702']);
    expect(result.edges).toHaveLength(4);
    for (const edge of result.edges) {
      const twice = mode !== 'refs' && edge.target !== '704';
      expect([...edge.discovered_via].sort()).toEqual(twice ? ['citations', 'refs'] : ['refs']);
    }
  });

  it('does not collapse a genuine reverse citation into its opposite', async () => {
    graph.set('701', ['702']);
    graph.set('702', ['701']);
    const result = await citation('701', 6, 'both', 2);
    expect(result.edges.map(e => [e.source, e.target])).toEqual([['701', '702'], ['702', '701']]);
    expect(result.nodes.map(n => n.pagerank)).toEqual([0.5, 0.5]);
    for (const edge of result.edges) expect([...edge.discovered_via].sort()).toEqual(['citations', 'refs']);
  });
});

describe('PageRank and the published citation graph contract', () => {
  it.each([0, 1, 2])('conserves rank on a chain to depth %i and preserves the complete public graph', async depth => {
    graph.set('701', ['702']);
    graph.set('702', ['703']);
    const response = await handleToolCall('inspire_network_analysis', {
      mode: 'citation', seed: '701', options: { depth, direction: 'refs', max_api_calls: 6 },
    });
    expect(response.isError).toBeFalsy();
    const graphResult = JSON.parse(response.content[0].text).citation;
    const expected = [[1], [20 / 57, 37 / 57], [400 / 2169, 740 / 2169, 343 / 723]][depth];
    const ranks = graphResult.nodes.map((node: { pagerank: number }) => node.pagerank);
    expect(ranks).toHaveLength(expected.length);
    expected.forEach((value, i) => expect(Math.abs(ranks[i] - value)).toBeLessThan(6e-10));
    expect(ranks.reduce((a: number, b: number) => a + b, 0)).toBeCloseTo(1, 13);
    expect(CitationNetworkParamsSchema.parse({ recid: '701', depth }).depth).toBe(depth);
    expect(CitationNetworkSchema.parse(graphResult)).toEqual(graphResult);
  });

  it('converges on a two-cycle fed by a third record even though mass is already conserved', async () => {
    graph.set('701', ['702']);
    graph.set('702', ['701']);
    graph.set('703', ['702']);
    const result = await citation('701', 8, 'both', 2);
    const scores = new Map(result.nodes.map(node => [node.recid, node.pagerank]));
    // A fixed twenty steps still oscillate about the steady state on this graph.
    [343 / 740, 18 / 37, 1 / 20].forEach((expected, i) =>
      expect(Math.abs(scores.get(String(701 + i))! - expected)).toBeLessThan(6e-10));
  });

  it('retains failure and budget observations through shared validation', async () => {
    overrides.set('refs:501', missing);
    const result = await citation('501', 2);
    expect(CitationNetworkSchema.parse(result)).toEqual(result);
    expect(CitationNetworkSchema.safeParse({ ...result, lookups: undefined }).success).toBe(false);
    expect(CitationNetworkSchema.safeParse({ ...result, nodes: [{ ...result.nodes[0], pagerank: -1 }] }).success).toBe(false);
  });
});

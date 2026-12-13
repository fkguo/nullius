/**
 * Citation Network Analysis
 */

import * as api from '../../api/client.js';
import {
  type CitationNetwork as CitationNetworkResult, type Edge as NetworkEdge,
  type NetworkNode, type PaperSummary, invalidParams, McpError, upstreamError,
} from '@nullius/shared';
import { InspireBudgetExhausted, withInspireRequestBudget } from '../../api/rateLimiter.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface CitationNetworkParams {
  recid: string;
  depth?: number;              // default 2; zero returns only the center
  direction?: 'refs' | 'citations' | 'both';
  limit_per_layer?: number;    // default 20
  max_api_calls?: number;      // default 10
}

export type { CitationNetworkResult, NetworkEdge, NetworkNode };

type Lookup = CitationNetworkResult['lookups'][number];
type Direction = Lookup['direction'];
type Failure =
  | { status: 'unavailable'; error: string }
  | { status: 'not_requested'; reason: 'budget_exhausted' | 'layer_limit' | 'depth_limit' | 'no_candidates' };

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const BATCH_SIZE = 5;

// ─────────────────────────────────────────────────────────────────────────────
// PageRank Algorithm
// ─────────────────────────────────────────────────────────────────────────────

function computePageRank(
  nodes: Map<string, NetworkNode>,
  edges: NetworkEdge[],
): Map<string, number> {
  const damping = 0.85;
  const n = nodes.size;
  if (n === 0) return new Map();

  let ranks = new Map<string, number>();
  const outDegree = new Map<string, number>();
  // Pre-build adjacency list for incoming edges: target -> [source1, source2, ...]
  const inEdges = new Map<string, string[]>();

  // Initialize ranks and build adjacency structures
  for (const id of nodes.keys()) {
    ranks.set(id, 1 / n);
    outDegree.set(id, 0);
    inEdges.set(id, []);
  }
  for (const edge of edges) {
    outDegree.set(edge.source, (outDegree.get(edge.source) || 0) + 1);
    // Build incoming edge list
    const incoming = inEdges.get(edge.target);
    if (incoming) {
      incoming.push(edge.source);
    } else {
      inEdges.set(edge.target, [edge.source]);
    }
  }

  // A record without observed outgoing edges redistributes its full mass
  // uniformly, just like the teleport distribution. The graph is bounded by
  // the requested traversal, so a sink need not lack real-world references.
  const dangling = [...nodes.keys()].filter(id => outDegree.get(id) === 0);
  // With damping 0.85 the update contracts in L1. A change of 1e-10
  // bounds the remaining L1 error by 5.67e-10 in exact arithmetic.
  for (let i = 0; i < 160; i++) {
    const sinkMass = dangling.reduce((sum, id) => sum + ranks.get(id)!, 0);
    const baseline = (1 - damping + damping * sinkMass) / n;
    const next = new Map<string, number>();
    let change = 0;
    for (const id of nodes.keys()) {
      let incoming = 0;
      for (const src of inEdges.get(id)!) {
        incoming += ranks.get(src)! / outDegree.get(src)!;
      }
      const rank = baseline + damping * incoming;
      change += Math.abs(rank - ranks.get(id)!);
      next.set(id, rank);
    }
    ranks = next;
    if (change <= 1e-10) break;
  }

  return ranks;
}

function failure(error: unknown): Failure {
  if (error instanceof InspireBudgetExhausted && !error.duringRetry) {
    return { status: 'not_requested', reason: 'budget_exhausted' };
  }
  return { status: 'unavailable', error: error instanceof Error ? error.message : String(error) };
}

async function readDirection(
  recid: string, direction: Direction, limit: number,
): Promise<{ lookup: Lookup; papers: PaperSummary[] }> {
  try {
    const result = direction === 'refs'
      ? await api.getReferencePage(recid, limit)
      : await api.getCitations(recid, { size: limit });
    const papers = result.papers.slice(0, limit);
    return {
      papers,
      lookup: {
        recid, direction, status: 'returned', returned_count: papers.length,
        unresolved_count: papers.filter(p => !p.recid).length,
        truncated_by_limit: 'truncated_by_limit' in result
          ? result.truncated_by_limit
          : result.has_more || result.total > papers.length,
      },
    };
  } catch (error) {
    return { lookup: { recid, direction, ...failure(error) }, papers: [] };
  }
}

export async function buildCitationNetwork(
  params: CitationNetworkParams
): Promise<CitationNetworkResult> {
  const {
    depth = 2, direction = 'both', limit_per_layer: limit = 20, max_api_calls = 10,
  } = params;
  if (!Number.isSafeInteger(depth) || depth < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw invalidParams('Citation depth must be a nonnegative integer and the per-layer limit must be a positive integer');
  }
  if (depth && direction !== 'refs' && limit > 1000) {
    throw invalidParams('INSPIRE supports at most 1000 incoming citations per page');
  }
  const directions: Direction[] = direction === 'both' ? ['refs', 'citations'] : [direction];

  return withInspireRequestBudget(max_api_calls, async budget => {
    const nodes = new Map<string, NetworkNode>();
    const edgesByPair = new Map<string, NetworkEdge>();
    const lookups: Lookup[] = [];
    const usage = () => ({
      api_calls_used: budget.sent, api_calls_skipped: budget.skipped, cache_hits: budget.cache_hits,
    });
    const center = await api.getPaper(params.recid).catch((error: unknown) => {
      // Even a graph without a usable center may have consumed several sends.
      if (error instanceof McpError) {
        const details = error.data && typeof error.data === 'object' ? error.data : {};
        throw new McpError(error.code, error.message, { ...details, ...usage() });
      }
      throw upstreamError(error instanceof Error ? error.message : String(error), usage());
    });
    const root = center.recid!;
    nodes.set(root, {
      recid: root, title: center.title, authors: center.authors, year: center.year,
      citation_count: center.citation_count, depth: 0, pagerank: 0,
    });

    function skip(id: string, reason: 'depth_limit' | 'layer_limit') {
      for (const direction of directions) lookups.push({ recid: id, direction, status: 'not_requested', reason });
    }

    if (!depth) skip(root, 'depth_limit');
    let layer = [root];
    for (let d = 1; d <= depth && layer.length; d++) {
      const next: string[] = [];
      for (let i = 0; i < layer.length; i += BATCH_SIZE) {
        const batch = layer.slice(i, i + BATCH_SIZE);
        // A failed reference query must not suppress the incoming direction.
        // Try even after the last send, since an answer may already be cached.
        const rows = await Promise.all(batch.map(async id => {
          const observations = [];
          for (const via of directions) observations.push(await readDirection(id, via, limit));
          return observations;
        }));
        for (const { lookup, papers } of rows.flat()) {
          lookups.push(lookup);
          const { recid, direction: via } = lookup;
          for (const paper of papers) {
            const id = paper.recid;
            if (!id) continue;
            const [source, target] = via === 'refs' ? [recid, id] : [id, recid];
            const key = source + ':' + target;
            const edge = edgesByPair.get(key);
            if (edge) {
              if (!edge.discovered_via.includes(via)) edge.discovered_via.push(via);
              if (via === 'refs') edge.type = 'cites';
            } else {
              edgesByPair.set(key, { source, target, type: via === 'refs' ? 'cites' : 'cited_by', discovered_via: [via] });
            }
            if (!nodes.has(id)) {
              nodes.set(id, {
                recid: id, title: paper.title || 'Unknown', authors: paper.authors, year: paper.year,
                citation_count: paper.citation_count, depth: d, pagerank: 0,
              });
              next.push(id);
            }
          }
        }
      }
      if (d < depth) {
        for (const id of next.slice(limit)) skip(id, 'layer_limit');
      }
      layer = next.slice(0, limit);
    }

    const edges = [...edgesByPair.values()];
    for (const [id, score] of computePageRank(nodes, edges)) nodes.get(id)!.pagerank = score;
    const top = [...nodes.values()]
      .filter(node => node.recid !== root)
      .sort((a, b) => b.pagerank - a.pagerank || a.recid.localeCompare(b.recid, 'en', { numeric: true }))
      .slice(0, 10)
      .map(n => n.recid);
    let enrichment: Failure | { status: 'returned' } = top.length
      ? { status: 'returned' } : { status: 'not_requested', reason: 'no_candidates' };
    const key_papers = top.length
      ? await api.batchGetPapers(top, error => { enrichment = failure(error); }) : [];
    const found = new Set(key_papers.map(p => p.recid));
    return {
      center, nodes: [...nodes.values()], edges, key_papers, lookups,
      key_paper_lookup: { ...enrichment, missing_recids: top.filter(id => !found.has(id)) },
      ...usage(),
    };
  });
}

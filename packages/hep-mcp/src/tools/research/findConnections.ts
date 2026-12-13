/** Citation relationships induced by a paper set, with optional external reach. */
import * as api from '../../api/client.js';
import { normalizeLiteratureRecid } from '../../api/literatureIdentity.js';
import {
  type FindConnectionsParams,
  type ConnectionsResult,
  type PaperSummary,
  ConnectionsResultSchema,
  FindConnectionsParamsSchema,
  invalidParams,
} from '@nullius/shared';

export type { FindConnectionsParams, ConnectionsResult };

const BATCH_SIZE = 5;
type Lookup = ConnectionsResult['reference_lookups'][number];
type Observation = Lookup & { targets: NonNullable<Lookup['targets']> };

function complete(lookup: Lookup): lookup is Observation {
  return lookup.status === 'returned' && lookup.error === undefined
    && lookup.unresolved_count === 0 && !lookup.truncated_by_limit
    && lookup.targets?.length === lookup.returned_count
    && lookup.targets.every(target => normalizeLiteratureRecid(target.recid) === target.recid);
}

async function observe(recid: string): Promise<Observation> {
  try {
    const { papers, truncated_by_limit } = await api.getReferencePage(recid);
    const targets = papers.flatMap(p => p.recid ? [{ recid: p.recid, title: p.title }] : []);
    return {
      recid, status: 'returned', returned_count: papers.length, targets,
      unresolved_count: papers.length - targets.length, truncated_by_limit,
    };
  } catch (error) {
    return {
      recid, status: 'unavailable', error: error instanceof Error ? error.message : String(error),
      targets: [], returned_count: 0, unresolved_count: 0, truncated_by_limit: false,
    };
  }
}

/**
 * Only the workflow may supply prior observations, after verifying the input
 * binding and receipt. Derive every summary again from the reachable lists.
 */
export async function findConnections(
  params: FindConnectionsParams,
  previous?: ConnectionsResult,
): Promise<ConnectionsResult> {
  const validated = FindConnectionsParamsSchema.parse(params);
  const recids = [...new Set(validated.recids.map(raw => {
    const recid = normalizeLiteratureRecid(raw);
    if (!recid) throw invalidParams('Invalid INSPIRE literature record number', { recid: raw });
    return recid;
  }))];
  const seeds = new Set(recids);
  const prior = previous === undefined ? undefined : ConnectionsResultSchema.parse(previous);
  const reusable = new Map<string, Observation>();
  if (prior && !prior.complete) {
    for (const lookup of prior.reference_lookups) {
      if (complete(lookup)) reusable.set(lookup.recid, lookup);
    }
  }
  const observed = new Map<string, Observation>();

  // Each record is read at most once across seeds, traversal depths and paths.
  // A failed lookup remains a gap until a separate attempt.
  async function read(frontier: string[]) {
    const pending = frontier.filter(id => !observed.has(id));
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map(id => reusable.get(id) ?? observe(id)));
      for (const lookup of results) observed.set(lookup.recid, lookup);
    }
  }

  await read(recids);
  const internal_edges: ConnectionsResult['internal_edges'] = [];
  const counts = new Map<string, number>();
  const titles = new Map<string, string>();
  const internalComplete = [...observed.values()].every(complete);
  for (const source of recids) {
    const seen = new Set<string>();
    for (const { recid: target, title } of observed.get(source)!.targets) {
      // A record pointing to itself is still an observed reference, but
      // cannot connect it to another paper or make it a bridge.
      if (target === source || !seeds.has(target) || seen.has(target)) continue;
      seen.add(target);
      titles.set(target, title);
      internal_edges.push({ source, target });
      counts.set(source, (counts.get(source) ?? 0) + 1);
      counts.set(target, (counts.get(target) ?? 0) + 1);
    }
  }

  const bridge_papers = [...counts.entries()]
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([recid, connections]) => ({ recid, title: titles.get(recid) ?? 'Unknown', connections }));
  // One gap can hide an incoming edge to any apparently unconnected seed.
  const unconnected = recids.filter(id => !counts.has(id));
  const hubs = validated.include_external
    ? await externalHubs(seeds, validated.max_external_depth, read, observed, prior?.external_hubs)
    : {};
  const allComplete = [...observed.values()].every(complete);
  return {
    internal_edges, bridge_papers,
    isolated_papers: internalComplete ? unconnected : [],
    unknown_papers: internalComplete ? [] : unconnected,
    complete: allComplete,
    // Only failed attempts need the target lists for verified recovery.
    reference_lookups: [...observed.values()].map(({ targets, ...lookup }) =>
      allComplete ? lookup : { ...lookup, targets }),
    ...hubs,
  };
}

async function externalHubs(
  seeds: Set<string>,
  maxDepth: number,
  read: (frontier: string[]) => Promise<void>,
  observed: Map<string, Observation>,
  previous: PaperSummary[] = [],
) {
  const reach = new Map<string, { count: number; minDepth: number }>();
  for (const seed of seeds) {
    const visited = new Set<string>();
    let frontier = [seed];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      await read(frontier);
      const next: string[] = [];
      for (const source of frontier) {
        for (const { recid } of observed.get(source)!.targets) {
          if (seeds.has(recid) || visited.has(recid)) continue;
          visited.add(recid);
          next.push(recid);
          const stats = reach.get(recid);
          reach.set(recid, {
            count: (stats?.count ?? 0) + 1,
            minDepth: Math.min(stats?.minDepth ?? depth, depth),
          });
        }
      }
      frontier = next;
    }
  }

  const ids = [...reach.entries()]
    .filter(([, stats]) => stats.count >= 2)
    .sort(([, a], [, b]) => (b.count - a.count) || (a.minDepth - b.minDepth))
    .slice(0, 10)
    .map(([id]) => id);
  const known = new Map(previous.map(p => [p.recid, p]));
  const pending = ids.filter(id => !known.has(id));
  if (pending.length) {
    // Optional enrichment cannot invalidate an observed relationship.
    const papers = await api.batchGetPapers(pending, () => {});
    for (const paper of papers) known.set(paper.recid, paper);
  }
  const missing = ids.filter(id => !known.has(id));
  return {
    external_hubs: ids.map(id => known.get(id)).filter((p): p is PaperSummary => !!p),
    ...(missing.length ? { external_hubs_missing_metadata: missing } : {}),
  };
}

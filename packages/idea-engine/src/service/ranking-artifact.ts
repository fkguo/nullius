import { payloadHash } from '../hash/payload-hash.js';
import type { IdeaEngineStore } from '../store/engine-store.js';
import { schemaValidationError } from './errors.js';

type Data = Record<string, unknown>;

export function rankingName(at: string, digest: string): string {
  return `ranking-${at.replace(/[^0-9]/g, '')}-${digest.slice(7, 19)}.json`;
}

// Only a pinned, independently reconstructible result may be replayed.
// A missing cache entry is a miss. A missing historical result can be
// restored byte-for-value from its own response without recomputing a rank.
export function checkRanking(store: IdeaEngineStore, result: Data, replay: boolean): boolean {
  const ref = String(result.ranking_artifact_ref);
  const artifact = {
    campaign_id: result.campaign_id,
    generated_at: result.unchanged_since ?? result.generated_at,
    method: result.method,
    ranked_nodes: result.ranked_nodes,
    skipped_nodes: result.skipped_nodes,
    store_digest: result.store_digest,
    ...(result.tie_groups ? { tie_groups: result.tie_groups } : {}),
  };
  const name = rankingName(String(artifact.generated_at), String(artifact.store_digest));
  const campaign = String(artifact.campaign_id);
  const path = store.artifactPath(campaign, 'rankings', name);
  if (ref !== store.portableArtifactRef(path, payloadHash(artifact))) {
    throw schemaValidationError('ranking reference does not match rows, campaign, or snapshot');
  }
  try {
    store.loadArtifactFromRef(ref);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw schemaValidationError(`ranking artifact conflict: ${String(error)}`);
    }
    if (!replay) return false;
    store.writeArtifact(campaign, 'rankings', name, artifact);
  }
  return true;
}

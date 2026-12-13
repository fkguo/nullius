import { IdeaEngineContractCatalog } from './contracts/catalog.js';
import { payloadHash } from './hash/payload-hash.js';
import { assertCommittedPromotion } from './service/campaign-effects.js';
import { PLACEHOLDER_EVIDENCE_URI } from './service/node-shared.js';
import { IdeaEngineStore } from './store/engine-store.js';

// Computation consumers need only the handoff schema, identity and commitment.
// Keep campaign mutation and store internals behind the engine boundary.
export { payloadHash, PLACEHOLDER_EVIDENCE_URI };

let catalog: IdeaEngineContractCatalog | undefined;

export function validateIdeaHandoff(record: Record<string, unknown>): void {
  (catalog ??= new IdeaEngineContractCatalog()).validateAgainstRef('./idea_handoff_c2_v1.schema.json', record, 'IdeaHandoffC2');
}

export function committedHandoffRef(
  projectRoot: string, storeRoot: string, file: string, record: Record<string, unknown>,
): string {
  const store = new IdeaEngineStore(storeRoot, { projectRoot });
  const ref = store.portableArtifactRef(file, payloadHash(record));
  assertCommittedPromotion(store, String(record.campaign_id), ref);
  return ref;
}

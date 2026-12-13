import { payloadHash } from '../hash/payload-hash.js';
import { NodeLogCorruptionError, type IdeaEngineStore } from '../store/engine-store.js';
import { budgetSnapshot } from './budget-snapshot.js';
import { ensureCampaignRunning, loadCampaignWithNodes, setCampaignRunningIfBudgetAvailable, type CampaignRecord } from './campaign-state.js';
import { schemaValidationError } from './errors.js';
import type { IdempotencyRecord } from './idempotency.js';

type Data = Record<string, unknown>;
type Topup = { kind: 'topup'; before: string; delta: Data };
type Promotion = { kind: 'promote'; before: string; after: string; revision: number; ref: string };
type Transition = { kind: 'pause' | 'resume' | 'complete'; before: string };
export type CampaignEffect = Topup | Promotion | Transition;

export function handoffName(nodeId: string, revision: number, hash: string): string {
  return `handoff-${nodeId}-r${revision}-${hash.slice(7)}.json`;
}

function conflict(detail: string): never {
  throw schemaValidationError(`campaign operation conflict: ${detail}`);
}

// The receipt and the budget are one atomic manifest write. The key is
// independent of time, current balance, and any later campaign operations.
export function markCampaignEffect(campaign: CampaignRecord, key: string, hash: string, effect: CampaignEffect): string {
  const operation = payloadHash([effect.kind, key]);
  const receipts = (campaign.operation_receipts ??= {}) as Data;
  if (operation in receipts) conflict('operation already charged');
  receipts[operation] = payloadHash([hash, effect]);
  return operation;
}

export function verifyCampaignEffect(
  store: IdeaEngineStore, id: string, key: string, record: IdempotencyRecord, kind: CampaignEffect['kind'],
): boolean {
  const effect = record.effect;
  if (!effect || effect.kind !== kind) conflict('missing operation proof');
  const { campaign, nodes } = loadCampaignWithNodes(store, id);
  const operation = payloadHash([kind, key]);
  const receipt = (campaign.operation_receipts as Data | undefined)?.[operation];
  const paid = receipt === payloadHash([record.payload_hash, effect]);
  const committed = record.state === 'committed';
  if (!paid && (committed || receipt !== undefined)) conflict('missing or inconsistent operation receipt');
  const result = record.response.payload;
  if (effect.kind !== 'promote') {
    if (paid) return true;
    const before = effect.kind === 'topup' ? campaign.budget : [campaign.status, campaign.operation_receipts ?? {}];
    if (payloadHash(before) !== effect.before) conflict('campaign changed before the operation could be verified');
    return false; // no credit landed; validate the request against the current campaign
  }

  const nodeId = String(result.node_id);
  const ref = String(result.handoff_artifact_ref);
  if (effect.ref !== ref || result.campaign_id !== id) conflict('unexpected handoff reference');
  const current = nodes[nodeId];
  if (!current) conflict('missing node');
  const before = payloadHash(current) === effect.before;
  const promoted = before ? { ...current, revision: effect.revision, updated_at: record.created_at } : current;
  const event = {
    mutation: 'promote', node_id: nodeId, revision: effect.revision, operation_id: operation, handoff_artifact_ref: ref, node: promoted,
  };
  let entries: Data[];
  try {
    entries = store.loadNodeLogEntriesStrict(id);
  } catch (error) {
    if (paid || !(error instanceof NodeLogCorruptionError) || error.kind !== 'torn_final'
        || payloadHash(promoted) !== effect.after || !store.repairTornFinalNodeLogEntry(id, event)) throw error;
    entries = store.loadNodeLogEntriesStrict(id);
  }
  const matches = entries.filter(item => item.operation_id === operation
    || (item.node_id === nodeId && item.revision === effect.revision));
  const logged = matches[0];
  if (matches.length > 1 || (logged && (before || !logged.node || payloadHash(logged.node) !== effect.after
      || payloadHash(logged) !== payloadHash({ ...event, node: logged.node })))) conflict('conflicting promotion event');
  if (!Number.isSafeInteger(current.revision) || (Number(current.revision) > effect.revision
    ? !logged : payloadHash(promoted) !== effect.after)) conflict('node revision diverged');
  if (paid && !logged) conflict('missing committed promotion event');

  let handoff: Data;
  try {
    handoff = store.loadArtifactFromRef(ref);
  } catch (error) {
    if (before && !paid && !logged && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    conflict(`unverifiable handoff: ${String(error)}`);
  }
  const path = store.artifactPath(id, 'handoff', handoffName(nodeId, effect.revision, payloadHash(handoff)));
  if (handoff.node_id !== nodeId || handoff.idea_id !== result.idea_id || handoff.campaign_id !== id
    || handoff.revision !== effect.revision || ref !== store.portableArtifactRef(path, payloadHash(handoff))) {
    conflict('handoff identity or revision mismatch');
  }

  if (!paid) {
    ensureCampaignRunning(campaign);
    if (before) {
      nodes[nodeId] = promoted;
      store.saveNodes(id, nodes);
    }
    if (!logged) store.appendNodeLogEntry(id, event);
    markCampaignEffect(campaign, key, record.payload_hash, effect);
    campaign.usage.steps_used += 1;
    setCampaignRunningIfBudgetAvailable(campaign);
    store.saveCampaign(campaign);
    result.budget_snapshot = budgetSnapshot(campaign);
  }
  return true;
}

/** Resolve a native handoff only after its entire promotion committed.
 * A file published just before a crash is not permission to plan work. */
export function assertCommittedPromotion(store: IdeaEngineStore, id: string, ref: string): void {
  const entries = store.loadIdempotency<Record<string, unknown>>(id);
  const found = Object.entries(entries).filter(([key, value]) =>
    key.startsWith('node.promote:') && value.state === 'committed' && (value.effect as Data | undefined)?.ref === ref);
  if (found.length !== 1) conflict('no unique promotion for handoff');
  const [key, value] = found[0]!;
  const record = value as unknown as IdempotencyRecord;
  if (record.state !== 'committed' || record.response.kind !== 'result') conflict('promotion not committed');
  verifyCampaignEffect(store, id, key.slice('node.promote:'.length), record, 'promote');
}

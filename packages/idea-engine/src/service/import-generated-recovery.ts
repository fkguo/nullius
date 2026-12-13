import { existsSync, readFileSync } from 'fs';
import type { IdeaEngineStore } from '../store/engine-store.js';
import { canonicalJson, payloadHash } from '../hash/payload-hash.js';
import { accountForPublishedNodes, type CampaignRecord } from './campaign-state.js';
import { RpcError } from './errors.js';
import { NOVELTY_DELTA_CLAIM_DELIMITER } from './node-shared.js';

export const IMPORT_GENERATED_METHOD = 'node.import_generated';
export const IMPORT_ARTIFACT_TYPE = 'generation';

/**
 * The idea_node_v1 mutability contract's IMMUTABLE fields. Recovery compares
 * nodes on this projection only: mutable fields (posterior, lifecycle_state,
 * grounding_audit, idea_card, revision, updated_at, ...) may legitimately have
 * moved between the crash and the retry — e.g. an admission run archived the
 * node — and must not be mistaken for import corruption. operator_trace stays
 * immutable except for the separately validated closest-prior rewrite chain.
 */
const IMMUTABLE_NODE_FIELDS = [
  'campaign_id',
  'idea_id',
  'node_id',
  'parent_node_ids',
  'island_id',
  'operator_id',
  'operator_family',
  'origin',
  'operator_trace',
  'rationale_draft',
  'created_at',
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function immutableOperatorTraceProjection(value: unknown): unknown {
  const trace = asRecord(structuredClone(value));
  const inputs = asRecord(trace?.inputs);
  const noveltyDelta = asRecord(inputs?.novelty_delta);
  if (noveltyDelta) {
    delete noveltyDelta.closest_prior;
  }
  if (inputs) {
    delete inputs.provenance_rewrites;
  }
  return trace ?? value;
}

/** Verify the current closest-prior chain against the archived import and its idempotency witnesses. */
function provenanceRewriteChainMatches(
  currentNode: Record<string, unknown>,
  archivedNode: Record<string, unknown>,
  idempotencyRecords: Record<string, Record<string, unknown>>,
  campaignId: string,
  nodeId: string,
): boolean {
  const currentInputs = asRecord(asRecord(currentNode.operator_trace)?.inputs);
  const archivedInputs = asRecord(asRecord(archivedNode.operator_trace)?.inputs);
  const currentNovelty = asRecord(currentInputs?.novelty_delta);
  const archivedNovelty = asRecord(archivedInputs?.novelty_delta);
  const currentValue = currentNovelty?.closest_prior;
  const archivedValue = archivedNovelty?.closest_prior;
  // generation_pack_v1 requires closest_prior. Absence on either side means
  // the archived import or current immutable provenance is corrupt, not an
  // untouched optional field.
  if (typeof currentValue !== 'string' || typeof archivedValue !== 'string') return false;
  if (archivedInputs?.provenance_rewrites !== undefined) return false;

  const history = currentInputs?.provenance_rewrites;
  if (history === undefined) return currentValue === archivedValue;
  if (!Array.isArray(history) || history.length === 0) return false;

  let cursor = archivedValue;
  const idempotencyKeys = new Set<string>();
  for (const rawEntry of history) {
    const entry = asRecord(rawEntry);
    if (
      !entry
      || entry.field !== 'novelty_delta.closest_prior'
      || entry.previous_value !== cursor
      || typeof entry.new_value !== 'string'
      || entry.new_value.length === 0
      || entry.new_value !== entry.new_value.trim()
      || entry.new_value.includes(NOVELTY_DELTA_CLAIM_DELIMITER)
      || typeof entry.reason !== 'string'
      || entry.reason.trim().length === 0
      || typeof entry.rewritten_at !== 'string'
      || entry.rewritten_at.length === 0
      || typeof entry.idempotency_key !== 'string'
      || entry.idempotency_key.length === 0
      || idempotencyKeys.has(entry.idempotency_key)
    ) {
      return false;
    }
    const witness = asRecord(idempotencyRecords[`node.rewrite_provenance:${entry.idempotency_key}`]);
    const response = asRecord(witness?.response);
    const payload = asRecord(response?.payload);
    const responseIdempotency = asRecord(payload?.idempotency);
    if (
      (witness?.state !== 'prepared' && witness?.state !== 'committed')
      || response?.kind !== 'result'
      || payload?.campaign_id !== campaignId
      || payload?.node_id !== nodeId
      || payload?.field !== entry.field
      || payload?.previous_value !== entry.previous_value
      || payload?.new_value !== entry.new_value
      || payload?.updated_at !== entry.rewritten_at
      || responseIdempotency?.idempotency_key !== entry.idempotency_key
      || responseIdempotency?.payload_hash !== witness?.payload_hash
    ) {
      return false;
    }
    idempotencyKeys.add(entry.idempotency_key);
    cursor = entry.new_value;
  }
  return cursor === currentValue;
}

/**
 * Immutable projection excluding the separately verified provenance-rewrite
 * chain. Only use after provenanceRewriteChainMatches on the same node pair.
 */
function immutableNodeProjectionExcludingProvenanceChain(node: Record<string, unknown>): Record<string, unknown> {
  const projection: Record<string, unknown> = {};
  for (const field of IMMUTABLE_NODE_FIELDS) {
    if (node[field] !== undefined) {
      projection[field] = field === 'operator_trace'
        ? immutableOperatorTraceProjection(node[field])
        : node[field];
    }
  }
  return projection;
}

interface ImportedEntry {
  idea_id: string;
  node_id: string;
  operator_family: string;
  operator_id: string;
}

interface ImportArchive {
  engine_assembled: {
    imported_at: string;
    method: string;
    nodes: Record<string, Record<string, unknown>>;
  };
  pack: Record<string, unknown>;
  pack_hash: string;
}

function recoveryConflict(
  campaignId: string,
  message: string,
  details: Record<string, unknown> = {},
): RpcError {
  return new RpcError(-32603, 'internal_error', {
    reason: 'import_recovery_conflict',
    campaign_id: campaignId,
    details: { message, ...details },
  });
}

/** node_ids that already have a `create` entry in the campaign's node log. */
function loggedCreateNodeIds(store: IdeaEngineStore, campaignId: string): Set<string> {
  const logged = new Set<string>();
  const logPath = store.nodesLogPath(campaignId);
  if (!existsSync(logPath)) {
    return logged;
  }
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      if (entry.mutation === 'create' && typeof entry.node_id === 'string') {
        logged.add(entry.node_id);
      }
    } catch {
      // A torn trailing line from a crash mid-append is possible; it can only
      // be the final line and only for an entry we are about to re-append.
      continue;
    }
  }
  return logged;
}

function loadArchiveOrNull(store: IdeaEngineStore, campaignId: string, ref: string): ImportArchive | null {
  try {
    return store.loadArtifactFromRef<Record<string, unknown>>(ref) as unknown as ImportArchive;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return null;
    }
    throw recoveryConflict(campaignId, `pack artifact unreadable: ${String((error as Error).message)}`, {
      pack_artifact_ref: ref,
    });
  }
}

/** The embedded reference pins the input pack. The record separately pins
 * the complete archive, including the assembled nodes that contain the ref. */
function verifyImportArchive(
  campaignId: string, archive: ImportArchive, ref: string, packHash: string, archiveHash: string,
): void {
  if (archive.pack?.campaign_id !== campaignId || archive.pack_hash !== packHash || payloadHash(archive.pack) !== packHash) {
    throw recoveryConflict(campaignId, 'archived pack does not match recorded campaign and pack_hash', {
      pack_artifact_ref: ref,
    });
  }
  if (payloadHash(archive) !== archiveHash) {
    throw recoveryConflict(campaignId, 'archived artifact does not match recorded archive_hash', {
      pack_artifact_ref: ref,
    });
  }
}

function markReplay(payload: Record<string, unknown>, isReplay: boolean): void {
  const idempotency = payload.idempotency;
  if (idempotency && typeof idempotency === 'object' && !Array.isArray(idempotency)) {
    (idempotency as Record<string, unknown>).is_replay = isReplay;
  }
}

export function refreshImportGeneratedReplay(
  store: IdeaEngineStore,
  replayPayload: Record<string, unknown>,
): Record<string, unknown> {
  const payload = structuredClone(replayPayload);
  const campaignId = String(payload.campaign_id ?? '');
  const imported = Array.isArray(payload.imported) ? (payload.imported as ImportedEntry[]) : [];
  const packArtifactRef = String(payload.pack_artifact_ref ?? '');
  const recordedPackHash = String(payload.pack_hash ?? '');
  const recordedArchiveHash = String(payload.archive_hash ?? '');
  if (!campaignId || imported.length === 0 || !packArtifactRef || !recordedPackHash || !recordedArchiveHash) {
    throw recoveryConflict(campaignId || 'unknown', 'recorded import replay payload is malformed');
  }

  const refHash = store.artifactHashFromRef(packArtifactRef);
  if (refHash !== null) {
    if (refHash !== recordedPackHash) {
      throw recoveryConflict(campaignId, 'pack artifact ref hash disagrees with recorded pack_hash', {
        pack_artifact_ref: packArtifactRef,
      });
    }
    const archive = loadArchiveOrNull(store, campaignId, packArtifactRef);
    if (!archive) {
      throw recoveryConflict(campaignId, 'committed generation archive is missing', { pack_artifact_ref: packArtifactRef });
    }
    verifyImportArchive(campaignId, archive, packArtifactRef, recordedPackHash, recordedArchiveHash);
    markReplay(payload, true);
    return payload;
  }

  throw recoveryConflict(campaignId, 'historical generation archives are read-only; original evidence retained');
}

/**
 * Import-specific crash recovery, called from the idempotency layer when a
 * PREPARED node.import_generated record is found on retry.
 *
 * The generic prepared-record handling (delete + fresh re-execution) is only
 * safe when NOTHING landed: a fresh run re-mints node ids, so re-executing on
 * top of partially landed effects would import the same burst twice under new
 * ids. This routine therefore probes all four effect classes recorded by the
 * import (pack artifact + hash, nodes on their immutable projection, one
 * `create` node-log entry per node, derived campaign usage) and COMPLETES the
 * missing ones from the archived pack artifact — never re-minting, never
 * regenerating.
 *
 * Returns:
 * - true  → effects verified/completed; the caller commits and replays.
 * - false → nothing landed at all; the generic fresh re-execution is safe.
 * - throws import_recovery_conflict → a value mismatch that completion cannot
 *   resolve; manual repair required.
 */
export function recoverImportGenerated(
  store: IdeaEngineStore,
  record: { response: { kind: string; payload: Record<string, unknown> } },
): boolean {
  if (record.response.kind !== 'result') {
    return true;
  }
  const payload = record.response.payload;
  const campaignId = String(payload.campaign_id ?? '');
  const imported = Array.isArray(payload.imported) ? (payload.imported as ImportedEntry[]) : [];
  const packArtifactRef = String(payload.pack_artifact_ref ?? '');
  const recordedPackHash = String(payload.pack_hash ?? '');
  const recordedArchiveHash = String(payload.archive_hash ?? '');
  if (!campaignId || imported.length === 0 || !packArtifactRef || !recordedPackHash || !recordedArchiveHash) {
    throw recoveryConflict(campaignId || 'unknown', 'recorded import result payload is malformed');
  }

  const nodes = store.loadNodes<Record<string, unknown>>(campaignId);
  const anyNodePresent = imported.some(entry => nodes[String(entry.node_id)] !== undefined);

  if (!packArtifactRef.startsWith('project://')) {
    throw recoveryConflict(campaignId, 'historical generation archives are read-only; original evidence retained');
  }
  const archive = loadArchiveOrNull(store, campaignId, packArtifactRef);
  if (!archive) {
    if (!anyNodePresent) {
      // Crash landed between the prepared record and the first store write:
      // zero effects exist, so the generic delete-and-re-execute path is safe.
      return false;
    }
    throw recoveryConflict(campaignId, 'pack artifact missing but imported nodes present', {
      pack_artifact_ref: packArtifactRef,
    });
  }

  const refHash = store.artifactHashFromRef(packArtifactRef);
  if (refHash !== null && refHash !== recordedPackHash) {
    throw recoveryConflict(campaignId, 'pack artifact ref hash disagrees with recorded pack_hash', {
      pack_artifact_ref: packArtifactRef,
    });
  }

  verifyImportArchive(campaignId, archive, packArtifactRef, recordedPackHash, recordedArchiveHash);

  // A crash can leave a verified archive but no published nodes. Another
  // pack may since have occupied the same slot or imported the same card.
  // Already published nodes may legitimately have been revised after import.
  if (imported.some(entry => !nodes[entry.node_id])) {
    const priorNodes = { ...nodes };
    for (const entry of imported) delete priorNodes[entry.node_id];
    const nodesHash = payloadHash(priorNodes);
    const candidates = archive.pack.candidates;
    if (!Array.isArray(candidates) || candidates.length !== imported.length
      || candidates.some(candidate => candidate?.dedup?.nodes_hash !== nodesHash)) {
      throw recoveryConflict(campaignId, 'campaign nodes changed before the archived import was published');
    }
    if (store.loadCampaign(campaignId)?.status !== 'running') {
      throw recoveryConflict(campaignId, 'cannot publish imported nodes into an inactive campaign');
    }
  }

  const assembled = archive.engine_assembled?.nodes ?? {};
  const idempotencyRecords = store.loadIdempotency<Record<string, unknown>>(campaignId) as Record<string, Record<string, unknown>>;
  let nodesMutated = false;
  for (const entry of imported) {
    const nodeId = String(entry.node_id);
    const expected = assembled[nodeId];
    if (!expected) {
      throw recoveryConflict(campaignId, 'archived pack lacks an assembled node recorded in the result', {
        node_id: nodeId,
      });
    }
    const current = nodes[nodeId];
    if (!current) {
      nodes[nodeId] = structuredClone(expected);
      nodesMutated = true;
      continue;
    }
    if (!provenanceRewriteChainMatches(current, expected, idempotencyRecords, campaignId, nodeId)) {
      throw recoveryConflict(campaignId, 'stored node operator-trace novelty provenance does not form a valid rewrite chain from the archived import', {
        node_id: nodeId,
      });
    }
    if (canonicalJson(immutableNodeProjectionExcludingProvenanceChain(current)) !== canonicalJson(immutableNodeProjectionExcludingProvenanceChain(expected))) {
      throw recoveryConflict(campaignId, 'stored node disagrees with the archived import on immutable fields', {
        node_id: nodeId,
      });
    }
  }
  if (nodesMutated) {
    store.saveNodes(campaignId, nodes);
  }
  const logged = loggedCreateNodeIds(store, campaignId);
  for (const entry of imported) {
    const nodeId = String(entry.node_id);
    if (!logged.has(nodeId)) {
      store.appendNodeLog(campaignId, assembled[nodeId]!, 'create', {
        method: IMPORT_GENERATED_METHOD,
        pack_artifact_ref: packArtifactRef,
      });
    }
  }

  // usage.nodes_used is derived state (total node count, as campaign.init
  // defines it), so recovery recomputes rather than comparing a recorded
  // counter — robust to imports/promotions that ran between crash and retry.
  const campaign = store.loadCampaign<CampaignRecord>(campaignId);
  if (!campaign) {
    throw recoveryConflict(campaignId, 'campaign manifest missing during import recovery');
  }
  if (accountForPublishedNodes(campaign, Object.keys(nodes).length)) {
    store.saveCampaign(campaign);
  }

  return true;
}

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { payloadHash } from '@nullius/idea-engine/handoff';
import { type ComputationResultV1, parseScopedArtifactUri, withLedgerLock, writeBytesAtomicDurable } from '@nullius/shared';
import { readRunDirFor, resolveEvidencePath } from '../run-directories.js';
import { assertExecutionRunDirectory, assertOutsideHistoricalRuns } from '../run-paths.js';
import { makeRunArtifactUri } from './artifact-refs.js';
import { feedbackAuthorityError } from './feedback-authority.js';
import { resolveHandoffUri } from './idea-source.js';
import { toPosixRelative } from './io.js';
import { assertComputationManifestValid } from './manifest.js';
import { assertNoSymlinkComponents, resolveWithinRoot } from './path-safety.js';
import { assertComputationResultValid } from './result-schema.js';
import { loadStagedIdeaSurfaceFromRunDir } from './staged-idea-artifacts.js';
import type { PreparedManifest } from './types.js';

const RESULT = 'artifacts/computation_result_v1.json';
const OUTLINE = 'artifacts/outline_seed_v1.json';
const HINTS = 'artifacts/idea_handoff_hints_v1.json';

function readRecord(root: string, file: string, expectedHash?: string): Record<string, unknown> | null {
  assertNoSymlinkComponents(root, file, 'feedback evidence');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
  const bytes = fs.readFileSync(file);
  if (expectedHash && createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error(`Feedback evidence digest mismatch: ${file}`);
  }
  const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`Expected a JSON object: ${file}`);
  return record;
}

// Local references can locate older records for reading. New deliveries use
// only the canonical URI returned by committed promotion verification.
function feedbackPaths(projectRoot: string, runId: string, uri: string) {
  const handoffPath = resolveWithinRoot(projectRoot, resolveHandoffUri(uri, projectRoot), 'feedback handoff');
  assertNoSymlinkComponents(projectRoot, handoffPath, 'feedback handoff');
  const campaignDir = path.dirname(path.dirname(path.dirname(handoffPath)));
  if (path.basename(path.dirname(campaignDir)) !== 'campaigns'
    || path.dirname(handoffPath) !== path.join(campaignDir, 'artifacts', 'handoff')) {
    throw new Error('No project-local campaign for this handoff.');
  }
  return {
    campaignDir,
    pendingPath: path.join(campaignDir, 'artifacts/computation_feedback_pending', `${runId}.json`),
    dispositionPath: path.join(campaignDir, 'artifacts/computation_feedback_dispositions', `${runId}.json`),
  };
}

function delivery(projectRoot: string, runDir: string, result: ComputationResultV1) {
  const lowering = result.feedback_lowering;
  if (!lowering?.signal) throw new Error('Missing explicit feedback signal from a completed computation.');
  const authorityError = feedbackAuthorityError(result, runDir);
  if (authorityError) throw new Error(authorityError);
  const manifestRef = parseScopedArtifactUri(result.manifest_ref.uri, { scheme: 'rep', scope: 'runs' });
  if (!manifestRef || manifestRef.scopeId !== result.run_id) throw new Error('Feedback manifest belongs to another run.');
  const manifestFile = resolveWithinRoot(runDir, manifestRef.artifactName, 'feedback manifest');
  const manifest = assertComputationManifestValid(readRecord(runDir, manifestFile, result.manifest_ref.sha256));
  const staged = loadStagedIdeaSurfaceFromRunDir(runDir, projectRoot);
  const hints = staged.hints;
  if (!manifest.reviewed_method || manifest.reviewed_method.handoff_sha256 !== hints?.handoff_sha256) {
    throw new Error('Missing or mismatched reviewed method handoff digest.');
  }
  const uri = staged.outline.source_handoff_uri;
  // A separately reviewed external handoff has no local campaign to notify.
  if (!hints?.revision && !uri.startsWith('project://')) return null;
  if (!hints?.revision || !hints.campaign_id || !hints.node_id || !hints.idea_id) {
    throw new Error('Missing native promotion revision, campaign_id, node_id or idea_id.');
  }
  const paths = feedbackPaths(projectRoot, result.run_id, uri);
  if (!uri.startsWith('project://') || path.basename(paths.campaignDir) !== hints.campaign_id) {
    throw new Error('Feedback campaign does not match the committed project handoff.');
  }
  // Verification and follow-up references may be appended after publication.
  // Neither changes the producer declaration or creates a second event.
  const record = {
    schema_version: 1,
    generated_at: result.finished_at,
    run_id: result.run_id,
    campaign_id: hints.campaign_id,
    node_id: hints.node_id,
    idea_id: hints.idea_id,
    revision: hints.revision,
    source_handoff_uri: uri,
    computation_result_uri: makeRunArtifactUri(result.run_id, RESULT),
    manifest_ref_uri: result.manifest_ref.uri,
    manifest_sha256: result.manifest_ref.sha256,
    declaration_ref: lowering.declaration_ref,
    produced_artifact_uris: result.produced_artifact_refs.map(ref => ref.uri),
    execution_status: result.execution_status,
    feedback_signal: lowering.signal,
    decision_kind: lowering.decision_kind,
    priority_change: lowering.priority_change,
    prune_candidate: lowering.prune_candidate,
    objective_title: result.objective_title,
    summary: result.summary,
    failure_reason: result.failure_reason ?? null,
    finished_at: result.finished_at,
    executor_step_ids: [...result.executor_provenance.step_ids],
  };
  return { ...paths, record: { ...record, event_id: payloadHash(record) } };
}

export function maybeQueueIdeaEngineComputationFeedback(params: {
  projectRoot: string;
  prepared: PreparedManifest;
  computationResult: ComputationResultV1;
}): { campaignDir: string; pendingPath: string } | null {
  const { projectRoot, prepared, computationResult: result } = params;
  if (!result.feedback_lowering || !prepared.manifest.reviewed_method) return null;
  const { runId, runDir } = prepared;
  assertNoSymlinkComponents(projectRoot, runDir, 'feedback run');
  assertExecutionRunDirectory(runDir, projectRoot, runId);
  if (runId !== result.run_id || result.manifest_ref.sha256 !== prepared.manifestSha256
    || result.manifest_ref.uri !== makeRunArtifactUri(runId, prepared.manifestRelativePath)
    || payloadHash(readRecord(runDir, path.join(runDir, RESULT))) !== payloadHash(result)) {
    throw new Error('Feedback run, manifest or committed computation result mismatch.');
  }
  const target = delivery(projectRoot, runDir, result);
  if (!target) return null;
  const { campaignDir, pendingPath, dispositionPath, record } = target;
  assertNoSymlinkComponents(projectRoot, pendingPath, 'pending feedback');
  assertOutsideHistoricalRuns(pendingPath);
  fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
  withLedgerLock(pendingPath, 'Inspect the original pending feedback before retrying delivery.', () => {
    const current = readRecord(projectRoot, pendingPath);
    if (current) {
      if (payloadHash(current) !== payloadHash(record)) throw new Error(`Conflicting feedback retained at ${pendingPath}`);
      return;
    }
    if (readRecord(projectRoot, dispositionPath)) throw new Error('Disposition exists without its original pending feedback.');
    writeBytesAtomicDurable(pendingPath, JSON.stringify(record, null, 2) + '\n', undefined, () => {
      assertNoSymlinkComponents(projectRoot, pendingPath, 'pending feedback');
      if (fs.existsSync(pendingPath)) throw new Error(`Feedback already exists at ${pendingPath}`);
    });
  });
  return { campaignDir, pendingPath };
}

export interface IdeaEngineFeedbackView {
  run_id: string;
  status: 'queued_local' | 'undeliverable' | 'manually_disposed' | 'historical_read_only';
  consumer: 'none';
  reason: string;
  computation_result_uri: string;
  source_handoff_uri?: string;
  pending_path?: string;
  event_id?: string;
  feedback_signal?: string;
  disposition_path?: string;
  disposition?: { disposition: 'acknowledged' | 'dismissed'; reviewer: string; note: string; decided_at: string };
}

// A CLI run can have a project-local work directory outside artifacts/runs.
// Resolve it from the run's status and relative manifest, never from cwd.
function feedbackRun(project: string, runId: string, statusRef?: string) {
  const canonical = readRunDirFor(project, runId);
  if (!statusRef) return { runDir: canonical };
  const file = resolveEvidencePath(project, statusRef);
  const status = readRecord(project, file);
  if (!status) return { runDir: canonical };
  if (status.run_id !== runId || typeof status.manifest_path !== 'string'
    || path.basename(file) !== 'execution_status.json') throw new Error('Invalid feedback execution identity.');
  const segments = status.manifest_path.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) throw new Error('Invalid feedback manifest path.');
  return { runDir: resolveEvidencePath(project, segments.reduce(dir => path.dirname(dir), file)), status };
}

/** A manual receipt records a local decision about one exact event. It does
 * not consume the signal, apply a proposal or authorize any campaign change. */
export function readIdeaEngineFeedbackView(
  projectRoot: string, runId: string | null, statusRef?: string,
): IdeaEngineFeedbackView | null {
  if (!runId) return null;
  const view: IdeaEngineFeedbackView = {
    run_id: runId, status: 'undeliverable', consumer: 'none', reason: '',
    computation_result_uri: makeRunArtifactUri(runId, RESULT),
  };
  try {
    const { runDir, status } = feedbackRun(projectRoot, runId, statusRef);
    const raw = readRecord(projectRoot, path.join(runDir, RESULT));
    const hints = readRecord(projectRoot, path.join(runDir, HINTS));
    const outline = readRecord(projectRoot, path.join(runDir, OUTLINE));
    if (!hints && !outline && !raw?.feedback_lowering) return null;
    const uri = hints?.source_handoff_uri ?? outline?.source_handoff_uri;
    let pending: Record<string, unknown> | null = null;
    if (typeof uri === 'string' && (uri.startsWith('project://') || !hints?.handoff)) {
      const paths = feedbackPaths(projectRoot, runId, uri);
      view.source_handoff_uri = uri;
      pending = readRecord(projectRoot, paths.pendingPath);
      if (pending) {
        view.pending_path = toPosixRelative(projectRoot, paths.pendingPath);
        if (pending.run_id !== runId || pending.campaign_id !== path.basename(paths.campaignDir)
          || pending.source_handoff_uri !== uri) throw new Error('Pending feedback identity mismatch.');
        if (pending.event_id === undefined) {
          return { ...view, status: 'historical_read_only', reason: 'Historical pending feedback has no bound event id.' };
        }
      }
    }
    if (!raw && !pending && status?.status !== 'completed' && status?.status !== 'failed') return null;
    if (!raw) throw new Error('Missing computation_result_v1.json.');
    const result = assertComputationResultValid(raw);
    if (result.run_id !== runId) throw new Error('Feedback result belongs to another run.');
    if (status && (status.status !== result.execution_status || status.manifest_sha256 !== result.manifest_ref.sha256
      || status.completed_at !== result.finished_at || result.manifest_ref.uri !== makeRunArtifactUri(runId, String(status.manifest_path)))) {
      throw new Error('Feedback execution status differs from the computation result.');
    }
    if (!outline || !hints) throw new Error(`Missing staged ${!outline ? OUTLINE : HINTS}.`);
    const ids = hints.hints as Record<string, unknown> | null;
    for (const field of ['campaign_id', 'node_id', 'idea_id']) {
      if (!ids?.[field]) throw new Error(`Missing staged feedback identifier: ${field}.`);
    }
    const expected = delivery(projectRoot, runDir, result);
    if (!expected) throw new Error('External handoff has no native campaign for feedback.');
    if (!pending) throw new Error('No pending feedback record was published.');
    if (payloadHash(pending) !== payloadHash(expected.record)) throw new Error('Pending feedback differs from the declared event.');
    view.event_id = expected.record.event_id;
    view.feedback_signal = expected.record.feedback_signal;
    view.disposition_path = toPosixRelative(projectRoot, expected.dispositionPath);
    view.status = 'queued_local';
    const receipt = readRecord(projectRoot, expected.dispositionPath);
    if (!receipt) return { ...view, reason: 'Queued locally for manual review. No automatic consumer.' };
    const { event_id, disposition, reviewer, note, decided_at } = receipt;
    if (event_id !== view.event_id || (disposition !== 'acknowledged' && disposition !== 'dismissed')
      || typeof reviewer !== 'string' || !reviewer.trim() || typeof note !== 'string' || !note.trim()
      || typeof decided_at !== 'string' || !z.string().datetime({ offset: true }).safeParse(decided_at).success
      || !(Date.parse(decided_at) >= Date.parse(result.finished_at))) {
      throw new Error('Invalid or mismatched manual disposition. Feedback remains queued locally.');
    }
    return { ...view, status: 'manually_disposed', reason: 'Local manual disposition recorded. No automatic consumer.',
      disposition: { disposition, reviewer, note, decided_at } };
  } catch (error) {
    return { ...view, reason: error instanceof Error ? error.message : String(error) };
  }
}

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { conclusionHistory } from './approval-packet.js';
import { integrityLogPath, readIntegrityReceipts, sortKeysRecursive } from '@nullius/shared';
import { sha256Text } from './computation/io.js';
import type { ArtifactRefV1, ComputationManifestV1, ComputationResultV1, VerificationSubjectVerdictV1 } from '@nullius/shared';
import { createRunArtifactRef, makeRunArtifactUri } from './computation/artifact-refs.js';
import { checkRetainedInputs } from './computation/production-evidence.js';
import type { ExecutionStatusFile } from './computation/types.js';
import { inspectRun } from './computation/execution-history.js';
import { assertNoSymlinkComponents } from './computation/path-safety.js';
import { describeFile, exportFile, SNAPSHOT_NAME, bulkIssues, readableRunId } from './export-archive.js';
import {
  sha256Bytes, assertBoundVerificationCheckRunValid, assertCurrentVerification, assertValidationChainBindingValid,
  assertRunReferenceProvenance, assertValidationCheckerVerdictValid, loadVerifiedRunJson, resolveVerifiedRunArtifact, verificationDigest,
  type VerificationSupersession,
} from './orch-tools/validation-chain-binding.js';
import { readRunDirectoryInventory, resolveEvidencePath } from './run-directories.js';
import { nulliusControlDir, StateManager } from './state-manager.js';
import { canonicalJson, readValidityLedger, replayValidityLedger, validityLedgerPath } from './validity-ledger.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const event = z.object({ ts: z.iso.datetime(), run_id: z.string() });
const terminal = event.extend({
  event_type: z.enum(['execution_completed', 'execution_failed']),
  details: z.object({
    origin_event_id: z.string().min(1), execution_receipt_sha256: hash, verification_index_sha256: hash.optional(),
  }),
});
const verification = event.extend({
  event_type: z.literal('verification_recorded'),
  details: z.object({ check_run_uri: z.string().min(1), subject_status: z.string(), verification_index_sha256: hash }),
});
const approval = event.extend({
  event_type: z.enum(['approval_requested', 'approval_approved', 'approval_rejected', 'approval_timeout']),
  details: z.object({
    category: z.literal('A5'), approval_id: z.string().regex(/^A5-[0-9]+$/), packet_sha256: hash,
    note: z.string().optional(), policy_action: z.string().optional(), final_conclusions_sha256: hash.optional(),
    integrity_receipt_sha256: hash.optional(),
  }),
  integrity_receipt: z.record(z.string(), z.unknown()).optional(),
});
const evidence = z.object({
  scope: z.literal('recorded_evidence_only'),
  snapshot_status: z.enum(['recorded', 'partial']),
  captured_at: z.iso.datetime(),
  run_root: z.enum(['artifacts/runs', 'team/runs']),
  run_id: z.string().refine(readableRunId),
  files: z.array(exportFile).min(1),
  validity_events: z.array(z.unknown()),
  terminal: terminal.nullable(),
  verifications: z.array(verification),
  conclusion_events: z.array(approval).optional(),
  issues: z.array(z.string()),
});
type Snapshot = z.infer<typeof evidence>;

// Only the terminal for the effective attempt and the verification commits
// after it belong here. Strip unrelated details such as host-local paths.
function committedEvents(projectRoot: string, runId: string, origin?: string) {
  const file = new StateManager(projectRoot).ledgerPath;
  assertNoSymlinkComponents(nulliusControlDir(projectRoot), file, 'event ledger');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw new Error('unreadable local event ledger');
  let hasCommit = false;
  let selected: Snapshot['terminal'] = null;
  const verifications: Snapshot['verifications'] = [];
  const decisions: z.infer<typeof approval>[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw new Error('malformed local event ledger'); }
    if (row?.run_id !== runId) continue;
    if (row.event_type === 'execution_completed' || row.event_type === 'execution_failed') {
      hasCommit = true;
      if (selected) throw new Error('ambiguous terminal event for this attempt');
      if (origin && row.details?.origin_event_id === origin) selected = terminal.parse(row);
    } else if (row.event_type === 'verification_recorded') {
      hasCommit = true;
      if (selected) verifications.push(verification.parse(row));
    } else if (selected && row.details?.category === 'A5' && row.details.packet_sha256
      && approval.shape.event_type.safeParse(row.event_type).success) {
      const saved = approval.parse(row);
      if (saved.details.integrity_receipt_sha256) {
        resolveEvidencePath(projectRoot, integrityLogPath(projectRoot));
        saved.integrity_receipt = readIntegrityReceipts(projectRoot).find(receipt =>
          receipt.schema_version === 2 && receipt.run_id === runId && receipt.approval_id === saved.details.approval_id
          && sha256Text(JSON.stringify(sortKeysRecursive(receipt))) === saved.details.integrity_receipt_sha256);
      }
      decisions.push(saved);
    }
  }
  if (!hasCommit) return null;
  if (!selected) throw new Error('missing terminal event for this attempt');
  return { terminal: selected, verifications, ...(decisions.length ? { conclusion_events: decisions } : {}) };
}

// Never downgrade a native archive to a validity-only record just because
// its terminal event, aggregate receipt or one of the two ledgers vanished.
function hasNativeFiles(data: Snapshot): boolean {
  const prefix = `${data.run_root}/${data.run_id}/`;
  return data.files.some(file => {
    if (!file.path.startsWith(prefix)) return false;
    const name = file.path.slice(prefix.length);
    if (name.startsWith('attempts/')) return false;
    return name === 'artifacts/computation_result_v1.json' || name.startsWith('artifacts/validation-chain/')
      || name === 'artifacts/verification_subject_computation_result_v1.json'
      || path.posix.basename(name) === 'execution_status.json'
      || /(?:^|\/)logs\/[^/]+\/(?:pre|post)_snapshot_v1\.json$/u.test(name);
  });
}

export function captureSnapshot(root: string, runRoot: string, runId: string, files: Snapshot['files'], issues: string[]): string | undefined {
  const data: Snapshot = {
    scope: 'recorded_evidence_only', snapshot_status: 'recorded', captured_at: new Date().toISOString(),
    run_root: evidence.shape.run_root.parse(runRoot), run_id: runId, files, issues,
    validity_events: [], terminal: null, verifications: [],
  };
  try {
    resolveEvidencePath(root, validityLedgerPath(root));
    const ledger = readValidityLedger(root);
    const current = ledger.runs.get(runId);
    if (ledger.malformed_lines || current?.no_authoritative_identity) throw new Error('damaged or conflicting validity ledger');
    const relevant = ledger.events.filter(row => row.run_id === runId);
    const commits = committedEvents(root, runId, current?.origin?.event_id);
    if (relevant.length || commits || hasNativeFiles(data)) {
      const inventory = readRunDirectoryInventory(root, new Set([runId]));
      if (inventory.runs.length !== 1 || inventory.issues.length) throw new Error('ambiguous or unavailable run identity');
      data.validity_events = relevant;
      if (commits) Object.assign(data, commits);
      inspectSnapshot(root, data);
    } else if (!issues.length) {
      return undefined;
    }
  } catch (error) {
    issues.push((error instanceof Error ? error.message : String(error)).replaceAll(root, '<project>'));
  }
  if (data.issues.length) data.snapshot_status = 'partial';
  return JSON.stringify(data, null, 2) + '\n';
}

// Reconstruct each committed generation, including superseded attempts.
// Do not probe the original absolute paths or re-execute a checker.
function inspectChecks(root: string, runDir: string, data: Snapshot, result: ComputationResultV1) {
  const runId = data.run_id;
  const active = new Map<string, ArtifactRefV1>();
  const byUri = new Map<string, string>();
  const prefix = `${data.run_root}/${runId}/`;
  for (const file of data.files) {
    if (file.path.startsWith(prefix)) byUri.set(makeRunArtifactUri(runId, file.path.slice(prefix.length)), file.path);
  }
  const artifact = (name: string, kind: string) => createRunArtifactRef(runId, runDir, resolveEvidencePath(root, name), kind);
  const read = <T>(ref: ArtifactRefV1) => loadVerifiedRunJson<T>(runDir, runId, ref, ref.kind ?? 'artifact');
  function checkGeneration(dir: string, digest: string | undefined, status: string) {
    const verdict = artifact(`${dir}/verification_subject_verdict_computation_result_v1.json`, 'verification_subject_verdict');
    const coverage = artifact(`${dir}/verification_coverage_v1.json`, 'verification_coverage');
    const refs = [...active.values()];
    const index: ComputationResultV1['verification_refs'] = {
      subject_refs: result.verification_refs?.subject_refs,
      subject_verdict_refs: [verdict], coverage_refs: [coverage],
      ...(refs.length ? { check_run_refs: [refs[0]!, ...refs.slice(1)] } : {}),
    };
    const recorded = read<VerificationSubjectVerdictV1>(verdict);
    if (verificationDigest({ ...result, verification_refs: index }) !== digest
        || recorded.run_id !== runId || recorded.status !== status || canonicalJson(recorded.check_run_refs) !== canonicalJson(refs)) {
      throw new Error('missing or mismatched committed verification generation');
    }
  }
  const subject = result.verification_refs?.subject_refs?.[0];
  if (!subject) throw new Error('missing verification subject');
  resolveVerifiedRunArtifact(runDir, runId, subject, 'subject');
  checkGeneration(prefix + 'artifacts', data.terminal!.details.verification_index_sha256, 'not_attempted');
  const seen = new Set<string>();
  const records = data.verifications.map(row => {
    const uri = row.details.check_run_uri;
    const name = byUri.get(uri);
    if (row.run_id !== runId || !name || seen.has(uri)) throw new Error('missing, repeated or foreign verification commit');
    seen.add(uri);
    const ref = artifact(name, 'verification_check_run');
    const check = assertBoundVerificationCheckRunValid(read(ref));
    const binding = assertValidationChainBindingValid(read(check.validation_chain_binding_ref));
    assertRunReferenceProvenance(runDir, runId, binding.reference_provenance);
    const verdict = assertValidationCheckerVerdictValid(read(binding.structured_verdict_ref));
    const status = verdict.status === 'pass' ? 'passed' : verdict.status === 'fail' ? 'failed' : 'blocked';
    if (check.run_id !== runId || binding.run_id !== runId || check.status !== status
        || check.subject_id !== binding.subject_id || check.subject_ref.sha256 !== subject.sha256
        || verdict.request_sha256 !== binding.checker_request_ref.sha256) throw new Error('mismatched verification receipt');
    for (const item of [binding.checker_ref, ...binding.checker_helper_refs, binding.checker_request_ref,
      binding.execution.stdout_ref, binding.execution.stderr_ref, binding.production_entry_ref,
      ...binding.production_steps.flatMap(step => step.implementation_input_refs)]) {
      resolveVerifiedRunArtifact(runDir, runId, item, item.kind ?? 'checker artifact');
    }
    for (const link of check.input_artifact_refs?.filter(item => item.kind === 'verification_supersession') ?? []) {
      const previous = read<VerificationSupersession>(link);
      if (previous.replacement_check_run_id !== check.check_run_id
          || active.get(previous.supersedes.uri)?.sha256 !== previous.supersedes.sha256) throw new Error('missing superseded verification');
      active.delete(previous.supersedes.uri);
    }
    active.set(uri, ref);
    checkGeneration(path.posix.dirname(name), row.details.verification_index_sha256, row.details.subject_status);
    return { uri, quantity_id: binding.quantity_id, recorded_status: check.status };
  });
  const last = data.verifications.at(-1) ?? data.terminal!;
  assertCurrentVerification({ projectRoot: root, runId, runDir, computationResult: result }, last.details.verification_index_sha256 ?? '');
  return records.map(record => ({ ...record, superseded: !active.has(record.uri) }));
}

// A portable archive records what was requested or decided. It neither
// runs a checker nor confers current acceptance on a different project.
function inspectConclusions(root: string, runDir: string, data: Snapshot) {
  const events = data.conclusion_events ?? [];
  conclusionHistory(events, data.run_id);
  const requested = new Set<string>();
  const approved = new Set<string>();
  for (const row of events) {
    const { approval_id: id, packet_sha256: digest } = row.details;
    const dir = path.join(runDir, 'approvals', id);
    const read = (name: string) => fs.readFileSync(resolveEvidencePath(root, path.join(dir, name)));
    if (row.run_id !== data.run_id) throw new Error('A5 event belongs to another run');
    if (row.event_type === 'approval_requested') {
      const raw = read('approval_packet_v1.json');
      const packet = JSON.parse(raw.toString('utf8'));
      if (packet.run_id !== row.run_id || packet.approval_id !== id || packet.gate_id !== 'A5'
        || sha256Bytes(raw) !== digest || requested.has(id)) throw new Error('A5 packet mismatch');
      if (packet.execution_binding && sha256Bytes(read('computation_result_v1.json')) !== packet.execution_binding.content.source_sha256) {
        throw new Error('A5 computation snapshot mismatch');
      }
      requested.add(id);
    } else if (row.event_type === 'approval_approved') {
      const receipt = row.integrity_receipt;
      if (!receipt || receipt.run_id !== row.run_id || receipt.approval_id !== id || receipt.packet_sha256 !== digest
        || sha256Text(JSON.stringify(sortKeysRecursive(receipt))) !== row.details.integrity_receipt_sha256
        || sha256Bytes(read('final_conclusions_v1.json')) !== row.details.final_conclusions_sha256) {
        throw new Error('A5 decision or integrity receipt mismatch');
      }
      approved.add(id);
    }
  }
  const prefix = data.run_root + '/' + data.run_id + '/approvals/';
  for (const { path: member } of data.files) {
    if (!member.startsWith(prefix)) continue;
    const [id, name] = member.slice(prefix.length).split('/');
    if (!id?.startsWith('A5-')) continue;
    if ((name === 'computation_result_v1.json' && !requested.has(id))
      || (name === 'final_conclusions_v1.json' && !approved.has(id))) throw new Error('Missing A5 ledger evidence');
  }
  return events.length ? { conclusion_events: events } : {};
}

function inspectSnapshot(root: string, data: Snapshot) {
  const { run_id: runId, terminal: committed } = data;
  const ledger = replayValidityLedger(data.validity_events.map(item => JSON.stringify(item)).join('\n'), SNAPSHOT_NAME);
  const live = ledger.runs.get(runId);
  if (ledger.malformed_lines || ledger.events.some(event => event.run_id !== runId) || !live
      || live.no_authoritative_identity || live.conflicting_stamps || live.attempts.chain_defect
      || live.attempts.conflicting_attempts) {
    throw new Error('missing or conflicting validity events');
  }
  const history = {
    origin_event_id: live.origin?.event_id ?? null, binding_quality: live.origin?.binding_quality ?? null,
    ...(live.attempts.latest_failed ? { attempt_closed: true } : {}),
    validity_at_export: live.validity, reason: live.reason, backfilled: !!live.backfilled,
    superseded_by: live.superseded_by, scoped_annotations: live.scoped_annotations,
  };
  if (!committed && !data.verifications.length && !hasNativeFiles(data)) {
    return { ...history, execution: null, verification_records: [] };
  }
  if (!committed || !live.origin || committed.run_id !== runId || committed.details.origin_event_id !== live.origin.event_id) {
    throw new Error('missing or mismatched origin and terminal event');
  }
  const runDir = resolveEvidencePath(root, path.join(data.run_root, runId));
  const { computationResult: result } = inspectRun(runDir, runId, live.origin.event_id, committed.details.execution_receipt_sha256);
  if ((live.attempts.latest_failed && result.execution_status !== 'failed')
      || committed.event_type !== `execution_${result.execution_status}`
      || (result.execution_status === 'failed' && data.verifications.length)) throw new Error('terminal event disagrees with receipt');
  const manifest = loadVerifiedRunJson<ComputationManifestV1>(runDir, runId, result.manifest_ref, 'manifest');
  for (const ref of result.produced_artifact_refs) {
    if (ref.kind === 'execution_status') {
      const status = loadVerifiedRunJson<ExecutionStatusFile>(runDir, runId, ref, 'execution status');
      for (const step of status.steps) {
        if (step.status === 'completed' || (step.status === 'failed' && step.pre_snapshot_sha256)) checkRetainedInputs(runDir, manifest, step, status);
      }
    } else if (ref.kind !== 'structured_result') {
      // inspectRun already checked the structured results against the step snapshots.
      resolveVerifiedRunArtifact(runDir, runId, ref, 'execution artifact');
    }
  }
  return {
    ...history, ...inspectConclusions(root, runDir, data), execution: result.execution_status,
    verification_records: result.execution_status === 'completed' ? inspectChecks(root, runDir, data, result) : [],
  };
}

export function checkSnapshot(root: string, expected?: string) {
  const file = resolveEvidencePath(root, SNAPSHOT_NAME);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing ${SNAPSHOT_NAME}`);
  const bytes = fs.readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (expected && expected !== digest) throw new Error('EXPORT_SNAPSHOT_MISMATCH: supplied snapshot SHA-256 does not match');
  const data = evidence.parse(JSON.parse(bytes.toString('utf8')));
  if (data.snapshot_status === 'partial' || data.issues.length) throw new Error(`EXPORT_PARTIAL: ${data.issues.join('; ')}`);
  const members = new Set<string>();
  const prefix = `${data.run_root}/${data.run_id}/`;
  for (const item of data.files) {
    if ((!item.path.startsWith(prefix) && !item.path.startsWith('knowledge_base/')) || members.has(item.path)) {
      throw new Error('invalid or repeated export member');
    }
    members.add(item.path);
    const actual = describeFile(root, item.path);
    if (actual.size !== item.size || actual.sha256 !== item.sha256) throw new Error(`EXPORT_SNAPSHOT_MISMATCH: ${item.path}`);
  }
  const dir = resolveEvidencePath(root, path.join(data.run_root, data.run_id));
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const name = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (!members.has(name)) throw new Error(`unlisted run file: ${name}`);
  }
  const bulk = bulkIssues(root, data.files);
  if (bulk.length) throw new Error(bulk.join('; '));
  return {
    scope: data.scope, run_id: data.run_id, captured_at: data.captured_at, snapshot_sha256: digest,
    consistency: expected ? 'matches_supplied_digest' : 'internal_only', ...inspectSnapshot(root, data),
  };
}

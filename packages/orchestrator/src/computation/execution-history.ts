import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ComputationManifestV1, ComputationResultV1 } from '@nullius/shared';
import { readRunDirectoryInventory } from '../run-directories.js';
import { StateManager } from '../state-manager.js';
import { canonicalJson, readValidityLedger } from '../validity-ledger.js';
import { assertCurrentVerification, resolveVerifiedRunArtifact, readVerificationIndex } from '../orch-tools/validation-chain-binding.js';
import { makeRunArtifactUri } from './artifact-refs.js';
import { readHistoricalJson, sha256Text, toPosixRelative } from './io.js';
import { assertNoSymlinkComponents } from './path-safety.js';
import { verifiedStepOutputs } from './production-evidence.js';
import { assertComputationResultValid } from './result-schema.js';
import type { ExecutionStatusFile } from './types.js';

// Verification appends checks and workspace decisions after execution. Those have separate
// authority. Bind the execution, including the original status and all outputs.
export function executionReceiptDigest(result: ComputationResultV1): string {
  const { verification_refs: _, workspace_feedback: _workspace, followup_bridge_refs: _bridges, ...execution } = result;
  return sha256Text(canonicalJson(execution));
}

export function declaredPackages(manifest: ComputationManifestV1): string[] {
  const deps = manifest.dependencies;
  return [...new Set([
    ...(deps?.mathematica_packages ?? []).map(pkg => `mathematica:${pkg}`),
    ...(deps?.julia_packages ?? []).map(pkg => `julia:${pkg}`),
    ...(deps?.python_packages ?? []).map(pkg => `python:${pkg}`),
  ])].sort();
}

interface Observation {
  runId: string;
  origin: string;
  directory: string;
  computationResult: ComputationResultV1;
  manifestPath: string;
  workflowSignature: string;
  packageNames: string[];
  toolNames: string[];
}

interface ProposalBinding {
  run_id: string;
  kind: string;
  proposal_sha256: string;
  sources: Array<{ run_id: string; origin: string; receipt_sha256: string }>;
}

export interface ExecutionHistory {
  verificationHeads: Map<string, string>;
  suppressions: Array<{ run_id: string; origin_event_id: string; kind: string; prior_proposal_id: string; decision: string }>;
  bindings: ProposalBinding[];
  observations: Observation[];
  excluded: Array<{ run_id: string; path: string; reason: string }>;
}

function terminalEvents(root: string, history: ExecutionHistory) {
  const file = new StateManager(root).ledgerPath;
  const events = new Map<string, Array<{ event_type: string; details: Record<string, unknown> }>>();
  for (const line of fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (['execution_completed', 'verification_recorded'].includes(entry.event_type)) {
      history.verificationHeads.set(entry.run_id, entry.details?.verification_index_sha256 ?? '');
    }
    if (entry.event_type === 'proposal_suppressed' && entry.details?.prior_proposal_id) {
      history.suppressions.push({ run_id: entry.run_id, origin_event_id: entry.details.origin_event_id, kind: entry.details.proposal_kind,
        prior_proposal_id: entry.details.prior_proposal_id, decision: entry.details.suppression_decision });
    }
    if (['repair_mutation_proposed', 'skill_proposal_generated', 'opportunity_proposals_recorded'].includes(entry.event_type)) {
      for (const item of entry.details?.proposal_bindings ?? []) {
        if (item.run_id === entry.run_id) history.bindings.push(item);
      }
    }
    if (!['execution_completed', 'execution_failed'].includes(entry.event_type)) continue;
    const rows = events.get(entry.run_id) ?? [];
    rows.push(entry);
    events.set(entry.run_id, rows);
  }
  return events;
}

export function inspectRun(runDir: string, runId: string, origin: string, digest: unknown): Observation {
  const terminalPath = path.join(runDir, 'artifacts/computation_result_v1.json');
  assertNoSymlinkComponents(runDir, terminalPath, 'execution history');
  if (!fs.lstatSync(terminalPath, { throwIfNoEntry: false })?.isFile()) throw new Error('missing terminal receipt');
  const result = assertComputationResultValid(readHistoricalJson(terminalPath));
  if (result.run_id !== runId) throw new Error('receipt belongs to another run');
  if (executionReceiptDigest(result) !== digest) throw new Error('execution receipt changed or unbound');
  const read = (ref: ComputationResultV1['manifest_ref']) =>
    resolveVerifiedRunArtifact(runDir, runId, ref, ref.uri.replace(/%2F/gi, '/'));
  const config = read(result.manifest_ref);
  const manifest = JSON.parse(config.bytes.toString('utf8')) as ComputationManifestV1;
  const workspace = path.dirname(config.filePath);
  const refs = result.produced_artifact_refs;
  const statuses = refs.filter(ref => ref.kind === 'execution_status');
  if (statuses.length !== 1) throw new Error('missing or ambiguous execution status');
  const receipt = read(statuses[0]!);
  const status = JSON.parse(receipt.bytes.toString('utf8')) as ExecutionStatusFile;
  if (receipt.filePath !== path.join(workspace, 'execution_status.json') || status.run_id !== runId
    || status.origin_event_id !== origin || status.status !== result.execution_status
    || status.started_at !== result.started_at || status.completed_at !== result.finished_at
    || status.manifest_path !== toPosixRelative(runDir, config.filePath)
    || status.manifest_sha256 !== result.manifest_ref.sha256) throw new Error('status or manifest mismatch');

  const failuresObserved: unknown[] = [];
  const completed = result.execution_status === 'completed';
  if (!status.steps.length) throw new Error('no execution steps');
  const expected = new Map(refs.filter(ref => ref.kind === 'structured_result').map(ref => [ref.uri, ref.sha256]));
  for (const step of status.steps) {
    if (!completed && step.status !== 'completed') continue;
    const files = verifiedStepOutputs(workspace, step, status.manifest_sha256);
    if (step.status !== 'completed' || files.length !== step.expected_outputs.length) {
      throw new Error(`missing or changed output of ${step.id}`);
    }
    for (const file of files) {
      const uri = makeRunArtifactUri(runId, toPosixRelative(runDir, path.join(workspace, file.relative_path)));
      if (expected.get(uri) !== file.sha256) throw new Error('output does not match terminal receipt');
      expected.delete(uri);
    }
  }
  if (expected.size) throw new Error('unmatched output reference');
  if (!completed) {
    // A process that exited nonzero has no successful output snapshot.
    const failures = status.steps.filter(step => step.status === 'failed');
    if (!failures.length) throw new Error('no dispatched failure');
    for (const failed of failures) {
      if (!failed.started_at || !failed.completed_at || !failed.pre_snapshot_sha256 || !failed.log_dir) {
        throw new Error('no dispatched failure');
      }
      const uri = makeRunArtifactUri(runId, toPosixRelative(runDir, path.join(workspace, failed.log_dir, 'meta.json')));
      const exit = refs.find(ref => ref.kind === 'execution_log' && ref.uri === uri);
      if (!exit) throw new Error('missing exit log');
      const snapshotUri = makeRunArtifactUri(runId, toPosixRelative(runDir, path.join(workspace, failed.pre_snapshot_path)));
      const snapshot = refs.find(ref => ref.kind === 'execution_log' && ref.uri === snapshotUri);
      if (!snapshot || snapshot.sha256 !== failed.pre_snapshot_sha256) throw new Error('missing pre-spawn snapshot');
      const before = JSON.parse(read(snapshot).bytes.toString('utf8'));
      if (before.phase !== 'pre_spawn' || before.step_id !== failed.id || before.script_ref.sha256 !== failed.script_pre_sha256
          || before.manifest_ref.sha256 !== status.manifest_sha256) throw new Error('pre-spawn snapshot mismatch');
      const record = JSON.parse(read(exit).bytes.toString('utf8'));
      if (record.exit_code !== failed.exit_code || record.pre_snapshot_sha256 !== failed.pre_snapshot_sha256
          || record.script_pre_sha256 !== failed.script_pre_sha256) throw new Error('failure record mismatch');
      if (record.exit_code === null && !record.signal) throw new Error('no confirmed process exit');
      failuresObserved.push([failed.id, record.exit_code, record.signal]);
    }
  }

  const packageNames = declaredPackages(manifest);
  const toolNames = [...new Set(manifest.steps.map(step => step.tool))].sort();
  // A retrieval signature, never an inference that a package was used or
  // that two computations have equivalent scientific interpretations.
  const workflowSignature = sha256Text(canonicalJson({
    packages: packageNames, method: manifest.reviewed_method?.method_sha256 ?? null,
    entry: manifest.entry_point, environment: manifest.environment, failures: failuresObserved,
    steps: status.steps.map(step => {
      const spec = manifest.steps.find(spec => spec.id === step.id);
      return [step.tool, step.script_pre_sha256, spec?.args ?? [], spec?.env ?? {}, step.expected_outputs ?? []];
    }),
  }));
  return { runId, origin, directory: runDir, manifestPath: config.filePath,
    computationResult: result, packageNames, toolNames, workflowSignature };
}

export function readExecutionHistory(projectRoot: string, onlyRunId?: string): ExecutionHistory {
  const ledger = readValidityLedger(projectRoot);
  const history: ExecutionHistory = { observations: [], excluded: [], bindings: [], verificationHeads: new Map(), suppressions: [] };
  const events = terminalEvents(projectRoot, history);
  const inventory = readRunDirectoryInventory(projectRoot);
  const present = new Set(inventory.runs.map(row => row.run_id));
  for (const entry of inventory.runs) {
    const { run_id: runId, relative_path: directory } = entry;
    if (onlyRunId && runId !== onlyRunId) continue;
    const runDir = path.join(projectRoot, directory);
    if (!events.has(runId) && !fs.existsSync(path.join(runDir, 'artifacts/computation_result_v1.json'))
        && !fs.existsSync(path.join(runDir, 'computation/manifest.json'))) continue;
    try {
      if (entry.ambiguous || runId.startsWith('.')) throw new Error('ambiguous or hidden run');
      const live = ledger.runs.get(runId);
      if (ledger.malformed_lines || !live?.origin || live.conflicting_stamps || live.no_authoritative_identity
          || live.attempts.chain_defect || live.attempts.conflicting_attempts || live.attempts.latest_failed) {
        throw new Error('missing or ambiguous current attempt');
      }
      if (live.validity !== 'active') throw new Error(live.validity);
      if (live.scoped_annotations.length) throw new Error('unresolved scoped ruling');
      const origin = live.origin.event_id;
      const terminal = events.get(runId)?.filter(event => event.details?.origin_event_id === origin);
      if (terminal?.length !== 1) throw new Error('missing or ambiguous terminal event for this attempt');
      const sample = inspectRun(runDir, runId, origin, terminal[0]!.details.execution_receipt_sha256);
      if (terminal[0]!.event_type !== `execution_${sample.computationResult.execution_status}`) {
        throw new Error('terminal event disagrees with receipt');
      }
      history.observations.push(sample);
    } catch (error) {
      history.excluded.push({ run_id: runId, path: directory, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const [run_id] of events) {
    if (!present.has(run_id)) {
      history.excluded.push({ run_id, path: '', reason: 'no matching run directory' });
    }
  }
  return history;
}

export function matchingExecutions(history: ExecutionHistory, current: ComputationResultV1) {
  const sample = history.observations.find(row => row.runId === current.run_id);
  if (!sample || executionReceiptDigest(sample.computationResult) !== executionReceiptDigest(current)) return [];
  return history.observations.filter(row => row.workflowSignature === sample.workflowSignature
    && row.computationResult.execution_status === current.execution_status);
}

export function executionHistoryReader(projectRoot: string) {
  let snapshot: ExecutionHistory | undefined;
  return () => snapshot ??= readExecutionHistory(projectRoot);
}

export function bindProposal(history: ExecutionHistory, result: ComputationResultV1, kind: string, proposal: object): ProposalBinding {
  const matches = matchingExecutions(history, result)
    .filter(row => kind !== 'repair' || row.computationResult.failure_reason === result.failure_reason);
  return {
    run_id: result.run_id, kind, proposal_sha256: sha256Text(canonicalJson(proposal)),
    sources: matches.map(row => ({
      run_id: row.runId, origin: row.origin, receipt_sha256: executionReceiptDigest(row.computationResult),
    })),
  };
}

// The evidence for a suggestion is the set at its creation. Later runs
// cannot repair an invalid source, even with an identical script and output.
export function proposalSupport(history: ExecutionHistory, runId: string, kind: string, proposal: object) {
  const bindings = history.bindings.filter(row => row.run_id === runId && row.kind === kind);
  const hash = sha256Text(canonicalJson(proposal));
  const matches = bindings.filter(row => row.proposal_sha256 === hash);
  if (!bindings.length) return null;
  if (matches.length !== 1) throw new Error('Proposal changed or missing a unique content binding');
  const observations = currentSources(history, matches[0]!);
  return { proposal_sha256: hash, observations };
}

function currentSources(history: ExecutionHistory, { sources, run_id: runId, kind }: ProposalBinding) {
  const byRun = new Map(history.observations.map(row => [row.runId, row]));
  const ids = new Set(sources.map(row => row.run_id));
  if (ids.size !== sources.length || !ids.has(runId) || ids.size < (kind === 'innovate' ? 4 : kind === 'optimize' ? 3 : 2)) {
    throw new Error('Insufficient unique proposal sources');
  }
  return sources.map(source => {
    const row = byRun.get(source.run_id);
    if (!row || row.origin !== source.origin || source.receipt_sha256 !== executionReceiptDigest(row.computationResult)) {
      throw new Error(`Proposal source ${source.run_id} changed or is no longer eligible. Retain the historical proposal for reference only.`);
    }
    return row;
  });
}

// A dismissal remains a human preference. Never turn an invalidated source
// into support for the proposal, or automatically reopen it.
export function suppressedProposals(history: ExecutionHistory, runId: string,
    decisions: Array<{ proposal_id: string; proposal_sha256?: string }>) {
  const origin = history.observations.find(row => row.runId === runId)?.origin;
  return history.suppressions.filter(row => origin && row.origin_event_id === origin && row.run_id === runId).map(row => {
    const previous = decisions.find(item => item.proposal_id === row.prior_proposal_id);
    const binding = history.bindings.find(item => item.proposal_sha256 === previous?.proposal_sha256 && item.kind === row.kind);
    let reason: string | null = null;
    try {
      if (!binding) throw new Error('Prior decision has no matching proposal binding');
      currentSources(history, binding);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    return { ...row, prior_run_id: binding?.run_id ?? null,
      status: reason ? 'manual_review_required' : 'duplicate', reason };
  });
}

/** Only report recorded facts. A producer signal or a verification file
 * alone cannot attest a conclusion, a package use or a realized benefit. */
export function executionHistoryView(projectRoot: string, history = readExecutionHistory(projectRoot)) {
  const { observations, excluded } = history;
  const included = observations.map(row => {
    const result = row.computationResult;
    const declared = result.feedback_lowering;
    const checks = result.verification_refs?.check_run_refs ?? [];
    let indexStatus: string = 'unknown';
    let indexError: string | null = null;
    if (result.execution_status === 'completed') {
      try {
        const scope = { projectRoot, runId: row.runId, runDir: row.directory, computationResult: result };
        const head = history.verificationHeads.get(row.runId) ?? '';
        assertCurrentVerification(scope, head);
        const verdictRef = result.verification_refs?.subject_verdict_refs?.[0];
        if (!verdictRef) throw new Error('Missing verification index');
        const verdict = JSON.parse(resolveVerifiedRunArtifact(row.directory, row.runId, verdictRef, 'verdict').bytes.toString('utf8'));
        if (checks.length || verdict.check_run_refs?.length) {
          const { decisive } = readVerificationIndex(scope, head);
          indexStatus = decisive.some(entry => entry.check.status === 'failed') ? 'failed'
            : decisive.some(entry => entry.check.status === 'blocked') ? 'blocked'
            : decisive.length ? 'passed' : 'unknown';
        }
      } catch (error) {
        indexError = error instanceof Error ? error.message : String(error);
      }
    }
    const references = checks.map(ref => {
      try {
        const record = resolveVerifiedRunArtifact(row.directory, row.runId, ref, 'verification record');
        const check = JSON.parse(record.bytes.toString('utf8'));
        return { uri: ref.uri, content_matches: true, recorded_status: check.run_id === row.runId ? check.status ?? null : null };
      } catch {
        return { uri: ref.uri, content_matches: false };
      }
    });
    return {
      run_id: row.runId, origin_event_id: row.origin,
      execution: result.execution_status, method_signature: row.workflowSignature,
      declared_packages: row.packageNames, actual_use: 'unknown',
      manifest: toPosixRelative(projectRoot, row.manifestPath),
      receipt: toPosixRelative(projectRoot, path.join(row.directory, 'artifacts/computation_result_v1.json')),
      failure_reason: result.failure_reason ?? null,
      producer_signal: declared?.signal ?? null,
      scientific_outcome: 'unknown', verification_records: references,
      recorded_decisive_checks: indexStatus, verification_index_error: indexError,
      validation: 'unknown', adoption: 'unknown', realized_benefit: 'unknown',
    };
  });
  return { completed_executions: included.filter(row => row.execution === 'completed').length,
    failed_executions: included.filter(row => row.execution === 'failed').length, included, excluded };
}

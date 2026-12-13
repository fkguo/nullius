import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ApprovalPacketV1, FinalConclusionsV1 } from '@nullius/shared';
import { createArtifactRefV1, invalidParams, makeScopedArtifactUri, readIntegrityReceipts, sortKeysRecursive } from '@nullius/shared';
import { readRunDirFor, resolveEvidencePath } from '../run-directories.js';
import { assertWritableRunId, runDirFor } from '../run-paths.js';
import { makeRunArtifactUri } from '../computation/artifact-refs.js';
import { sha256Text, toPosixRelative } from '../computation/io.js';
import { canonicalJson } from '../validity-ledger.js';
import { StateManager } from '../state-manager.js';
import { evaluateConclusion, readClaim, dependencyLimit, type ConclusionEvidence } from './conclusion-evidence.js';
import { sha256Bytes, resolveVerifiedRunArtifact } from './validation-chain-binding.js';
import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';
import artifactRefSchema from '../../../../meta/schemas/artifact_ref_v1.schema.json' with { type: 'json' };
import finalConclusionsSchema from '../../../../meta/schemas/final_conclusions_v1.schema.json' with { type: 'json' };
import { conclusionHistory, prepareApprovalFiles, readApprovalPacket } from '../approval-packet.js';
import { createStateManager, requireState } from './common.js';
import { OrchRunRequestFinalConclusionsSchema } from './schemas.js';
import type { RunState } from '../types.js';
type AjvConstructor = new (options: Record<string, unknown>) => {
  addSchema?: (schema: Record<string, unknown>, key?: string) => void;
  compile: (schema: Record<string, unknown>) => {
    (value: unknown): boolean;
    errors?: unknown[];
  };
};

const ajv = new (Ajv2020 as unknown as AjvConstructor)({
  allErrors: true,
  strict: false,
  validateFormats: false,
});

ajv.addSchema?.(
  artifactRefSchema as Record<string, unknown>,
  'https://nullius.dev/schemas/artifact_ref_v1.schema.json',
);

const finalConclusionsValidator = ajv.compile(finalConclusionsSchema as Record<string, unknown>);

function assertFinalConclusionsValid(raw: unknown): FinalConclusionsV1 {
  if (!finalConclusionsValidator(raw)) {
    throw invalidParams('final_conclusions_v1 validation failed', {
      validation_layer: 'final_conclusions',
      issues: finalConclusionsValidator.errors ?? [],
    });
  }
  return raw as FinalConclusionsV1;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const packetName = 'approval_packet_v1.json';
const finalName = 'final_conclusions_v1.json';
const snapshotName = 'computation_result_v1.json';

function approvalDirectory(id: string) {
  if (!/^A5-[0-9]+$/.test(id)) throw invalidParams('Invalid A5 request identifier.');
  return 'approvals/' + id;
}

function decisionUri(runId: string, artifactName: string) {
  return makeScopedArtifactUri({ scheme: 'orch', scope: 'runs', scopeId: runId, artifactName });
}

function buildPacket(id: string, evidence: ConclusionEvidence): ApprovalPacketV1 {
  const { binding, gate, result } = evidence;
  const { claim } = binding.content;
  return {
    schema_version: 1, approval_id: id, gate_id: 'A5', run_id: result.run_id,
    purpose: claim.purpose, requested_at: new Date().toISOString(),
    plan: ['Review the quoted statement in its original context and inspect each linked result.'],
    checklist: [
      'Does the scope cover exactly the checked quantities, alternatives and uncertainties?',
      'Could the controls detect an incorrect result? Check the raw observations and reference inputs.',
      'Assess shared assumptions, method and input independence, reviewer independence and material dependencies.',
    ],
    risks: [claim.limitations, dependencyLimit], budgets: {}, commands: [],
    rollback: 'Reject this request before revising it. Preserve any later contradictory evidence.',
    outputs: [snapshotName, finalName],
    details_md: [claim.statement, claim.scope, gate.summary, claim.independence,
      ...(binding.content.superseded ?? []).map(item =>
        'Superseded check (' + item.status + '): ' + item.summary + '\n\nReason for replacement: ' + item.reason),
    ].join('\n\n'),
    execution_binding: binding,
  };
}

function reviewText(packet: ApprovalPacketV1, short = false) {
  return [
    '# ' + packet.approval_id + ' · ' + packet.run_id, packet.purpose, packet.details_md,
    ...packet.risks, ...packet.checklist, 'Review the authoritative ' + packetName + ' before deciding.',
    ...(short ? [] : [json(packet.execution_binding)]),
  ].join('\n\n');
}

function recheck(root: string, runId: string, packet: ApprovalPacketV1) {
  const binding = packet.execution_binding;
  const evaluated = evaluateConclusion(root, runId, binding?.content.claim);
  if (!binding || !evaluated.binding || binding.sha256 !== evaluated.binding.sha256
    || sha256Text(canonicalJson(binding.content)) !== binding.sha256) {
    throw invalidParams('A5 evidence changed or is incomplete. ' + evaluated.gate.summary);
  }
  return evaluated;
}

function requireRecordedRequest(root: string, runId: string, id: string, digest: string) {
  const { pending, expired } = historyForRun(root, runId);
  if (expired || !pending || pending.approval_id !== id || pending.packet_sha256 !== digest) {
    throw invalidParams('No matching A5 request recorded for this packet.');
  }
}

function requireSnapshot(root: string, runId: string, packet: ApprovalPacketV1) {
  const dir = path.join(runDirFor(root, runId), approvalDirectory(packet.approval_id));
  const evidence = recheck(root, runId, packet);
  for (const [name, text] of [[snapshotName, evidence.original], ['packet.md', reviewText(packet)],
    ['packet_short.md', reviewText(packet, true)]] as const) {
    const file = resolveEvidencePath(root, path.join(dir, name));
    if (!fs.readFileSync(file).equals(Buffer.from(text))) throw invalidParams('Changed A5 review material: ' + name);
  }
  return evidence;
}

export function prepareFinalConclusionsApproval(params: {
  approvalId: string; note?: string; packetBytes: Buffer; projectRoot: string; state: RunState;
}) {
  const { approvalId, projectRoot, state, packetBytes } = params;
  const runId = state.run_id;
  const pending = state.pending_approval;
  if (!runId || pending?.category !== 'A5' || pending.approval_id !== approvalId
    || !packetBytes || sha256Bytes(packetBytes) !== pending.packet_sha256) {
    throw invalidParams('A5 requires the exact SHA-verified approval packet bytes and matching pending request.');
  }
  const packet = JSON.parse(packetBytes.toString('utf8')) as ApprovalPacketV1;
  if (packet.gate_id !== 'A5' || packet.run_id !== runId || packet.approval_id !== approvalId) {
    throw invalidParams('A5 approval packet does not match the pending request.');
  }
  requireRecordedRequest(projectRoot, runId, approvalId, pending.packet_sha256);
  const { result, binding, gate } = requireSnapshot(projectRoot, runId, packet);
  const dir = approvalDirectory(approvalId);
  const finalFile = path.join(runDirFor(projectRoot, runId), dir, finalName);
  const finalUri = decisionUri(runId, dir + '/' + finalName);
  const payload = assertFinalConclusionsValid({
    schema_version: 1, run_id: runId, approval_id: approvalId, gate_id: 'A5',
    source_result_ref: createArtifactRefV1({
      uri: makeRunArtifactUri(runId, dir + '/' + snapshotName), sha256: binding.content.source_sha256,
      kind: 'computation_result', produced_by: '@nullius/orchestrator',
    }),
    objective_title: result.objective_title, source_result_summary: result.summary,
    produced_artifact_refs: result.produced_artifact_refs,
    verification_check_run_refs: result.verification_refs?.check_run_refs ?? [],
    approval_packet_ref: createArtifactRefV1({
      uri: decisionUri(runId, dir + '/' + packetName), sha256: pending.packet_sha256,
      kind: 'approval_packet', size_bytes: packetBytes.length, produced_by: '@nullius/orchestrator',
    }),
    verification_summary: gate, summary: binding.content.claim.statement, created_at: new Date().toISOString(),
    provenance: {
      orchestrator_component: '@nullius/orchestrator', trigger_surface: 'post_a5_approval_consumer',
      approved_via: 'orch_run_approve', ...(params.note ? { note: params.note } : {}),
    },
  });
  const after = json(payload);
  const files = prepareApprovalFiles(projectRoot, [{ file: finalFile, before: null, after }]);
  return {
    final_conclusions_path: toPosixRelative(projectRoot, finalFile), final_conclusions_uri: finalUri,
    final_conclusions_sha256: sha256Text(after),
    publication: { ...files, check() { requireSnapshot(projectRoot, runId, packet); files.check(); } },
  };
}

// The local ledger anchors a recorded decision. Its existence alone says
// nothing about whether the same statement still has current support.
function historyForRun(root: string, runId: string, events?: Record<string, unknown>[]) {
  const file = new StateManager(root).ledgerPath;
  const entries = events ?? (fs.existsSync(file) ? fs.readFileSync(resolveEvidencePath(root, file), 'utf8')
    .split('\n').filter(line => line.trim()).map(line => JSON.parse(line)) : []);
  return conclusionHistory(entries, runId);
}

type DecisionView = {
  final_conclusions: Record<string, unknown> | null;
  final_conclusions_error: Record<string, unknown> | null;
};

type DecisionLedger = { events: Record<string, unknown>[]; invalidLines: number };

export function readRunConclusion(root: string, runId: string, state?: RunState, ledger?: DecisionLedger): DecisionView {
  const absent = { final_conclusions: null, final_conclusions_error: null };
  try {
    let recorded: Record<string, unknown> | undefined;
    let reason = 'No bound claim. Historical record only.';
    try { recorded = historyForRun(root, runId, ledger?.events).approved; }
    catch (error) {
      if (!state?.artifacts?.final_conclusions_v1) throw error;
      reason = 'Historical only. Cannot replay approval history: ' + String(error);
    }
    const decision = recorded?.final_conclusions_sha256 ? recorded : undefined;
    const dir = readRunDirFor(root, runId);
    // An intact local copy remains inspectable after receipt loss. Accept
    // only its canonical location and the exact run/approval pair in state.
    const historicalId = !decision && state?.artifacts?.final_conclusions_v1
      && state.artifacts.final_conclusions_v1 !== toPosixRelative(root, path.join(dir, finalName))
      ? state.gate_satisfied?.A5 : undefined;
    const id = decision?.approval_id ?? historicalId;
    const relative = id ? approvalDirectory(String(id)) + '/' + finalName : finalName;
    const file = resolveEvidencePath(root, path.join(dir, relative));
    const pointer = toPosixRelative(root, file);
    const statePath = state?.artifacts?.final_conclusions_v1;
    const stateId = state?.gate_satisfied?.A5;
    if ((statePath && statePath !== pointer) || (decision && stateId && stateId !== decision.approval_id)) {
      throw invalidParams('Final decision pointer does not match the run and approval.');
    }
    if (!fs.existsSync(file)) {
      if (!decision && !state?.artifacts?.final_conclusions_v1 && !state?.gate_satisfied?.A5) return absent;
      throw invalidParams('Recorded final conclusions are missing.');
    }
    const raw = fs.readFileSync(file);
    const artifact = assertFinalConclusionsValid(JSON.parse(raw.toString('utf8')));
    if (artifact.run_id !== runId || artifact.gate_id !== 'A5') throw invalidParams('Final decision run or gate mismatch.');
    let current = 'historical';
    if (historicalId) {
      if (artifact.approval_id !== historicalId) throw invalidParams('Historical approval ID mismatch.');
      reason = 'Historical only. Missing or conflicting approval ledger evidence.';
    }
    if (decision) {
      const id = String(decision.approval_id);
      const approval = approvalDirectory(id);
      if (artifact.approval_id !== id || decision.final_conclusions_path !== pointer
        || decision.final_conclusions_sha256 !== sha256Bytes(raw)
        || artifact.approval_packet_ref.sha256 !== decision.packet_sha256
        || artifact.approval_packet_ref.uri !== decisionUri(runId, approval + '/' + packetName)) {
        throw invalidParams('Final decision does not match its committed receipt.');
      }
      try {
        const bytes = fs.readFileSync(resolveEvidencePath(root, path.join(dir, approval, packetName)));
        if (sha256Bytes(bytes) !== decision.packet_sha256) throw invalidParams('Approval packet changed.');
        const packet = JSON.parse(bytes.toString('utf8')) as ApprovalPacketV1;
        if (packet.run_id !== runId || packet.approval_id !== id || packet.gate_id !== 'A5'
          || !readIntegrityReceipts(root).some(receipt => receipt.schema_version === 2 && receipt.run_id === runId && receipt.approval_id === id
            && receipt.packet_sha256 === decision.packet_sha256
            && sha256Text(JSON.stringify(sortKeysRecursive(receipt))) === decision.integrity_receipt_sha256)) {
          throw invalidParams('Missing matching approval and integrity receipt.');
        }
        resolveVerifiedRunArtifact(dir, runId, artifact.source_result_ref, 'approved source');
        if (ledger?.invalidLines) {
          reason = 'Historical only. The approval ledger contains unreadable entries.';
        } else if (state && (!statePath || !stateId)) {
          reason = 'Historical only. Local state is missing a decision pointer.';
        } else {
          const evidence = recheck(root, runId, packet);
          current = 'current';
          reason = evidence.gate.summary;
        }
      } catch (error) {
        current = 'stale';
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      final_conclusions: {
        run_id: runId, artifact_path: pointer, artifact_uri: decisionUri(runId, relative),
        approval_id: artifact.approval_id, objective_title: artifact.objective_title,
        summary: artifact.summary, created_at: artifact.created_at,
        verification_summary: artifact.verification_summary, current_acceptance: current,
        current_reason: reason, produced_artifact_refs: artifact.produced_artifact_refs,
        source_result_ref: artifact.source_result_ref, approval_packet_ref: artifact.approval_packet_ref,
      },
      final_conclusions_error: null,
    };
  } catch (error) {
    return { ...absent, final_conclusions_error: {
      code: 'FINAL_CONCLUSIONS_INVALID', run_id: runId, message: error instanceof Error ? error.message : String(error),
    } };
  }
}

export function readFinalConclusionsView(projectRoot: string, state: RunState, ledger?: DecisionLedger): DecisionView {
  if (!state.run_id || (!state.artifacts?.final_conclusions_v1 && !state.gate_satisfied?.A5
    && ledger && !ledger.events.some(row => row.run_id === state.run_id && row.event_type === 'approval_approved'
      && (row.details as Record<string, unknown>)?.final_conclusions_sha256))) {
    return { final_conclusions: null, final_conclusions_error: null };
  }
  return readRunConclusion(projectRoot, state.run_id, state, ledger);
}

export function readResearchOutcomeProjectionView(root: string, state: RunState, view = readFinalConclusionsView(root, state)) {
  const record = view.final_conclusions;
  if (!record || record.current_acceptance !== 'current') {
    return { research_outcome_projection: null, research_outcome_projection_error: view.final_conclusions_error };
  }
  return {
    research_outcome_projection: {
      projection_status: 'partial', source_final_conclusions_path: record.artifact_path,
      source_final_conclusions_uri: record.artifact_uri, objective_title: record.objective_title, summary: record.summary,
      candidate_artifacts: record.produced_artifact_refs,
      candidate_produced_by: { agent_id: '@nullius/orchestrator', run_id: state.run_id },
      missing_for_research_outcome_v1: ['lineage_id', 'strategy_ref', 'metrics', 'rdi_scores'],
      reason: 'Human approval does not establish outcome metrics or strategy identity.',
    },
    research_outcome_projection_error: null,
  };
}

export async function handleOrchRunRequestFinalConclusions(
  params: z.output<typeof OrchRunRequestFinalConclusionsSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  const runId = params.run_id;
  assertWritableRunId(projectRoot, runId);
  if (state.run_id !== runId) throw invalidParams('Current orchestrator state does not match the requested run_id.');
  const pending = state.pending_approval;
  if (pending && pending.category !== 'A5') throw invalidParams('Another pending approval must be resolved first.');
  const approved = state.gate_satisfied?.A5;
  const base = { run_id: runId, gate_id: 'A5', uri: 'orch://runs/' + runId };
  function unavailable(summary: string, decision = 'unavailable') {
    return {
      ...base, status: approved ? 'not_ready' : decision === 'block' ? 'blocked' : decision === 'hold' ? 'not_ready' : 'unavailable',
      ...(approved || pending ? { approval_id: approved ?? pending?.approval_id } : {}),
      requires_approval: false, ready_for_final_conclusions: false, gate_decision: decision, gate_summary: summary, message: summary,
    };
  }
  let publishing = false;
  try {
    const claim = params.claim ? readClaim(projectRoot, params.claim) : undefined;
    const history = historyForRun(projectRoot, runId);
    if (history.pending && !pending) {
      return unavailable('Recorded request ' + history.pending.approval_id + ' is missing from local state. Preserve this copy and restore a consistent project backup in a separate directory.');
    }
    if (approved || state.artifacts?.final_conclusions_v1 || history.approved) {
      const view = readRunConclusion(projectRoot, runId, state);
      const record = view.final_conclusions;
      if (!record || record.current_acceptance !== 'current') {
        const { gate } = evaluateConclusion(projectRoot, runId);
        return unavailable(String(record?.current_reason ?? view.final_conclusions_error?.message ?? gate.summary),
          gate.decision === 'block' ? 'block' : 'unavailable');
      }
      if (claim) {
        const dir = approvalDirectory(String(record.approval_id));
        const file = resolveEvidencePath(projectRoot, path.join(runDirFor(projectRoot, runId), dir, packetName));
        const packet = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (canonicalJson(claim) !== canonicalJson(packet.execution_binding.content.claim)) return unavailable('A different claim was approved.');
      }
      return { ...base, status: 'already_approved', approval_id: approved, gate_decision: 'pass',
        gate_summary: record.current_reason, requires_approval: false, ready_for_final_conclusions: true };
    }
    if (manager.checkStopPause() || manager.isApprovalBudgetExhausted(state)) {
      return unavailable('A5 is paused, stopped or out of approval budget.');
    }
    if (pending) {
      if (state.run_status !== 'awaiting_approval' || manager.isApprovalTimedOut(state)
        || (pending.timeout_at !== null && !Number.isFinite(Date.parse(pending.timeout_at)))) {
        return unavailable('The pending A5 request cannot be approved. Explicitly reject it before reapplying.');
      }
      const recorded = readApprovalPacket(projectRoot, state, pending.approval_id);
      requireRecordedRequest(projectRoot, runId, pending.approval_id, recorded.binding.packet_sha256);
      const packet = JSON.parse(recorded.packetBytes.toString('utf8')) as ApprovalPacketV1;
      const evidence = requireSnapshot(projectRoot, runId, packet);
      if (claim && canonicalJson(claim) !== canonicalJson(evidence.binding.content.claim)) {
        return unavailable('A different claim is pending. Reject it before replacing it.');
      }
      return {
        ...base, status: 'requires_approval', requires_approval: true, gate_decision: 'pass', gate_summary: evidence.gate.summary,
        approval_id: pending.approval_id, approval_packet_sha256: recorded.binding.packet_sha256,
        packet_path: pending.packet_path, packet_json_path: toPosixRelative(projectRoot, recorded.packetJsonPath),
      };
    }
    if (state.run_status !== 'completed') return unavailable('A5 requires a completed computation.');
    const evidence = evaluateConclusion(projectRoot, runId, claim);
    if (!evidence.binding) return unavailable(evidence.gate.summary, evidence.gate.decision);
    const id = 'A5-' + String((state.approval_seq.A5 ?? 0) + 1).padStart(4, '0');
    const dir = path.join(runDirFor(projectRoot, runId), approvalDirectory(id));
    const packet = buildPacket(id, evidence);
    const packetText = json(packet);
    const publication = prepareApprovalFiles(projectRoot, [
      { file: path.join(dir, snapshotName), before: null, after: evidence.original },
      { file: path.join(dir, 'packet_short.md'), before: null, after: reviewText(packet, true) },
      { file: path.join(dir, 'packet.md'), before: null, after: reviewText(packet) },
      { file: path.join(dir, packetName), before: null, after: packetText },
    ]);
    const packet_path = toPosixRelative(projectRoot, path.join(dir, 'packet_short.md'));
    const digest = sha256Text(packetText);
    publishing = true;
    const approvalId = manager.requestApproval(state, 'A5', {
      packet_path, packet_sha256: digest, note: params.note, allow_completed: true,
      before_commit: () => publication.publish(() => assertWritableRunId(projectRoot, runId)),
      commit_guard: () => { recheck(projectRoot, runId, packet); publication.check(); },
      on_commit_failure: publication.cleanup,
    });
    return {
      ...base, status: 'requires_approval', requires_approval: true,
      gate_decision: 'pass', gate_summary: evidence.gate.summary,
      approval_id: approvalId, approval_packet_sha256: digest,
      packet_path, packet_json_path: toPosixRelative(projectRoot, path.join(dir, packetName)),
    };
  } catch (error) {
    if (publishing) throw error;
    if (pending || approved || params.claim) return unavailable(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

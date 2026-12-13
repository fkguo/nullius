import * as path from 'node:path';
import type { ComputationManifestV1, ComputationResultV1, MutationProposalV1 } from '@nullius/shared';
import {
  computeSignalKey,
  createMemoryGraph,
} from '@nullius/shared';
import { makeRunArtifactUri } from './artifact-refs.js';
import { type ExecutionHistory } from './execution-history.js';
import { maybeGenerateRepairProposal } from './repair-gene-library.js';

function memoryGraphDbPath(projectRoot: string): string {
  return path.join(projectRoot, '.nullius', 'memory-graph.sqlite');
}

function dependencySignals(manifest: ComputationManifestV1): string[] {
  const signals: string[] = [];
  const dependencies = manifest.dependencies ?? {};
  for (const pkg of dependencies.mathematica_packages ?? []) {
    signals.push(`package:mathematica:${pkg}`);
  }
  for (const pkg of dependencies.julia_packages ?? []) {
    signals.push(`package:julia:${pkg}`);
  }
  for (const pkg of dependencies.python_packages ?? []) {
    signals.push(`package:python:${pkg}`);
  }
  return signals;
}

async function recordBoundary(params: {
  projectRoot: string;
  runId: string;
  signals: string[];
  geneId: string;
  success: boolean;
  reason?: string;
  detailsArtifactUri?: string | null;
  validationPassed?: boolean;
}): Promise<void> {
  const graph = createMemoryGraph({ dbPath: memoryGraphDbPath(params.projectRoot) });
  const signalKey = computeSignalKey(params.signals);
  await graph.recordSignalSnapshot(params.runId, params.signals);
  await graph.recordOutcome(params.runId, params.geneId, {
    signal_key: signalKey,
    success: params.success,
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.detailsArtifactUri ? { details_artifact_uri: params.detailsArtifactUri } : {}),
    ...(params.validationPassed !== undefined ? { validation_passed: params.validationPassed } : {}),
  });
  await graph.aggregateEdges();
}

export async function recordComputationResultToMemoryGraph(params: {
  projectRoot: string;
  manifest: ComputationManifestV1;
  history?: ExecutionHistory;
  computationResult: ComputationResultV1;
}): Promise<{
  repairProposalPath: string | null;
  repairProposalId: string | null;
  repairProposal: MutationProposalV1 | null;
  priorProposalId: string | null;
  repairProposalSuppressed: boolean;
  repairSuppressionDecision: string | null;
  repairProposalFingerprint: string | null;
}> {
  const result = params.computationResult;
  const signals = [
    'boundary:compute_result',
    `execution_status:${result.execution_status}`,
    ...(result.feedback_lowering ? [
      `declared_feedback_signal:${result.feedback_lowering.signal}`,
      `requested_decision_kind:${result.feedback_lowering.decision_kind}`,
    ] : []),
    'dependency_evidence:declaration_only',
    ...dependencySignals(params.manifest).sort(),
  ];
  if (result.failure_reason) {
    signals.push(`failure_reason:${result.failure_reason}`);
  }
  await recordBoundary({
    projectRoot: params.projectRoot,
    runId: result.run_id,
    signals,
    geneId: `boundary:compute_result:${result.execution_status}`,
    success: result.execution_status === 'completed',
    reason: result.failure_reason ?? result.summary,
    detailsArtifactUri: makeRunArtifactUri(result.run_id, 'artifacts/computation_result_v1.json'),
  });
  const proposal = await maybeGenerateRepairProposal({
    projectRoot: params.projectRoot,
    runId: result.run_id,
    history: params.history,
    signals,
    computationResult: result,
  });
  const suppressedProposal = proposal && !('proposalPath' in proposal) ? proposal : null;
  return {
    repairProposalPath: proposal && 'proposalPath' in proposal ? proposal.proposalPath : null,
    repairProposal: proposal && 'proposal' in proposal ? proposal.proposal : null,
    priorProposalId: suppressedProposal?.priorProposalId ?? null,
    repairProposalId: proposal && 'proposal' in proposal ? proposal.proposal.proposal_id : null,
    repairProposalSuppressed: Boolean(suppressedProposal?.suppressed),
    repairSuppressionDecision: suppressedProposal?.decision ?? null,
    repairProposalFingerprint: suppressedProposal?.proposalFingerprint ?? null,
  };
}

export async function recordVerificationToMemoryGraph(params: {
  projectRoot: string;
  runId: string;
  status: 'passed' | 'failed' | 'blocked';
  summary: string;
  checkRunUri: string;
}): Promise<void> {
  await recordBoundary({
    projectRoot: params.projectRoot,
    runId: params.runId,
    signals: [
      'boundary:verification',
      'check_kind:decisive_verification',
      `verification_status:${params.status}`,
      params.summary,
    ],
    geneId: `boundary:verification:${params.status}`,
    success: params.status === 'passed',
    reason: params.summary,
    detailsArtifactUri: params.checkRunUri,
    validationPassed: params.status === 'passed',
  });
}

export async function recordFinalConclusionsToMemoryGraph(params: {
  projectRoot: string;
  runId: string;
  approvalId: string;
  finalConclusionsUri: string;
  summary: string;
}): Promise<void> {
  await recordBoundary({
    projectRoot: params.projectRoot,
    runId: params.runId,
    signals: [
      'boundary:final_conclusions',
      'gate:A5',
      `approval_id:${params.approvalId}`,
      'final_conclusions_status:approved',
      params.summary,
    ],
    geneId: 'boundary:final_conclusions:A5',
    success: true,
    reason: params.summary,
    detailsArtifactUri: params.finalConclusionsUri,
    validationPassed: true,
  });
}

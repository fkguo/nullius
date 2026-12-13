import { runDirFor } from '../run-paths.js';
import { createHash } from 'node:crypto';
import { shortId } from '@nullius/shared';
import * as path from 'node:path';
import type { ComputationManifestV1, ComputationResultV1, MutationProposalV1 } from '@nullius/shared';
import { writeJsonAtomic } from './io.js';
import { matchingExecutions, readExecutionHistory, type ExecutionHistory } from './execution-history.js';
import { mutationProposalFingerprint, shouldSuppressProposal } from '../proposal-decisions.js';

function mutationArtifactPath(projectRoot: string, runId: string, kind: 'optimize' | 'innovate'): string {
  return path.join(runDirFor(projectRoot, runId), `mutation_proposal_${kind}_v1.json`);
}

function strategyFor(kind: 'optimize' | 'innovate'): MutationProposalV1['strategy'] {
  return kind === 'optimize'
    ? { rigor: 0.8, creativity: 0.35, verbosity: 0.45, risk_tolerance: 0.25, obedience: 0.9 }
    : { rigor: 0.7, creativity: 0.6, verbosity: 0.45, risk_tolerance: 0.35, obedience: 0.85 };
}

function buildProposal(params: {
  kind: 'optimize' | 'innovate';
  runId: string;
  signalSummary: string[];
}): MutationProposalV1 {
  const hash = createHash('sha1').update(params.signalSummary[1]!).digest('hex').slice(0, 8);
  return {
    proposal_id: `mp_${shortId()}`,
    mutation_type: params.kind,
    gene_id: `gene_${params.kind}_${hash}`,
    signals: params.signalSummary,
    strategy: strategyFor(params.kind),
    gate_level: params.kind === 'optimize' ? 'A0' : 'A2',
    status: 'proposed',
    run_id: params.runId,
    created_at: new Date().toISOString(),
  };
}

export function maybeGenerateOpportunityProposals(params: {
  projectRoot: string;
  runId: string;
  manifest: ComputationManifestV1;
  computationResult: ComputationResultV1;
  history?: ExecutionHistory;
}): {
  optimize: { proposalPath: string; proposal: MutationProposalV1 } | { suppressed: true; proposalFingerprint: string; priorProposalId: string; decision: string } | null;
  innovate: { proposalPath: string; proposal: MutationProposalV1 } | { suppressed: true; proposalFingerprint: string; priorProposalId: string; decision: string } | null;
} {
  if (params.computationResult.execution_status !== 'completed') {
    return { optimize: null, innovate: null };
  }
  if (params.runId !== params.computationResult.run_id) return { optimize: null, innovate: null };
  const matches = matchingExecutions(params.history ?? readExecutionHistory(params.projectRoot), params.computationResult);
  const signature = matches.find(row => row.runId === params.runId);
  if (!signature?.packageNames.length || matches.length < 2) return { optimize: null, innovate: null };

  const ecosystems = [...new Set(signature.packageNames.map(name => name.split(':')[0]!))];
  let optimize: { proposalPath: string; proposal: MutationProposalV1 } | { suppressed: true; proposalFingerprint: string; priorProposalId: string; decision: string } | null = null;
  if (matches.length >= 3) {
    const proposal = buildProposal({
      kind: 'optimize',
      runId: params.runId,
      signalSummary: [
        'opportunity:optimize',
        `workflow_signature:${signature.workflowSignature}`,
        `completed_executions:${matches.length}`,
        ...signature.packageNames,
      ],
    });
    const proposalFingerprint = mutationProposalFingerprint(proposal);
    const suppression = shouldSuppressProposal({
      projectRoot: params.projectRoot,
      proposalKind: 'optimize',
      proposalFingerprint,
    });
    if (suppression.suppressed) {
      optimize = {
        suppressed: true,
        proposalFingerprint,
        priorProposalId: suppression.decision!.proposal_id,
        decision: suppression.decision!.decision,
      };
    } else {
      const proposalPath = mutationArtifactPath(params.projectRoot, params.runId, 'optimize');
      writeJsonAtomic(proposalPath, proposal);
      optimize = { proposalPath, proposal };
    }
  }

  let innovate: { proposalPath: string; proposal: MutationProposalV1 } | { suppressed: true; proposalFingerprint: string; priorProposalId: string; decision: string } | null = null;
  if (matches.length >= 4 && ecosystems.length >= 2) {
    const proposal = buildProposal({
      kind: 'innovate',
      runId: params.runId,
      signalSummary: [
        'opportunity:innovate',
        `workflow_signature:${signature.workflowSignature}`,
        `completed_executions:${matches.length}`,
        `ecosystems:${ecosystems.join(',')}`,
        ...signature.toolNames,
      ],
    });
    const proposalFingerprint = mutationProposalFingerprint(proposal);
    const suppression = shouldSuppressProposal({
      projectRoot: params.projectRoot,
      proposalKind: 'innovate',
      proposalFingerprint,
    });
    if (suppression.suppressed) {
      innovate = {
        suppressed: true,
        proposalFingerprint,
        priorProposalId: suppression.decision!.proposal_id,
        decision: suppression.decision!.decision,
      };
    } else {
      const proposalPath = mutationArtifactPath(params.projectRoot, params.runId, 'innovate');
      writeJsonAtomic(proposalPath, proposal);
      innovate = { proposalPath, proposal };
    }
  }

  return { optimize, innovate };
}

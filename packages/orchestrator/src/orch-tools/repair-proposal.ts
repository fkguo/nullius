import type { ExecutionHistory } from '../computation/execution-history.js';
import { repairEvidence } from '../computation/repair-gene-library.js';
import type { RunState } from '../types.js';
import { decisionOverlayForFingerprint, readCurrentProposal, mutationProposalFingerprint } from '../proposal-decisions.js';

function readMutationProposalPointer(state: RunState, artifactKey: string): string | null {
  const pointer = state.artifacts?.[artifactKey];
  return typeof pointer === 'string' && pointer.length > 0 ? pointer : null;
}

function readMutationProposalView(params: {
  projectRoot: string;
  state: RunState;
  history?: () => ExecutionHistory;
  artifactKey: string;
  missingCode: string;
  invalidCode: string;
}): {
  proposal: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
} {
  const pointer = readMutationProposalPointer(params.state, params.artifactKey);
  if (!pointer || !params.state.run_id) {
    return { proposal: null, error: null };
  }
  try {
    const kind = params.artifactKey === 'mutation_proposal_repair_v1' ? 'repair'
      : params.artifactKey === 'mutation_proposal_optimize_v1' ? 'optimize' : 'innovate';
    const current = readCurrentProposal(params.projectRoot, params.state, kind, params.history);
    if (!current) {
      return {
        proposal: null,
        error: {
          code: params.missingCode,
          message: `mutation proposal pointer exists but file is missing at ${pointer}.`,
        },
      };
    }
    const { proposal } = current;
    const overlay = decisionOverlayForFingerprint({
      projectRoot: params.projectRoot,
      proposalKind: kind,
      proposalId: proposal.proposal_id,
      contentHash: current.support?.proposal_sha256,
      proposalFingerprint: mutationProposalFingerprint(proposal),
    });
    return {
      proposal: {
        artifact_path: pointer,
        proposal_id: proposal.proposal_id,
        mutation_type: proposal.mutation_type,
        gene_id: proposal.gene_id,
        gate_level: proposal.gate_level,
        status: proposal.status,
        evidence_status: current.support ? 'current' : 'historical_unbound',
        observation_count: current.support?.observations.length ?? null,
        run_id: proposal.run_id ?? params.state.run_id,
        signals: proposal.signals,
        ...(kind === 'repair' ? { evidence: repairEvidence(params.projectRoot, proposal, current.support) } : {}),
        blast_severity: proposal.blast_severity ?? null,
        created_at: proposal.created_at,
        decision: overlay.decision,
        decision_note: overlay.decision_note,
        decision_ts: overlay.decision_ts,
        duplicates_suppressed: overlay.duplicates_suppressed,
      },
      error: overlay.error,
    };
  } catch (error) {
    return {
      proposal: null,
      error: {
        code: params.invalidCode,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function readRepairProposalView(projectRoot: string, state: RunState, history?: () => ExecutionHistory): {
  repair_mutation_proposal: Record<string, unknown> | null;
  repair_mutation_proposal_error: Record<string, unknown> | null;
} {
  const view = readMutationProposalView({
    projectRoot,
    state, history,
    artifactKey: 'mutation_proposal_repair_v1',
    missingCode: 'REPAIR_PROPOSAL_MISSING',
    invalidCode: 'REPAIR_PROPOSAL_INVALID',
  });
  return {
    repair_mutation_proposal: view.proposal,
    repair_mutation_proposal_error: view.error,
  };
}

export function readOptimizeProposalView(projectRoot: string, state: RunState, history?: () => ExecutionHistory): {
  optimize_mutation_proposal: Record<string, unknown> | null;
  optimize_mutation_proposal_error: Record<string, unknown> | null;
} {
  const view = readMutationProposalView({
    projectRoot,
    state, history,
    artifactKey: 'mutation_proposal_optimize_v1',
    missingCode: 'OPTIMIZE_PROPOSAL_MISSING',
    invalidCode: 'OPTIMIZE_PROPOSAL_INVALID',
  });
  return {
    optimize_mutation_proposal: view.proposal,
    optimize_mutation_proposal_error: view.error,
  };
}

export function readInnovateProposalView(projectRoot: string, state: RunState, history?: () => ExecutionHistory): {
  innovate_mutation_proposal: Record<string, unknown> | null;
  innovate_mutation_proposal_error: Record<string, unknown> | null;
} {
  const view = readMutationProposalView({
    projectRoot,
    state, history,
    artifactKey: 'mutation_proposal_innovate_v1',
    missingCode: 'INNOVATE_PROPOSAL_MISSING',
    invalidCode: 'INNOVATE_PROPOSAL_INVALID',
  });
  return {
    innovate_mutation_proposal: view.proposal,
    innovate_mutation_proposal_error: view.error,
  };
}

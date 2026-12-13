import type { ExecutionHistory } from '../computation/execution-history.js';
import type { RunState } from '../types.js';
import { decisionOverlayForFingerprint, readCurrentProposal, skillProposalFingerprint } from '../proposal-decisions.js';

function readSkillProposalPointer(state: RunState): string | null {
  const pointer = state.artifacts?.skill_proposal_v2;
  return typeof pointer === 'string' && pointer.length > 0 ? pointer : null;
}

export function readSkillProposalView(projectRoot: string, state: RunState, history?: () => ExecutionHistory): {
  skill_proposal: Record<string, unknown> | null;
  skill_proposal_error: Record<string, unknown> | null;
} {
  const pointer = readSkillProposalPointer(state);
  if (!pointer || !state.run_id) {
    return { skill_proposal: null, skill_proposal_error: null };
  }
  try {
    const current = readCurrentProposal(projectRoot, state, 'skill', history);
    if (!current) {
      return {
        skill_proposal: null,
        skill_proposal_error: {
          code: 'SKILL_PROPOSAL_MISSING',
          message: `skill proposal pointer exists but file is missing at ${pointer}.`,
        },
      };
    }
    const { proposal } = current;
    const overlay = decisionOverlayForFingerprint({
      projectRoot,
      proposalKind: 'skill',
      proposalId: proposal.proposal_id,
      contentHash: current.support?.proposal_sha256,
      proposalFingerprint: skillProposalFingerprint(proposal),
    });
    return {
      skill_proposal: {
        artifact_path: pointer,
        proposal_id: proposal.proposal_id,
        proposal_type: proposal.proposal_type,
        origin: proposal.origin,
        name: proposal.name,
        gate_level: proposal.gate_level,
        status: proposal.status,
        evidence_status: current.support ? 'current' : 'historical_unbound',
        observation_count: current.support?.observations.length ?? null,
        trigger: proposal.trigger,
        action: proposal.action,
        reference_count: proposal.evidence_traces?.length ?? null,
        referenced_runs: [...new Set(proposal.evidence_traces?.map(trace => trace.run_id) ?? [])],
        created_at: proposal.created_at,
        decision: overlay.decision,
        decision_note: overlay.decision_note,
        decision_ts: overlay.decision_ts,
        duplicates_suppressed: overlay.duplicates_suppressed,
      },
      skill_proposal_error: overlay.error,
    };
  } catch (error) {
    return {
      skill_proposal: null,
      skill_proposal_error: {
        code: 'SKILL_PROPOSAL_INVALID',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

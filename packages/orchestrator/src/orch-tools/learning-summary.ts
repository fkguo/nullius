import { loadProposalDecisionStore } from '../proposal-decisions.js';
import type { ExecutionHistory } from '../computation/execution-history.js';
import { executionHistoryView, suppressedProposals } from '../computation/execution-history.js';
import { readIdeaEngineFeedbackView } from '../computation/idea-engine-feedback.js';
import type { RunState } from '../types.js';
import { readInnovateProposalView, readOptimizeProposalView, readRepairProposalView } from './repair-proposal.js';
import { readSkillProposalView } from './skill-proposal.js';

type ProposalView = Record<string, unknown> | null;
type LearningSummaryEntry = {
  kind: string;
  proposal_id: unknown;
  status: unknown;
  summary: string | null;
  decision?: unknown;
  decision_note?: unknown;
  decision_ts?: unknown;
  duplicates_suppressed?: boolean;
  top_signals?: string[];
  pattern_kind?: unknown;
};

function firstSignals(proposal: ProposalView): string[] {
  const signals = proposal?.signals;
  return Array.isArray(signals)
    ? signals.filter((value): value is string => typeof value === 'string').slice(0, 3)
    : [];
}

function whySuggested(kind: string, proposal: ProposalView): string | null {
  if (!proposal) return null;
  switch (kind) {
    case 'repair':
      return 'Repeated failed compute signals matched the same repair-worthy pattern more than once.';
    case 'skill': {
      const trigger = proposal.trigger;
      const patternKind = trigger && typeof trigger === 'object' ? (trigger as Record<string, unknown>).pattern_kind : null;
      if (patternKind === 'package_usage_pattern') {
        return 'The same declared package/workflow pattern recurred in completed runs. Actual package use and reuse benefits are unknown.';
      }
      return 'The same agent-trace pattern repeated enough times to justify a reusable skill suggestion.';
    }
    case 'optimize':
      return 'Repeated completed executions suggest an optimization opportunity to investigate.';
    case 'innovate':
      return 'Repeated executions declaring multiple ecosystems suggest an innovation opportunity to investigate.';
    default:
      return null;
  }
}

export function readLearningViews(projectRoot: string, state: RunState, observations: () => ExecutionHistory) {
  const repair = readRepairProposalView(projectRoot, state, observations);
  const optimize = readOptimizeProposalView(projectRoot, state, observations);
  const innovate = readInnovateProposalView(projectRoot, state, observations);
  const skill = readSkillProposalView(projectRoot, state, observations);
  const entries = [
    repair.repair_mutation_proposal?.evidence_status === 'current'
      ? {
          kind: 'repair',
          evidence: repair.repair_mutation_proposal.evidence,
          proposal_id: repair.repair_mutation_proposal.proposal_id,
          observation_count: repair.repair_mutation_proposal.observation_count,
          status: repair.repair_mutation_proposal.status,
          summary: whySuggested('repair', repair.repair_mutation_proposal),
          decision: repair.repair_mutation_proposal.decision ?? null,
          decision_note: repair.repair_mutation_proposal.decision_note ?? null,
          decision_ts: repair.repair_mutation_proposal.decision_ts ?? null,
          duplicates_suppressed: Boolean(repair.repair_mutation_proposal.duplicates_suppressed),
          top_signals: firstSignals(repair.repair_mutation_proposal),
        }
      : null,
    skill.skill_proposal?.evidence_status === 'current'
      ? {
          kind: 'skill',
          proposal_id: skill.skill_proposal.proposal_id,
          observation_count: skill.skill_proposal.observation_count,
          status: skill.skill_proposal.status,
          summary: whySuggested('skill', skill.skill_proposal),
          decision: skill.skill_proposal.decision ?? null,
          decision_note: skill.skill_proposal.decision_note ?? null,
          decision_ts: skill.skill_proposal.decision_ts ?? null,
          duplicates_suppressed: Boolean(skill.skill_proposal.duplicates_suppressed),
          reference_count: skill.skill_proposal.reference_count,
          pattern_kind: skill.skill_proposal.trigger && typeof skill.skill_proposal.trigger === 'object'
            ? (skill.skill_proposal.trigger as Record<string, unknown>).pattern_kind ?? null
            : null,
        }
      : null,
    optimize.optimize_mutation_proposal?.evidence_status === 'current'
      ? {
          kind: 'optimize',
          proposal_id: optimize.optimize_mutation_proposal.proposal_id,
          observation_count: optimize.optimize_mutation_proposal.observation_count,
          status: optimize.optimize_mutation_proposal.status,
          summary: whySuggested('optimize', optimize.optimize_mutation_proposal),
          decision: optimize.optimize_mutation_proposal.decision ?? null,
          decision_note: optimize.optimize_mutation_proposal.decision_note ?? null,
          decision_ts: optimize.optimize_mutation_proposal.decision_ts ?? null,
          duplicates_suppressed: Boolean(optimize.optimize_mutation_proposal.duplicates_suppressed),
          top_signals: firstSignals(optimize.optimize_mutation_proposal),
        }
      : null,
    innovate.innovate_mutation_proposal?.evidence_status === 'current'
      ? {
          kind: 'innovate',
          proposal_id: innovate.innovate_mutation_proposal.proposal_id,
          observation_count: innovate.innovate_mutation_proposal.observation_count,
          status: innovate.innovate_mutation_proposal.status,
          summary: whySuggested('innovate', innovate.innovate_mutation_proposal),
          decision: innovate.innovate_mutation_proposal.decision ?? null,
          decision_note: innovate.innovate_mutation_proposal.decision_note ?? null,
          decision_ts: innovate.innovate_mutation_proposal.decision_ts ?? null,
          duplicates_suppressed: Boolean(innovate.innovate_mutation_proposal.duplicates_suppressed),
          top_signals: firstSignals(innovate.innovate_mutation_proposal),
        }
      : null,
  ].filter(Boolean) as LearningSummaryEntry[];

  const errors = [
    repair.repair_mutation_proposal_error,
    skill.skill_proposal_error,
    optimize.optimize_mutation_proposal_error,
    innovate.innovate_mutation_proposal_error,
  ].filter((value): value is Record<string, unknown> => value !== null);

  let feedback = readIdeaEngineFeedbackView(projectRoot, state.run_id, state.artifacts?.native_execution_status);
  let history = null;
  if (state.workflow_id === 'computation' && state.run_id) {
    try {
      history = executionHistoryView(projectRoot, observations());
    } catch (error) {
      errors.push({ code: 'EXECUTION_HISTORY_UNAVAILABLE', message: String(error) });
    }
  }
  if (feedback?.status === 'queued_local' && !history?.included.some(row => row.run_id === state.run_id)) {
    feedback = { ...feedback, status: 'historical_read_only', reason: 'No current execution supports this pending event.' };
  }
  const decisions = loadProposalDecisionStore(projectRoot);
  const manual = decisions.store.decisions.filter(record => !record.proposal_sha256).map(record => record.proposal_id);
  if (decisions.error?.code === 'PROPOSAL_DECISION_STORE_INVALID' && !errors.some(row => row.code === decisions.error?.code)) {
    errors.push(decisions.error);
  }
  const empty = !history && !feedback && !manual.length && !entries.length && !errors.length;
  const learningSummary = {
    learning_summary: empty ? null : {
      current_run_id: state.run_id,
      unbound_decisions_for_manual_review: manual,
      suppressed_proposals: history && state.run_id ? suppressedProposals(observations(), state.run_id, decisions.store.decisions) : [],
      execution_history: history,
      idea_engine_feedback: feedback,
      proposal_count: entries.length,
      entries,
    },
    learning_summary_error: errors.length > 0
      ? {
          code: 'LEARNING_SUMMARY_PARTIAL',
          message: `Built learning summary with ${errors.length} proposal read error(s).`,
          proposal_errors: errors,
        }
      : null,
  };
  return { repairProposal: repair, optimizeProposal: optimize, innovateProposal: innovate, skillProposal: skill, learningSummary };
}

import type { ComputationResultV1 } from '@nullius/shared';
import { feedbackAuthorityError } from './feedback-authority.js';
import { createTeamExecutionState } from '../team-execution-state.js';
import type { TeamExecutionState } from '../team-execution-types.js';
import { TeamExecutionStateManager } from '../team-execution-storage.js';
import { defaultTeamPermissions } from '../team-execution-tool-bridge.js';
import {
  buildTeamConfigForDelegatedFollowupTask,
  primeDelegatedFollowupTeamState,
  type DelegatedFollowupTeamConfig,
} from './feedback-followups.js';
import {
  hasCompletedDelegatedFollowupAssignmentForTask,
  selectDelegatedComputationFollowupTask,
  type DelegatedComputationFollowupTask,
} from './delegated-followup-selection.js';
import { refreshReviewFollowupBridge } from './followup-bridges.js';
import { evaluateReviewFollowupGate } from './review-followup-gate.js';

export type DelegatedComputationFollowupLaunchStatus =
  | 'launched'
  | 'blocked_by_gate'
  | 'skipped_no_pending_task'
  | 'skipped_missing_task_scoped_output'
  | 'skipped_missing_host_context'
  | 'skipped_invalid_team_execution'
  | 'launch_failed';

export type DelegatedComputationFollowupLaunchResult = {
  status: DelegatedComputationFollowupLaunchStatus;
  task_id?: string;
  task_kind?: 'draft_update' | 'review';
  assignment_id?: string;
  team_state_path?: string;
  error?: string;
};

type DelegatedAssignmentState = Pick<TeamExecutionState, 'delegate_assignments'> | null;

export type DelegatedComputationFollowupLaunchOutcome = {
  launchResult: DelegatedComputationFollowupLaunchResult;
  teamState: DelegatedAssignmentState;
};

function sourceTaskIdFromMetadata(task: ComputationResultV1['workspace_feedback']['tasks'][number]): string | null {
  if (!task.metadata || typeof task.metadata !== 'object') return null;
  const teamExecution = (task.metadata as Record<string, unknown>).team_execution;
  if (!teamExecution || typeof teamExecution !== 'object') return null;
  const researchTaskRef = (teamExecution as Record<string, unknown>).research_task_ref;
  if (!researchTaskRef || typeof researchTaskRef !== 'object') return null;
  const sourceTaskId = (researchTaskRef as Record<string, unknown>).source_task_id;
  return typeof sourceTaskId === 'string' && sourceTaskId.length > 0 ? sourceTaskId : null;
}

function ensureDelegatedFollowupTeamState(params: {
  manager: TeamExecutionStateManager;
  runId: string;
  team: DelegatedFollowupTeamConfig;
}): void {
  if (params.manager.load(params.runId)) return;
  params.manager.save(createTeamExecutionState({
    workspace_id: params.team.workspace_id,
    coordination_policy: params.team.coordination_policy,
    permissions: defaultTeamPermissions(),
    assignment: {
      owner_role: params.team.owner_role,
      delegate_role: params.team.delegate_role,
      delegate_id: params.team.delegate_id,
      task_id: params.team.task_id,
      task_kind: params.team.task_kind,
      handoff_id: params.team.handoff_id,
      handoff_kind: params.team.handoff_kind,
      checkpoint_id: params.team.checkpoint_id,
    },
  }, params.runId));
}

async function launchDelegatedTask(params: {
  computationResult: ComputationResultV1;
  projectRoot: string;
  runId: string;
  runDir: string;
  task: DelegatedComputationFollowupTask;
  launchTask: (params: {
    computationResult: ComputationResultV1;
    projectRoot: string;
    runId: string;
    task: DelegatedComputationFollowupTask;
    team: DelegatedFollowupTeamConfig;
  }) => Promise<DelegatedComputationFollowupLaunchOutcome>;
}): Promise<DelegatedComputationFollowupLaunchOutcome> {
  const authorityError = feedbackAuthorityError(params.computationResult, params.runDir);
  if (authorityError) return { launchResult: { status: 'skipped_invalid_team_execution', task_id: params.task.task_id, task_kind: params.task.kind, error: authorityError }, teamState: null };
  // The same gate applies whether a review follows the draft immediately
  // or is the first task selected on a later call.
  if (params.task.kind === 'review') {
    const task = params.task;
    const upstreamDraftTaskId = sourceTaskIdFromMetadata(task)
      ?? new TeamExecutionStateManager(params.projectRoot).loadTaskRefRegistry(params.runId)?.refs_by_task_id[task.task_id]?.source_task_id;
    const bridge = upstreamDraftTaskId && refreshReviewFollowupBridge({
      runId: params.runId, runDir: params.runDir, computationResult: params.computationResult,
      reviewTaskId: task.task_id, upstreamDraftTaskId,
    });
    if (!bridge) return {
      launchResult: { status: 'skipped_missing_task_scoped_output', task_id: task.task_id, task_kind: task.kind,
        error: 'no task-scoped staged draft output found for the upstream draft_update task' },
      teamState: null,
    };
    const { computationResult, projectRoot, runDir } = params;
    const gate = evaluateReviewFollowupGate({ bridge, computationResult, projectRoot, runDir });
    if (gate.decision === 'block' || (gate.decision === 'unavailable' && (computationResult.verification_refs || bridge.verification_refs))) return {
      launchResult: { status: 'blocked_by_gate', task_id: task.task_id, task_kind: task.kind,
        error: gate.reason ?? 'review follow-up is blocked by verification or integrity truth' },
      teamState: null,
    };
    // refreshReviewFollowupBridge updated the result and its task reference.
    const refreshed = computationResult.workspace_feedback.tasks.find(item => item.task_id === task.task_id)!;
    task.metadata = refreshed.metadata;
  }
  let team: DelegatedFollowupTeamConfig;
  try {
    team = buildTeamConfigForDelegatedFollowupTask(params.task);
  } catch (error) {
    return {
      launchResult: {
        status: 'skipped_invalid_team_execution',
        task_id: params.task.task_id,
        task_kind: params.task.kind,
        error: error instanceof Error ? error.message : String(error),
      },
      teamState: null,
    };
  }

  primeDelegatedFollowupTeamState({
    projectRoot: params.projectRoot,
    runId: params.runId,
    team,
  });
  ensureDelegatedFollowupTeamState({
    manager: new TeamExecutionStateManager(params.projectRoot),
    runId: params.runId,
    team,
  });
  return params.launchTask({
    computationResult: params.computationResult,
    projectRoot: params.projectRoot,
    runId: params.runId,
    task: params.task,
    team,
  });
}

export async function progressDelegatedComputationFollowups(params: {
  computationResult: ComputationResultV1;
  projectRoot: string;
  runId: string;
  runDir: string;
  allowImmediateReviewReselection?: boolean;
  launchTask: (params: {
    computationResult: ComputationResultV1;
    projectRoot: string;
    runId: string;
    task: DelegatedComputationFollowupTask;
    team: DelegatedFollowupTeamConfig;
  }) => Promise<DelegatedComputationFollowupLaunchOutcome>;
}): Promise<DelegatedComputationFollowupLaunchResult> {
  const teamStateManager = new TeamExecutionStateManager(params.projectRoot);
  const initialTask = selectDelegatedComputationFollowupTask({
    computationResult: params.computationResult,
    teamState: teamStateManager.load(params.runId),
    taskRefRegistry: teamStateManager.loadTaskRefRegistry(params.runId),
  });
  if (!initialTask) {
    return { status: 'skipped_no_pending_task' };
  }

  const firstLaunch = await launchDelegatedTask({
    computationResult: params.computationResult,
    projectRoot: params.projectRoot,
    runId: params.runId,
    runDir: params.runDir,
    task: initialTask,
    launchTask: params.launchTask,
  });
  if (firstLaunch.launchResult.status !== 'launched' || initialTask.kind !== 'draft_update') {
    return firstLaunch.launchResult;
  }
  if (params.allowImmediateReviewReselection === false) {
    return firstLaunch.launchResult;
  }

  const persistedPostLaunchTeamState = teamStateManager.load(params.runId);
  const postLaunchTeamState = persistedPostLaunchTeamState && hasCompletedDelegatedFollowupAssignmentForTask(
    persistedPostLaunchTeamState,
    initialTask.task_id,
  )
    ? persistedPostLaunchTeamState
    : (firstLaunch.teamState ?? persistedPostLaunchTeamState);
  if (!hasCompletedDelegatedFollowupAssignmentForTask(postLaunchTeamState, initialTask.task_id)) {
    return firstLaunch.launchResult;
  }

  const nextTask = selectDelegatedComputationFollowupTask({
    computationResult: params.computationResult,
    teamState: postLaunchTeamState,
    taskRefRegistry: teamStateManager.loadTaskRefRegistry(params.runId),
  });
  if (!nextTask || nextTask.kind !== 'review') {
    return firstLaunch.launchResult;
  }

  const secondLaunch = await launchDelegatedTask({
    computationResult: params.computationResult,
    projectRoot: params.projectRoot,
    runId: params.runId,
    runDir: params.runDir,
    task: nextTask,
    launchTask: params.launchTask,
  });
  return secondLaunch.launchResult;
}

import { executionHistoryReader } from '../computation/execution-history.js';
import { readRunDirectoryInventory } from '../run-directories.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  APPROVAL_GATE_TO_POLICY_KEY,
  APPROVAL_REQUIRED_DEFAULTS,
  getApprovalPolicyKey,
} from '@nullius/shared';
import { z } from 'zod';
import {
  createStateManager,
  requireState,
} from './common.js';
import { buildRunStatusView, readProjectRecentDigestView, readProjectSurfaceDriftView, workflowOutputInventory } from './run-read-model.js';
import {
  OrchPolicyQuerySchema,
  OrchRunExportSchema,
  OrchRunPauseSchema,
  OrchRunResumeSchema,
} from './schemas.js';

function hasSubstantiveProjectRecentDigest(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const digest = value as Record<string, unknown>;
  return Boolean(
    (Array.isArray(digest.recent_runs) && digest.recent_runs.length > 0)
    || digest.latest_final_conclusions !== null
    || (digest.latest_proposals && typeof digest.latest_proposals === 'object'
      && Object.values(digest.latest_proposals as Record<string, unknown>).some(entry => entry !== null))
    || digest.active_team_run !== null
  );
}

function hasSubstantiveExportPayload(result: Record<string, unknown>): boolean {
  if (Array.isArray(result.artifact_runs)) {
    const hasFiles = result.artifact_runs.some((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const files = (entry as Record<string, unknown>).files;
      return Array.isArray(files) && files.length > 0;
    });
    if (hasFiles) return true;
  }
  if (result.current_run_workflow_outputs && typeof result.current_run_workflow_outputs === 'object') return true;
  if (result.historical_workflow_outputs && typeof result.historical_workflow_outputs === 'object'
    && Object.keys(result.historical_workflow_outputs).length > 0) return true;
  for (const key of [
    'current_run_final_conclusions',
    'current_run_research_outcome_projection',
    'current_run_repair_mutation_proposal',
    'current_run_optimize_mutation_proposal',
    'current_run_innovate_mutation_proposal',
    'current_run_skill_proposal',
    'current_run_learning_summary',
    'current_run_team_summary',
  ] as const) {
    if (result[key] && typeof result[key] === 'object') return true;
  }
  return hasSubstantiveProjectRecentDigest(result.project_recent_digest);
}

export async function handleOrchRunExport(
  params: z.output<typeof OrchRunExportSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const result: Record<string, unknown> = { project_root: projectRoot };
  const state = fs.existsSync(manager.statePath) ? manager.readState() : null;
  const projectSurfaceDrift = readProjectSurfaceDriftView(projectRoot, state);
  result.project_surface_drift = projectSurfaceDrift.project_surface_drift;
  result.project_surface_drift_error = projectSurfaceDrift.project_surface_drift_error;
  if (params.include_state) {
    if (state) {
      const { historical_workflow_outputs, ...current } = workflowOutputInventory(state);
      result.state = { ...state, ...current };
      result.historical_workflow_outputs = historical_workflow_outputs;
    } else {
      result.state = null;
      result.state_missing = true;
    }
  }
  if (params.include_artifacts) {
    const observations = executionHistoryReader(projectRoot);
    const statusView = state?.run_id ? buildRunStatusView(projectRoot, state, {}, observations) : null;
    const projectRecentDigest = statusView ?? readProjectRecentDigestView(projectRoot, undefined, observations);
    const inventory = readRunDirectoryInventory(projectRoot);
    result.artifact_runs = inventory.runs.map(run => {
      const entries = fs.readdirSync(path.join(projectRoot, run.relative_path)).sort();
      return {
        run_id: run.run_id,
        relative_path: run.relative_path,
        historical_read_only: run.historical,
        ambiguous: run.ambiguous,
        files: entries.slice(0, 50).map(file => path.join(run.relative_path, file)),
        top_level_count: entries.length,
        truncated: entries.length > 50,
        recursive: false,
        uri: `orch://runs/${run.run_id}`,
      };
    });
    result.artifact_run_errors = inventory.issues;
    result.project_recent_digest = projectRecentDigest.project_recent_digest;
    result.project_recent_digest_error = projectRecentDigest.project_recent_digest_error;
    if (statusView) {
      result.current_run_final_conclusions = statusView.final_conclusions;
      result.current_run_final_conclusions_error = statusView.final_conclusions_error;
      result.current_run_research_outcome_projection = statusView.research_outcome_projection;
      result.current_run_research_outcome_projection_error = statusView.research_outcome_projection_error;
      result.current_run_repair_mutation_proposal = statusView.repair_mutation_proposal;
      result.current_run_repair_mutation_proposal_error = statusView.repair_mutation_proposal_error;
      result.current_run_optimize_mutation_proposal = statusView.optimize_mutation_proposal;
      result.current_run_optimize_mutation_proposal_error = statusView.optimize_mutation_proposal_error;
      result.current_run_innovate_mutation_proposal = statusView.innovate_mutation_proposal;
      result.current_run_innovate_mutation_proposal_error = statusView.innovate_mutation_proposal_error;
      result.current_run_skill_proposal = statusView.skill_proposal;
      result.current_run_skill_proposal_error = statusView.skill_proposal_error;
      result.current_run_learning_summary = statusView.learning_summary;
      result.current_run_learning_summary_error = statusView.learning_summary_error;
      result.current_run_team_summary = statusView.team_summary;
      result.current_run_team_summary_error = statusView.team_summary_error;
      result.current_run_plan_view = statusView.plan_view ?? null;
      result.current_run_plan_view_warning = statusView.plan_view_warning ?? null;
      result.historical_workflow_outputs = statusView.historical_workflow_outputs;
      result.current_run_workflow_outputs = statusView.current_run_workflow_outputs ?? null;
      result.current_run_workflow_outputs_error = statusView.current_run_workflow_outputs_error ?? null;
      result.current_run_workflow_outputs_source = statusView.current_run_workflow_outputs_source ?? null;
      result.legacy_workflow_projection = statusView.legacy_workflow_projection ?? null;
      result.current_run_resume_context = statusView.resume_context ?? null;
      result.current_run_recovery_context = statusView.recovery_context ?? null;
    }
  }
  if (!hasSubstantiveExportPayload(result)) {
    return {
      exported: false,
      ...result,
      uri: 'orch://runs/export',
      error: {
        code: 'EXPORT_PAYLOAD_UNAVAILABLE',
        message: 'No substantive export payload is available for this project root.',
      },
    };
  }
  return {
    exported: true,
    ...result,
    uri: 'orch://runs/export',
    message: 'Export summary generated (no files copied). At most 50 top-level entries per run. Use nullius export to write an archive.',
  };
}

export async function handleOrchRunPause(
  params: z.output<typeof OrchRunPauseSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  manager.pauseRun(state, params.note);
  const updated = manager.readState();
  return {
    paused: true,
    run_id: updated.run_id,
    run_status: updated.run_status,
    uri: `orch://runs/${updated.run_id}`,
  };
}

export async function handleOrchRunResume(
  params: z.output<typeof OrchRunResumeSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  manager.resumeRun(state, { note: params.note, force: params.force });
  return {
    resumed: true,
    run_id: state.run_id,
    run_status: state.run_status,
    ...(state.pending_approval ? { pending_approval: state.pending_approval } : {}),
    uri: `orch://runs/${state.run_id}`,
  };
}

export async function handleOrchPolicyQuery(
  params: z.output<typeof OrchPolicyQuerySchema>,
): Promise<unknown> {
  const { manager } = createStateManager(params.project_root);
  const policy = manager.readPolicy();
  const effectivePolicy = Object.keys(policy).length > 0
    ? policy
    : { require_approval_for: APPROVAL_REQUIRED_DEFAULTS };
  const result: Record<string, unknown> = {
    policy: effectivePolicy,
    gate_to_policy_key: APPROVAL_GATE_TO_POLICY_KEY,
    policy_path: fs.existsSync(manager.policyPath) ? manager.policyPath : null,
    policy_exists: fs.existsSync(manager.policyPath),
  };

  if (!params.operation) {
    return result;
  }
  result.operation = params.operation;
  const approvalRequired = (
    effectivePolicy as {
      require_approval_for?: Record<string, boolean>;
    }
  ).require_approval_for;
  // Undefined key falls back to the per-gate default (APPROVAL_REQUIRED_DEFAULTS),
  // not a blanket true — so the advisory matches enforcement (e.g. compute_runs/A3
  // defaults off). Only a genuinely unknown operation falls through to true.
  const operationDefaults = APPROVAL_REQUIRED_DEFAULTS as Record<string, boolean>;
  result.requires_approval = approvalRequired?.[params.operation] ?? operationDefaults[params.operation] ?? true;
  if (params.include_history && fs.existsSync(manager.statePath)) {
    const state = manager.readState();
    result.precedents = state.approval_history
      .filter(entry => entry.category !== null && getApprovalPolicyKey(entry.category) === params.operation)
      .slice(-5);
  }
  return result;
}

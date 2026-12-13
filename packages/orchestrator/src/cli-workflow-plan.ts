import * as fs from 'node:fs';
import {
  resolveWorkflowRecipe,
  type ResolveWorkflowRequest,
  type ResolvedWorkflowPlan,
  type ResolvedWorkflowStep,
} from '@nullius/literature-workflows';
import {
  buildWorkflowStepTaskProjection,
  type WorkflowTaskPrecondition,
} from '@nullius/shared';
import type { CliIo } from './cli-lifecycle.js';
import { resolveLifecycleProjectRoot } from './cli-project-root.js';
import { assertRunSelectionAllowed, prepareFreshRun } from './run-admission.js';
import { writableRunName } from './run-paths.js';
import { StateManager } from './state-manager.js';
import { utcNowIso } from './util.js';
import { digestJson, semanticPlan } from './workflow-acceptance-bindings.js';

export type WorkflowPlanCommandInput = {
  projectRoot: string | null;
  recipeId: string;
  phase: string | null;
  inputs: Record<string, unknown>;
  preferredProviders: string[];
  allowedProviders: string[];
  availableTools: string[];
};

function derivedRunId(input: WorkflowPlanCommandInput): string {
  const explicit = typeof input.inputs.run_id === 'string' ? input.inputs.run_id.trim() : '';
  const runId = explicit || [input.recipeId, input.phase ?? 'plan'].join('-');
  if (!writableRunName(runId)) {
    throw new Error(`workflow-plan run_id must be a simple identifier, got: ${runId}`);
  }
  return runId;
}

function buildWorkflowExecution(step: ResolvedWorkflowStep): Record<string, unknown> {
  return {
    action: step.action ?? null,
    tool: step.tool,
    provider: step.provider ?? null,
    depends_on: [...step.depends_on],
    params: step.params,
    required_capabilities: [...step.required_capabilities],
    degrade_mode: step.degrade_mode ?? null,
    consumer_hints: step.consumer_hints ?? null,
  };
}

function collectWorkflowTaskPreconditions(step: ResolvedWorkflowStep): WorkflowTaskPrecondition[] {
  const preconditions: WorkflowTaskPrecondition[] = [];
  if (step.consumer_hints?.project_required) preconditions.push('project_required');
  if (step.consumer_hints?.run_required) preconditions.push('run_required');
  return preconditions;
}

function buildWorkflowTaskProjection(step: ResolvedWorkflowStep): Record<string, unknown> {
  return buildWorkflowStepTaskProjection({
    task_id: step.id,
    task_kind: step.task_kind,
    action: step.action,
    description: step.purpose,
    depends_on_task_ids: [...step.depends_on],
    required_capabilities: [...step.required_capabilities],
    expected_artifacts: step.consumer_hints?.artifact ? [step.consumer_hints.artifact] : [],
    preconditions: collectWorkflowTaskPreconditions(step),
  });
}

function buildPersistedPlan(input: WorkflowPlanCommandInput, resolvedPlan: ResolvedWorkflowPlan, runId: string): Record<string, unknown> {
  const now = utcNowIso();
  const steps = resolvedPlan.resolved_steps.map((step: ResolvedWorkflowStep) => {
    return {
      step_id: step.id,
      description: step.purpose,
      status: 'pending',
      expected_approvals: [],
      expected_outputs: step.consumer_hints?.artifact ? [step.consumer_hints.artifact] : [],
      recovery_notes: '',
      task: buildWorkflowTaskProjection(step),
      execution: buildWorkflowExecution(step),
    };
  });
  return {
    schema_version: 1,
    created_at: now,
    updated_at: now,
    plan_id: `${runId}:${resolvedPlan.recipe_id}`,
    run_id: runId,
    workflow_id: resolvedPlan.recipe_id,
    ...(steps[0]?.step_id ? { current_step_id: steps[0].step_id } : {}),
    steps,
    notes: `Resolved from checked-in workflow recipe ${resolvedPlan.recipe_id}${input.phase ? ` (phase=${input.phase})` : ''}.`,
  };
}

export async function runWorkflowPlanCommand(input: WorkflowPlanCommandInput, io: CliIo): Promise<void> {
  const request = {
    recipe_id: input.recipeId,
    ...(input.phase ? { phase: input.phase } : {}),
    inputs: input.inputs,
    ...(input.preferredProviders.length > 0 ? { preferred_providers: input.preferredProviders } : {}),
    ...(input.allowedProviders.length > 0 ? { allowed_providers: input.allowedProviders } : {}),
    ...(input.availableTools.length > 0 ? { available_tools: input.availableTools } : {}),
  } as ResolveWorkflowRequest;
  const projectRoot = resolveLifecycleProjectRoot(input.projectRoot, io.cwd);
  const manager = new StateManager(projectRoot);
  if (!fs.existsSync(manager.statePath)) {
    throw new Error(`project root is not initialized: ${projectRoot}; run nullius init first`);
  }

  const runId = derivedRunId(input);
  const state = manager.readState();
  assertRunSelectionAllowed(manager, runId, input.recipeId);
  const existing = state.run_id === runId && manager.isTerminal(state);
  if (!existing) prepareFreshRun(state, runId, input.recipeId, 'workflow plan');
  const plan = resolveWorkflowRecipe(request);
  const candidate = buildPersistedPlan(input, plan, runId);
  if (existing) {
    // Reuse acceptance's definition of plan identity. A repeated request
    // can display this plan, but must not reset the execution or its receipts.
    if (!state.plan || state.workflow_id !== plan.recipe_id
      || digestJson(semanticPlan(state.plan)) !== digestJson(semanticPlan(candidate))) {
      throw new Error(`run ${runId} already finished with a different plan; use a distinct run_id`);
    }
    io.stdout(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  state.plan = candidate;
  state.notes = `workflow plan loaded from ${plan.recipe_id}${input.phase ? ` (${input.phase})` : ''}`;
  state.checkpoints.last_checkpoint_at = utcNowIso();
  manager.saveStateWithLedger(state, 'workflow_plan_resolved', {
    before_commit: () => assertRunSelectionAllowed(manager, runId, plan.recipe_id),
    details: {
      recipe_id: plan.recipe_id,
      phase: input.phase,
      run_id: runId,
      resolved_step_count: plan.resolved_steps.length,
    },
  });

  io.stdout(`${JSON.stringify(plan, null, 2)}\n`);
}

import { z } from 'zod';
import {
  ORCH_RUN_EXECUTE_AGENT,
  ORCH_RUN_EXECUTE_MANIFEST,
  ORCH_RUN_PLAN_COMPUTATION,
  ORCH_RUN_PROGRESS_FOLLOWUPS,
  ORCH_RUN_RECORD_PROPOSAL_DECISION,
  ORCH_RUN_RECORD_VERIFICATION,
  ORCH_RUN_REQUEST_FINAL_CONCLUSIONS,
  ORCH_POLICY_QUERY,
  ORCH_RUN_APPROVE,
  ORCH_RUN_APPROVALS_LIST,
  ORCH_RUN_CREATE,
  ORCH_RUN_EXPORT,
  ORCH_RUN_LIST,
  ORCH_RUN_PAUSE,
  ORCH_RUN_REJECT,
  ORCH_RUN_RESUME,
  ORCH_RUN_STAGE_CONTENT,
  ORCH_RUN_STAGE_IDEA,
  ORCH_RUN_STATUS,
} from '@nullius/shared';
import {
  handleOrchRunApprove,
  handleOrchRunApprovalsList,
  handleOrchRunReject,
} from './approval.js';
import { handleOrchRunRequestFinalConclusions } from './final-conclusions.js';
import { handleOrchRunRecordProposalDecision } from './proposal-decision.js';
import { handleOrchRunRecordVerification } from './verification.js';
import { handleOrchRunExecuteAgent, type AgentToolHandlerContext } from './agent-runtime.js';
import {
  handleOrchPolicyQuery,
  handleOrchRunExport,
  handleOrchRunPause,
  handleOrchRunResume,
} from './control.js';
import {
  handleOrchRunCreate,
  handleOrchRunList,
  handleOrchRunStatus,
} from './create-status-list.js';
import {
  handleOrchRunExecuteManifest,
  handleOrchRunPlanComputation,
  handleOrchRunProgressFollowups,
  handleOrchRunStageContent,
  handleOrchRunStageIdea,
} from './bridge-tools.js';
import { FLEET_TOOL_SPECS } from './fleet-tool-specs.js';
import {
  OrchRunExecuteAgentSchema,
  OrchPolicyQuerySchema,
  OrchRunApproveSchema,
  OrchRunApprovalsListSchema,
  OrchRunCreateSchema,
  OrchRunExecuteManifestSchema,
  OrchRunProgressFollowupsSchema,
  OrchRunRecordProposalDecisionSchema,
  OrchRunRecordVerificationSchema,
  OrchRunRequestFinalConclusionsSchema,
  OrchRunExportSchema,
  OrchRunListSchema,
  OrchRunPlanComputationSchema,
  OrchRunPauseSchema,
  OrchRunRejectSchema,
  OrchRunResumeSchema,
  OrchRunStageContentSchema,
  OrchRunStageIdeaSchema,
  OrchRunStatusSchema,
} from './schemas.js';
import {
  resolveToolExecutionPolicy,
  type ToolExecutionPolicy,
} from '../tool-execution-policy.js';

type OrchestratorToolSpec<TSchema extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  description: string;
  tier: 'core' | 'consolidated' | 'advanced' | 'writing';
  exposure: 'standard' | 'full';
  zodSchema: TSchema;
  handler: (params: unknown, ctx?: AgentToolHandlerContext) => Promise<unknown>;
  execution_policy: ToolExecutionPolicy;
};

type OrchestratorToolSpecDefinition = Omit<OrchestratorToolSpec, 'execution_policy'>;

const ORCH_TOOL_SPEC_DEFINITIONS: OrchestratorToolSpecDefinition[] = [
  ...FLEET_TOOL_SPECS,
  {
    name: ORCH_RUN_EXECUTE_AGENT,
    tier: 'advanced',
    exposure: 'full',
    description: 'Execute an orchestrator agent runtime with run-scoped manifest checkpoints and crash/re-entry resume semantics (destructive: persists run-scoped checkpoints/state). Requires _confirm: true.',
    zodSchema: OrchRunExecuteAgentSchema,
    handler: async (params, ctx) => handleOrchRunExecuteAgent(params as z.output<typeof OrchRunExecuteAgentSchema>, ctx),
  },
  {
    name: ORCH_RUN_STAGE_IDEA,
    tier: 'advanced',
    exposure: 'full',
    description: 'Stage an IdeaHandoffC2 artifact into the run\'s own directory (<project_root>/artifacts/runs/<run_id>) by writing outline_seed_v1.json and idea_handoff_hints_v1.json (local-only).',
    zodSchema: OrchRunStageIdeaSchema,
    handler: async params => handleOrchRunStageIdea(params as z.output<typeof OrchRunStageIdeaSchema>),
  },
  {
    name: ORCH_RUN_STAGE_CONTENT,
    tier: 'advanced',
    exposure: 'full',
    description: 'Stage generic writing/review content into the run\'s own directory (<project_root>/artifacts/runs/<run_id>) by writing a staged_<content_type>_<suffix>.json artifact and returning a rep://runs/... staging URI (local-only).',
    zodSchema: OrchRunStageContentSchema,
    handler: async params => handleOrchRunStageContent(params as z.output<typeof OrchRunStageContentSchema>),
  },
  {
    name: ORCH_RUN_PLAN_COMPUTATION,
    tier: 'advanced',
    exposure: 'full',
    description: 'Compile staged idea artifacts from an existing run directory into execution_plan_v1.json and a run-local computation/manifest.json, requiring method_path and method_sha256 for a reviewed JSON with handoff_sha256, files and run_card; missing methods are refused before executable artifacts are written. Planning-only: returns dry_run validation (dry_run), an A3 approval request when compute_runs approval is enabled (requires_approval), or a staged ready-to-execute plan when A3 is opt-out (planned). Never executes — run the manifest via orch_run_execute_manifest.',
    zodSchema: OrchRunPlanComputationSchema,
    handler: async params => handleOrchRunPlanComputation(params as z.output<typeof OrchRunPlanComputationSchema>),
  },
  {
    name: ORCH_RUN_EXECUTE_MANIFEST,
    tier: 'advanced',
    exposure: 'full',
    description: 'Execute a run-local computation_manifest_v1 plan from an existing run directory. dry_run validates only; real execution requires _confirm: true and returns an approval packet when A3 is pending.',
    zodSchema: OrchRunExecuteManifestSchema,
    handler: async params => handleOrchRunExecuteManifest(params as z.output<typeof OrchRunExecuteManifestSchema>),
  },
  {
    name: ORCH_RUN_PROGRESS_FOLLOWUPS,
    tier: 'advanced',
    exposure: 'full',
    description: 'Progress exactly one computation-generated follow-up task from an existing run directory through the generic delegated runtime surface. Requires _confirm: true and host sampling/tool loopback support.',
    zodSchema: OrchRunProgressFollowupsSchema,
    handler: async (params, ctx) => handleOrchRunProgressFollowups(
      params as z.output<typeof OrchRunProgressFollowupsSchema>,
      ctx,
    ),
  },
  {
    name: ORCH_RUN_REQUEST_FINAL_CONCLUSIONS,
    tier: 'core',
    exposure: 'full',
    description: 'Evaluate exactly one canonical verification subject for a completed run. Submit a supported claim with declared limitations for local A5 review. This tool cannot grant approval.',
    zodSchema: OrchRunRequestFinalConclusionsSchema,
    handler: async params => handleOrchRunRequestFinalConclusions(params as z.output<typeof OrchRunRequestFinalConclusionsSchema>),
  },
  {
    name: ORCH_RUN_RECORD_PROPOSAL_DECISION,
    tier: 'core',
    exposure: 'full',
    description: "Record one local operator decision for the current run's current repair/skill/optimize/innovate proposal and write proposal decision memory into .nullius/proposal_decisions_v1.json (local-only).",
    zodSchema: OrchRunRecordProposalDecisionSchema,
    handler: async params => handleOrchRunRecordProposalDecision(params as z.output<typeof OrchRunRecordProposalDecisionSchema>),
  },
  {
    name: ORCH_RUN_RECORD_VERIFICATION,
    tier: 'core',
    exposure: 'full',
    description: 'Execute one checker and record adjacent production snapshots plus its request-bound self-reported matching observations. A recorded pass does not prove actual reads, negative-control execution, or complete dependencies (local-only).',
    zodSchema: OrchRunRecordVerificationSchema,
    handler: async params => handleOrchRunRecordVerification(params as z.output<typeof OrchRunRecordVerificationSchema>),
  },
  {
    name: ORCH_RUN_CREATE,
    tier: 'core',
    exposure: 'full',
    description: 'Create (or idempotently replay) an nullius orchestrator run in a local project root. Initializes .nullius/ state (local-only).',
    zodSchema: OrchRunCreateSchema,
    handler: async params => handleOrchRunCreate(params as z.output<typeof OrchRunCreateSchema>),
  },
  {
    name: ORCH_RUN_STATUS,
    tier: 'core',
    exposure: 'full',
    description: 'Return the current orchestrator run status (run_id, run_status, pending_approval, gate_satisfied) from state.json (read-only, local-only).',
    zodSchema: OrchRunStatusSchema,
    handler: async params => handleOrchRunStatus(params as z.output<typeof OrchRunStatusSchema>),
  },
  {
    name: ORCH_RUN_LIST,
    tier: 'core',
    exposure: 'full',
    description: 'List runs recorded in ledger.jsonl with optional status filter and pagination (read-only, local-only).',
    zodSchema: OrchRunListSchema,
    handler: async params => handleOrchRunList(params as z.output<typeof OrchRunListSchema>),
  },
  {
    name: ORCH_RUN_APPROVE,
    tier: 'core',
    exposure: 'full',
    description: 'Approve a pending orchestrator gate (destructive: irreversible). Requires _confirm: true, approval_id, AND approval_packet_sha256 verification against the on-disk packet (local-only).',
    zodSchema: OrchRunApproveSchema,
    handler: async params => handleOrchRunApprove(params as z.output<typeof OrchRunApproveSchema>),
  },
  {
    name: ORCH_RUN_REJECT,
    tier: 'core',
    exposure: 'full',
    description: 'Reject a pending gate. A5 returns to completed. Native retries end on rejection. Other requests pause. Requires _confirm: true (local-only).',
    zodSchema: OrchRunRejectSchema,
    handler: async params => handleOrchRunReject(params as z.output<typeof OrchRunRejectSchema>),
  },
  {
    name: ORCH_RUN_EXPORT,
    tier: 'core',
    exposure: 'full',
    description: 'Export run summary (state + artifact listing). Requires _confirm: true. Does not copy files — returns a manifest of available outputs (local-only).',
    zodSchema: OrchRunExportSchema,
    handler: async params => handleOrchRunExport(params as z.output<typeof OrchRunExportSchema>),
  },
  {
    name: ORCH_RUN_PAUSE,
    tier: 'core',
    exposure: 'full',
    description: 'Pause the current orchestrator run by writing .pause sentinel and updating state (local-only).',
    zodSchema: OrchRunPauseSchema,
    handler: async params => handleOrchRunPause(params as z.output<typeof OrchRunPauseSchema>),
  },
  {
    name: ORCH_RUN_RESUME,
    tier: 'core',
    exposure: 'full',
    description: 'Resume a paused orchestrator run by removing .pause sentinel and updating state (local-only).',
    zodSchema: OrchRunResumeSchema,
    handler: async params => handleOrchRunResume(params as z.output<typeof OrchRunResumeSchema>),
  },
  {
    name: ORCH_RUN_APPROVALS_LIST,
    tier: 'core',
    exposure: 'full',
    description: 'List approval packets for a run (pending + optionally historical). Returns approval_id, gate_id, SHA-256, and orch:// URI (read-only, local-only).',
    zodSchema: OrchRunApprovalsListSchema,
    handler: async params => handleOrchRunApprovalsList(params as z.output<typeof OrchRunApprovalsListSchema>),
  },
  {
    name: ORCH_POLICY_QUERY,
    tier: 'core',
    exposure: 'full',
    description: 'Query the orchestrator approval policy: "does operation X require approval?" Returns policy rules and optionally historical precedents (read-only, local-only).',
    zodSchema: OrchPolicyQuerySchema,
    handler: async params => handleOrchPolicyQuery(params as z.output<typeof OrchPolicyQuerySchema>),
  },
];

export const ORCH_TOOL_SPECS: OrchestratorToolSpec[] = ORCH_TOOL_SPEC_DEFINITIONS.map(spec => {
  const executionPolicy = resolveToolExecutionPolicy(spec.name);
  if (executionPolicy.metadata_source !== 'registry') {
    throw new Error(`Missing orchestrator tool execution policy for ${spec.name}`);
  }
  return {
    ...spec,
    execution_policy: Object.freeze(executionPolicy),
  };
});

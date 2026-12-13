import type {
  ArtifactRefV1,
  ComputationManifestV1,
  ComputationResultV1,
  ExternalDependencySnapshotEntryV1,
  ProductionEnvironment,
  WorkspaceFileSnapshotEntry as GeneratedWorkspaceFileSnapshotEntry,
} from '@nullius/shared';
import type { NativeRuntimeIdentity } from './runtime-identity.js';

export type { StepExecutionSnapshotV1 } from '@nullius/shared';

export type ManifestTool = 'mathematica' | 'julia' | 'python' | 'bash';
export type ExecutionStatus = 'dry_run' | 'planned' | 'requires_approval' | 'paused' | 'completed' | 'failed';
export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface ExecuteComputationManifestInput {
  runId: string;
  runDir: string;
  projectRoot: string;
  manifestPath: string;
  dryRun?: boolean;
}

export interface StepCommandPlan {
  id: string;
  tool: ManifestTool;
  argv: string[];
  runtimeIdentity: NativeRuntimeIdentity;
  executionEnvironment: ProcessEnvironmentV1;
  scriptPath: string;
  scriptRelativePath: string;
  expectedOutputs: string[];
  expectedOutputPaths: string[];
  timeoutMinutes: number | null;
  gates: string[];
}

export type ProcessEnvironmentV1 = ProductionEnvironment;
export type WorkspaceFileSnapshotEntry = GeneratedWorkspaceFileSnapshotEntry;
export type ExternalDependencySnapshotEntry = ExternalDependencySnapshotEntryV1;

export interface PreparedManifest {
  manifest: ComputationManifestV1;
  manifestPath: string;
  manifestRelativePath: string;
  manifestSha256: string;
  entryPointScriptPath: string;
  entryPointScriptRelativePath: string;
  runId: string;
  runDir: string;
  workspaceDir: string;
  stepOrder: string[];
  steps: StepCommandPlan[];
  topLevelOutputs: string[];
  onFailure: 'fail-fast' | 'continue';
}

export interface ExecutionArtifactPaths {
  execution_status: string;
  logs_dir: string;
  computation_result: string;
}

export interface DryRunExecutionResult {
  status: 'dry_run';
  validated: true;
  dry_run: true;
  manifest_path: string;
  manifest_sha256: string;
  workspace_dir: string;
  step_order: string[];
  steps: Array<{
    id: string;
    tool: ManifestTool;
    script: string;
    command: string[];
    expected_outputs: string[];
  }>;
}

/** Planning-only outcome from the bridge when no A3 pause applies (compute_runs
 *  opt-out — the default — or A3 already satisfied). The manifest is compiled and
 *  staged; the caller proceeds to orch_run_execute_manifest. The bridge never executes. */
export interface PlannedExecutionResult {
  status: 'planned';
  dry_run: false;
  requires_approval: false;
  manifest_path: string;
  manifest_sha256: string;
  workspace_dir: string;
  step_order: string[];
  steps: Array<{
    id: string;
    tool: ManifestTool;
    script: string;
    command: string[];
    expected_outputs: string[];
  }>;
  message: string;
}

export interface ApprovalRequiredExecutionResult {
  origin_stamp?: ExecutionOriginStampOutcome;
  status: 'requires_approval';
  requires_approval: true;
  gate_id: 'A3';
  run_id: string;
  approval_id: string;
  approval_packet_sha256: string;
  packet_path: string;
  packet_json_path: string;
  message: string;
}

/** Outcome of the automatic launch-time origin stamp on the execution
 *  front door. Semantics documented at the producer (launch-stamp.ts). */
export type ExecutionOriginStampOutcome =
  | { status: 'stamped'; event_id: string; binding_quality: string; baseline_commit: string | null }
  | { status: 'already_stamped'; event_id?: string; binding_quality: string; detail: string }
  | { status: 'stale_stamp'; detail: string }
  /** A retriable crashed run relaunched: the retry
   *  entrance closed the failed attempt and opened the next one with a
   *  fresh capture — zero operator commands, results bind to the new
   *  ordinal's exact tree. */
  | {
    status: 'retried';
    event_id: string;
    closed_ordinal: number;
    opened_ordinal: number;
    previous_outcome: string;
    binding_quality: string;
  }
  /** A COMPLETED run relaunched under any tree: refused BEFORE
   *  execution (the one deliberate exception to never-blocks — running
   *  would overwrite a completed result's provenance; "completed but
   *  wrong" is content territory: supersede/void + fresh id). */
  | { status: 'refused_relaunch'; detail: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

export interface DerivationWarning {
  stage: 'feedback' | 'memory_graph' | 'skill' | 'opportunities';
  reason: string;
  result_committed: true;
  ledger_error?: string;
}

export interface CompletedExecutionResult {
  derivation_warnings?: DerivationWarning[];
  status: 'completed';
  ok: true;
  run_id: string;
  manifest_path: string;
  manifest_sha256: string;
  artifact_paths: ExecutionArtifactPaths;
  outcome_ref: ArtifactRefV1;
  next_actions: ComputationResultV1['next_actions'];
  followup_bridge_refs: ComputationResultV1['followup_bridge_refs'];
  summary: string;
  produced_outputs: string[];
  /** Outcome of the automatic launch-time origin stamp (absent only on
   *  results produced before the stamp wiring existed). */
  origin_stamp?: ExecutionOriginStampOutcome;
}

export interface FailedExecutionResult {
  derivation_warnings?: DerivationWarning[];
  status: 'failed';
  ok: false;
  run_id: string;
  manifest_path: string;
  manifest_sha256: string;
  artifact_paths: ExecutionArtifactPaths;
  outcome_ref: ArtifactRefV1;
  next_actions: ComputationResultV1['next_actions'];
  followup_bridge_refs: ComputationResultV1['followup_bridge_refs'];
  summary: string;
  errors: string[];
  /** Outcome of the automatic launch-time origin stamp (absent only on
   *  results produced before the stamp wiring existed). */
  origin_stamp?: ExecutionOriginStampOutcome;
}

/** No production outcome or result artifact exists when preflight stops. */
export interface PreflightFailureResult {
  status: 'failed';
  phase: 'preflight';
  ok: false;
  run_id: string;
  manifest_path: string;
  manifest_sha256: string;
  artifact_paths: Pick<ExecutionArtifactPaths, 'execution_status' | 'logs_dir'>;
  errors: string[];
}

export interface PausedExecutionResult {
  status: 'paused';
  run_id: string;
  continuation_supported: false;
  message: string;
  artifact_paths: { execution_status: string; logs_dir: string };
  produced_outputs: string[];
  origin_stamp?: ExecutionOriginStampOutcome;
}

export type ExecuteComputationManifestResult =
  | DryRunExecutionResult
  | ApprovalRequiredExecutionResult
  | PausedExecutionResult
  | CompletedExecutionResult
  | FailedExecutionResult
  | PreflightFailureResult;

export interface ExecutionStatusFile {
  schema_version: 1;
  run_id: string;
  /** The stamp or retry event which bound this attempt at dispatch. */
  origin_event_id?: string;
  approval?: ComputationResultV1['executor_provenance']['approval'];
  manifest_path: string;
  manifest_sha256: string;
  status: 'running' | 'paused' | 'awaiting_approval' | 'completed' | 'failed';
  deadline_at: string | null;
  execution_binding_sha256: string;
  /** Local file operands resolved at dispatch, before aliases can disappear.
   * File bytes are bound separately by the adjacent step snapshots. */
  workspace_inputs?: {
    aliases: Record<string, string>;
    preflight: string[];
    preflight_runtime_sha256?: string;
  };
  active_child: { kind: 'preflight' | 'step'; id: string } | null;
  preflight_failure?: {
    source_sha256: string;
    exit_code: number | null;
    signal: string | null;
    error: string | null;
    log_dir: string | null;
  };
  continuation_supported?: false;
  started_at: string;
  completed_at: string | null;
  errors: string[];
  entry_point: {
    script: string;
    sha256: string;
  };
  steps: Array<{
    id: string;
    tool: ManifestTool;
    command: string[];
    runtime_identity: NativeRuntimeIdentity;
    execution_environment: ProcessEnvironmentV1;
    script: string;
    script_pre_sha256: string;
    script_post_sha256: string | null;
    expected_outputs: string[];
    pre_snapshot_path: string;
    pre_snapshot_sha256: string | null;
    post_snapshot_path: string;
    post_snapshot_sha256: string | null;
    output_refs: WorkspaceFileSnapshotEntry[];
    status: StepStatus;
    skip_reason: string | null;
    exit_code: number | null;
    started_at: string | null;
    completed_at: string | null;
    log_dir: string;
  }>;
}

import { assertExecutionRunDirectory } from '../run-paths.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { invalidParams } from '@nullius/shared';
import type { RunState } from '../types.js';
import { executionBinding, executionSourceDigest } from './execution-binding.js';
import { prepareManifest } from './manifest.js';
import { assertA3Destination, ensureA3Approval } from './approval.js';
import { assertComputationReentry, stampComputationLaunch } from './launch-stamp.js';
import { StateManager } from '../state-manager.js';
import { assertRunOwnership } from '../run-admission.js';
import { assertNativeEntry, nativeDeadlineExpired, readExpiredNativeFailure } from './native-control.js';
import { isInsideStampableRoot } from '../run-stamp.js';
import { runPreparedManifest } from './runner.js';
import type {
  DryRunExecutionResult,
  ExecuteComputationManifestInput,
  ExecuteComputationManifestResult,
  PreparedManifest,
} from './types.js';
import { bridgeStagedIdeaToComputation } from './bridge.js';
import { readReviewedMethod } from './reviewed-method.js';
import { loadStagedIdeaSurfaceFromRunDir } from './staged-idea-artifacts.js';

function dryRunResult(input: ExecuteComputationManifestInput): DryRunExecutionResult {
  const prepared = prepareManifest(input);
  executionBinding(input.projectRoot, prepared);
  return {
    status: 'dry_run',
    validated: true,
    dry_run: true,
    manifest_path: prepared.manifestRelativePath,
    manifest_sha256: prepared.manifestSha256,
    workspace_dir: prepared.workspaceDir,
    step_order: [...prepared.stepOrder],
    steps: prepared.stepOrder.map(stepId => {
      const step = prepared.steps.find(candidate => candidate.id === stepId)!;
      return {
        id: step.id,
        tool: step.tool,
        script: step.scriptRelativePath,
        command: [...step.argv],
        expected_outputs: [...step.expectedOutputs],
      };
    }),
  };
}

export async function executeComputationManifest(
  input: ExecuteComputationManifestInput,
  prepareFresh?: (state: RunState) => void,
): Promise<ExecuteComputationManifestResult> {
  // Inside a stampable run root, a run's directory basename IS its identity:
  // the traceability read model scans directories by name and the launch
  // stamp derives its ledger run id from the basename, while the execution
  // result carries the supplied runId. Letting them differ there splits one
  // run into two identities (a stamp for one name, results under another),
  // so the mismatch is refused before anything happens — dry-run included,
  // validation being exactly what dry-run is for. OUTSIDE the run roots
  // (a run directory elsewhere inside the project root, which
  // `nullius run --run-dir` accepts; the MCP bridge tools accept only the
  // run's own directory) no launch stamp is taken and that directory is not
  // scanned by name, so the names may differ. Approval packets, proposals
  // and team state for the run id still live under
  // <project>/artifacts/runs/<run_id>/, so a run directory elsewhere splits a
  // run's records between the two places.
  // Root membership uses the SAME symlink-resolved predicate as the stamp
  // containment — two resolution semantics would let an aliased project
  // root stamp a directory this check called outside.
  const runDirBasename = path.basename(path.resolve(input.runDir));
  if (isInsideStampableRoot(input.projectRoot, input.runDir) && runDirBasename !== input.runId) {
    throw invalidParams(
      'run_id must equal the run directory basename inside a run root (one run, one identity)',
      {
        run_id: input.runId,
        run_dir_basename: runDirBasename,
      },
    );
  }
  assertExecutionRunDirectory(input.runDir, input.projectRoot, input.runId);
  const manager = new StateManager(input.projectRoot);
  const checkAdmission = () => {
    assertRunOwnership(manager, input.runId, 'computation');
    assertA3Destination(input.projectRoot, input.runId);
  };
  checkAdmission();
  if (input.dryRun) {
    return dryRunResult(input);
  }
  const check = () => assertComputationReentry(input.projectRoot, input.runId, input.runDir, input.manifestPath);
  // The state manager's short write lock cannot span child execution.
  // Serialize native launches separately, leaving status and pause available.
  if (!fs.existsSync(manager.statePath)) {
    check();
    // An uninitialized project can still report a malformed or blocked
    // manifest. It cannot create a lock or execute any of its commands.
    prepareManifest(input);
    throw invalidParams('orchestrator run_id does not match execution run_id: initialize a computation run before execution');
  }
  const lock = path.join(path.dirname(manager.statePath), 'native-execution.lock');
  let fd: number;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`Native execution is locked (${lock}). Check its holder and all children before manually removing a stale lock.`);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, run_id: input.runId, ts: new Date().toISOString() }));
    checkAdmission();
    const prior = check();
    const active = manager.readState();
    const workspaceDir = path.dirname(input.manifestPath);
    // Only the CLI may select another id. The bridge can start the idle
    // computation it created, but cannot adopt a different run or workflow.
    if (active.run_id !== input.runId) prepareFresh?.(active);
    if (active.run_id === input.runId && !active.workflow_id && active.run_status === 'idle') {
      active.workflow_id = 'computation';
    }
    assertNativeEntry(input.projectRoot, input.runId, workspaceDir, active);
    const previousFailure = readExpiredNativeFailure(input.projectRoot, input.runId, input.runDir, workspaceDir);
    if (previousFailure) return previousFailure;
    const prepared = prepareManifest(input);
    const binding = executionBinding(input.projectRoot, prepared);
    if (prior?.preflight_source_sha256 === executionSourceDigest(binding)) {
      throw invalidParams('No production origin binding: correct the rejected preflight or its inputs before retrying');
    }
    const guard = () => {
      checkAdmission();
      assertExecutionRunDirectory(input.runDir, input.projectRoot, input.runId);
      if (manager.checkStopPause() || executionBinding(input.projectRoot, prepared).sha256 !== binding.sha256) {
        throw invalidParams('computation inputs or pause state changed during admission');
      }
    };
    if (active.run_status === 'idle') {
      manager.createRun(active, input.runId, 'computation', { commit_guard: guard });
    } else if (active.run_status === 'failed') {
      // The attempt boundary was checked under the native lock. Keep the
      // approval history and counter so changed inputs cannot inherit a gate.
      active.run_status = 'running';
      manager.saveStateWithLedger(active, 'native_retry_requested', { commit_guard: guard });
    }
    return await executeAdmittedManifest(input, prepared, binding);
  } finally {
    try {
      const owned = fs.fstatSync(fd);
      const live = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (live?.dev === owned.dev && live.ino === owned.ino) fs.unlinkSync(lock);
    } finally {
      fs.closeSync(fd);
    }
  }
}

async function executeAdmittedManifest(
  input: ExecuteComputationManifestInput, prepared: PreparedManifest, binding: ReturnType<typeof executionBinding>,
): Promise<ExecuteComputationManifestResult> {
  assertNativeEntry(input.projectRoot, input.runId, path.dirname(input.manifestPath));
  const expired = nativeDeadlineExpired(prepared.workspaceDir);
  const approval = expired ? null : ensureA3Approval(input.projectRoot, prepared);
  if (approval) {
    return approval;
  }
  let originStamp: ReturnType<typeof stampComputationLaunch> | undefined;
  const result = await runPreparedManifest(input.projectRoot, prepared, () => {
    originStamp = stampComputationLaunch(input.projectRoot, input.runDir);
    if (originStamp.status === 'refused_relaunch' || originStamp.status === 'stale_stamp') throw invalidParams(originStamp.detail, { validation_layer: 'attempt_boundary', run_id: input.runId });
    return 'event_id' in originStamp ? originStamp.event_id : undefined;
  }, binding);
  return originStamp ? { ...result, origin_stamp: originStamp } : result;
}

export async function planComputationFromRunDir(input: {
  methodPath: string;
  methodSha256: string;
  projectRoot: string;
  runId: string;
  runDir: string;
  dryRun?: boolean;
}) {
  assertExecutionRunDirectory(input.runDir, input.projectRoot, input.runId);
  const stagedIdea = loadStagedIdeaSurfaceFromRunDir(input.runDir, input.projectRoot);
  return bridgeStagedIdeaToComputation({
    ...readReviewedMethod(input.projectRoot, input.runDir, input.methodPath, input.methodSha256, stagedIdea.hints?.handoff_sha256),
    dryRun: input.dryRun,
    projectRoot: input.projectRoot,
    runDir: input.runDir,
    runId: input.runId,
    stagedIdea,
  });
}

export { bridgeStagedIdeaToComputation, type ComputeBridgeInput, type ComputeBridgeResult } from './bridge.js';
export {
  extractIdeaStagingHints,
  parseIdeaHandoffRecord,
  readIdeaHandoffRecord,
  stageIdeaArtifactsIntoRunFromPath,
  type StagedIdeaHintsSnapshotV1,
} from './staged-idea-artifacts.js';
export { loadStagedIdeaSurfaceFromRunDir } from './staged-idea-artifacts.js';
export {
  createStagedContentArtifactRef,
  readStagedContentArtifactFromRunDir,
  stageContentInRunDir,
} from './staged-content.js';
export {
  buildTeamConfigForDelegatedFollowupTask,
  primeDelegatedFollowupTeamState,
  attachDelegatedFollowupTeamExecutionMetadata,
  type DelegatedFollowupTeamConfig,
} from './feedback-followups.js';
export {
  hasCompletedDelegatedFeedbackAssignmentForTask,
  selectDelegatedFeedbackFollowupTask,
  type DelegatedFeedbackFollowupTask,
} from './feedback-followup-selection.js';
export {
  progressDelegatedFeedbackFollowups,
  type FeedbackFollowupLaunchResult,
  type FeedbackFollowupLaunchStatus,
} from './feedback-followup-progression.js';
export {
  progressRunFollowups,
  type ProgressFollowupsBranch,
  type ProgressFollowupsResult,
  type ProgressFollowupsStatus,
} from './progress-followups.js';
export {
  hasCompletedDelegatedFollowupAssignmentForTask,
  selectDelegatedComputationFollowupTask,
  type DelegatedComputationFollowupTask,
} from './delegated-followup-selection.js';
export {
  progressDelegatedComputationFollowups,
  type DelegatedComputationFollowupLaunchResult,
} from './delegated-followup-progression.js';
export type {
  DelegatedComputationFollowupLaunchStatus,
} from './delegated-followup-progression.js';
export {
  evaluateReviewFollowupGate,
  type ReviewFollowupGateDecision,
  type ReviewFollowupGateResult,
} from './review-followup-gate.js';
export {
  buildFollowupRuntimePrompt,
  DEFAULT_FOLLOWUP_RUNTIME_MODEL,
  FEEDBACK_FOLLOWUP_RUNTIME_TOOLS,
  WRITING_REVIEW_FOLLOWUP_RUNTIME_TOOLS,
  followupRuntimeToolsForTaskKind,
} from './followup-runtime.js';
export type {
  ExecuteComputationManifestInput,
  ExecuteComputationManifestResult,
} from './types.js';

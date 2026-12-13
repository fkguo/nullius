import * as fs from 'node:fs';
import * as path from 'node:path';
import { withLedgerLock } from '@nullius/shared';
import { assertExecutionRunDirectory } from '../run-paths.js';
import { resolveEvidencePath } from '../run-directories.js';
import type { RunState } from '../types.js';
import { StateManager } from '../state-manager.js';
import { assertComputationResultValid } from './result-schema.js';
import { createRunArtifactRef } from './artifact-refs.js';
import type { FailedExecutionResult } from './types.js';

export function abandonPausedComputation(projectRoot: string, runId: string): void {
  const manager = new StateManager(projectRoot);
  const lock = path.join(path.dirname(manager.statePath), 'native-execution');
  withLedgerLock(lock, 'Verify that the native owner and its children have stopped.', () => {
    const state = manager.readState();
    const pointer = state.artifacts?.native_execution_status;
    if (state.run_id !== runId) throw new Error('abandon requires the current run id');
    if (state.run_status !== 'paused' || state.workflow_id !== 'computation' || !pointer || state.pending_approval) {
      throw new Error('abandon requires a paused native computation without a pending approval');
    }
    const checkPaused = () => {
      const file = resolveEvidencePath(projectRoot, pointer);
      assertExecutionRunDirectory(path.dirname(file), projectRoot, runId);
      if (!fs.lstatSync(file).isFile()) {
        throw new Error('abandon requires an execution record inside the current run');
      }
      const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (path.basename(file) !== 'execution_status.json' || receipt.run_id !== runId
        || receipt.status !== 'paused' || receipt.active_child !== null || receipt.continuation_supported !== false) {
        throw new Error('abandon requires matching paused evidence with no active child');
      }
      if (manager.checkStopPause() === 'stop') throw new Error('Resolve the project stop request before abandoning a run.');
    };
    delete state.paused_from_status;
    manager.transitionStatus(state, 'rejected', {
      eventType: 'native_execution_abandoned', notes: 'Paused computation abandoned by the researcher.',
      pause_sentinel: { action: 'remove', content: 'paused\n' },
      commit_guard: checkPaused, details: { execution_status: pointer },
    });
  });
}

/** Refuse paused native re-entry before preparation, approval, preflight or stamping writes. */
export function assertNativeEntry(projectRoot: string, runId: string, workspaceDir: string, snapshot?: RunState): void {
  const manager = new StateManager(projectRoot);
  const state = snapshot ?? manager.readState();
  if (state.run_id !== runId) throw new Error('orchestrator run_id does not match native execution run_id');
  if (state.workflow_id !== 'computation') throw new Error('native execution requires a computation workflow');
  const statusPath = path.join(workspaceDir, 'execution_status.json');
  const status = fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, 'utf-8')) : null;
  if (state.run_status === 'paused' || manager.checkStopPause() || status?.status === 'paused') {
    throw new Error('paused native computation: continuation in place is unsupported; use nullius abandon --run-id <run_id> before starting a new computation');
  }
  if (state.run_status === 'awaiting_approval') {
    if (state.pending_approval?.category !== 'A3') throw new Error('native execution requires its own pending A3 request');
  } else if (state.pending_approval || !['idle', 'running', 'failed'].includes(state.run_status)) {
    throw new Error(`native execution cannot start while status is ${state.run_status}`);
  }
}

export function nativePauseRequested(manager: StateManager, runId: string): boolean {
  const state = manager.readState();
  if (state.run_id !== runId) throw new Error('native execution run identity changed; refusing further dispatch or finalization');
  return state.run_status === 'paused' || manager.checkStopPause() !== null;
}

export function nativeDeadlineExpired(workspaceDir: string): boolean {
  const statusPath = path.join(workspaceDir, 'execution_status.json');
  if (!fs.existsSync(statusPath)) return false;
  const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
  if (status.deadline_at == null) return false;
  const deadline = Date.parse(status.deadline_at);
  if (!Number.isFinite(deadline)) throw new Error('invalid persisted native deadline');
  return deadline <= Date.now();
}

/** Re-entry into an exhausted failed run returns its recorded outcome without rebinding inputs. */
export function readExpiredNativeFailure(projectRoot: string, runId: string, runDir: string, workspaceDir: string): FailedExecutionResult | null {
  if (!nativeDeadlineExpired(workspaceDir)) return null;
  const statusPath = path.join(workspaceDir, 'execution_status.json');
  const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
  if (status.run_id !== runId) throw new Error('execution status run identity mismatch');
  if (status.status === 'completed') throw new Error('native whole-run deadline expired; completed evidence cannot be relaunched in place');
  const resultPath = path.join(runDir, 'artifacts/computation_result_v1.json');
  if (status.status !== 'failed' || !fs.existsSync(resultPath)) return null;
  const result = assertComputationResultValid(JSON.parse(fs.readFileSync(resultPath, 'utf-8')));
  if (result.run_id !== runId || result.execution_status !== 'failed') throw new Error('expired native outcome identity/status mismatch');
  const manager = new StateManager(projectRoot);
  const state = manager.readState();
  if (state.run_status === 'running') manager.transitionStatus(state,'failed',{eventType:'execution_failed',details:{run_id:runId,reason:'native whole-run deadline expired before re-entry'}});
  return {status:'failed',ok:false,run_id:runId,manifest_path:status.manifest_path,manifest_sha256:status.manifest_sha256,
    artifact_paths:{execution_status:statusPath,logs_dir:path.join(workspaceDir,'logs'),computation_result:resultPath},
    outcome_ref:createRunArtifactRef(runId,runDir,resultPath,'computation_result'),next_actions:result.next_actions,
    followup_bridge_refs:result.followup_bridge_refs,summary:result.summary,
    errors:[...status.errors, ...(status.errors.some((value:string)=>value.includes('deadline'))?[]:['native whole-run deadline expired before re-entry'])]};
}

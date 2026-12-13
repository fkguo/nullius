import * as fs from 'node:fs';
import { invalidParams } from '@nullius/shared';
import { recordedCompletion } from './run-stamp.js';
import { assertWritableRunId } from './run-paths.js';
import type { StateManager } from './state-manager.js';
import type { RunState } from './types.js';

// Reconstruct ownership from the control ledger even after the active
// state has moved on. Not every creation used an idempotency key.
export function assertRunOwnership(manager: StateManager, runId: string, workflowId: string | null): void {
  const current = manager.readState();
  const matches = current.run_id === runId;
  const check = (owner: unknown) => {
    if (typeof owner === 'string' && owner && (owner !== workflowId || (!matches && owner !== 'computation'))) {
      throw invalidParams(`run ${runId} already belongs to workflow ${owner}; use a distinct run_id`);
    }
  };
  if (matches) check(current.workflow_id);
  if (!fs.existsSync(manager.ledgerPath)) return;
  for (const line of fs.readFileSync(manager.ledgerPath, 'utf8').split('\n')) {
    if (!line.includes('workflow_id')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.run_id !== runId) continue;
    check(event.workflow_id);
    // Switching away discards run-local gate state. Re-selecting that id
    // must not convert an earlier gated retry into an ungated launch.
    if (!matches && event.event_type === 'approval_requested') {
      throw invalidParams(`run ${runId} has prior approval history. Preserve it and use a fresh run id.`);
    }
  }
}

// A sentinel can arrive before the active writer projects it into run_status.
export function assertRunSelectionAllowed(manager: StateManager, runId: string, workflowId: string | null): void {
  assertWritableRunId(manager.projectRoot, runId);
  const terminal = recordedCompletion(manager.projectRoot, runId);
  if (terminal) throw invalidParams(terminal);
  assertRunOwnership(manager, runId, workflowId);
  const sentinel = manager.checkStopPause();
  if (sentinel) throw invalidParams(`cannot select another run while .${sentinel} is present`);
}

/**
 * Prepare a replacement on the original StateManager snapshot. Saving the
 * same object checks its version under the state lock. Resumes never reset it.
 */
export function prepareFreshRun(
  state: RunState, runId: string, workflowId: string | null, target = 'run',
): void {
  if (state.pending_approval || !['idle', 'completed', 'failed', 'rejected'].includes(state.run_status)) {
    throw invalidParams(`cannot replace ${target} while run_status=${state.run_status}; finish or reset the current run first`
      + (state.pending_approval ? ` with pending approval ${state.pending_approval.approval_id}` : ''));
  }
  if (state.run_id === runId && state.workflow_id && state.workflow_id !== workflowId) {
    throw invalidParams(`run ${runId} already belongs to workflow ${state.workflow_id}; use a distinct run_id`);
  }
  if (state.run_id !== runId) {
    if (state.previous_run_creations?.some(entry => entry.run_id === runId)) {
      throw invalidParams(`run_id ${runId} already has a creation receipt; use a distinct run_id`);
    }
    if (state.idempotency_key && state.run_id) {
      // A late delivery with the old creation key must still be read-only.
      (state.previous_run_creations ??= []).push({
        idempotency_key: state.idempotency_key, run_id: state.run_id,
        workflow_id: state.workflow_id, run_status: state.run_status,
      });
    }
    delete state.idempotency_key;
  }
  state.run_id = runId;
  state.workflow_id = workflowId;
  state.run_status = 'idle';
  state.current_step = null;
  state.plan = null;
  state.plan_md_path = null;
  state.checkpoints.last_checkpoint_at = null;
  state.gate_satisfied = {};
  state.approval_history = [];
  state.artifacts = {};
  state.workflow_outputs = {};
  state.notes = '';
  delete state.workflow_acceptance;
  delete state.paused_from_status;
}

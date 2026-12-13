import * as fs from 'node:fs';
import * as path from 'node:path';
import { invalidParams } from '@nullius/shared';
import { assertRunOwnership } from '../run-admission.js';
import { assertExecutionRunDirectory, RUNS_ROOT_RELATIVE } from '../run-paths.js';
import { recordedCompletion } from '../run-stamp.js';
import { StateManager } from '../state-manager.js';
import { inspectAttempt } from './launch-stamp.js';

/** A manifest can run below scripts/ or inputs/. Protect its status and
 * log tree there too, without reserving an unrelated input named logs. */
export function assertStagedFile(runDir: string, target: string): void {
  const parts = path.relative(runDir, target).split(path.sep);
  for (const [index, component] of parts.entries()) {
    const name = component.toLowerCase();
    if (name === 'logs') {
      const workspace = path.join(runDir, ...parts.slice(0, index));
      const canonical = index === 1 && parts[0]!.toLowerCase() === 'computation';
      if (!canonical && !fs.existsSync(path.join(workspace, 'execution_status.json'))
        && !fs.existsSync(path.join(workspace, 'manifest.json'))) continue;
    } else if (name !== 'execution_status.json' && name !== 'execution_plan_v1.json') continue;
    throw invalidParams(`Staged file conflicts with a runtime-owned path: ${parts.join('/')}`);
  }
}

function managedProject(parent: string): string | undefined {
  const root = path.dirname(path.dirname(parent));
  return path.relative(root, parent).toLowerCase() === RUNS_ROOT_RELATIVE ? root : undefined;
}

/** Planning (including dry planning) writes production inputs. Check their
 * own run, even after another run has replaced it in the active state.
 * Staging neither launches an attempt nor consumes a retry allowance. */
export function assertComputationStaging(runDir: string, options: {
  projectRoot?: string;
  runId?: string;
  uploadPath?: string;
  requireSelectedRun?: boolean;
} = {}): void {
  const runId = options.runId ?? path.basename(runDir);
  assertExecutionRunDirectory(runDir, options.projectRoot, runId);
  if (options.uploadPath) assertStagedFile(runDir, options.uploadPath);
  // The public handoff writer and standalone materializer accept just a directory.
  const parent = path.dirname(path.resolve(runDir));
  const projectRoot = options.projectRoot ?? managedProject(parent)
    ?? (fs.existsSync(parent) ? managedProject(fs.realpathSync(parent)) : undefined);
  if (projectRoot) {
    const completion = recordedCompletion(projectRoot, runId);
    if (completion) throw invalidParams(completion);
    const manager = new StateManager(projectRoot);
    // Run-level inputs also serve non-computation workflows.
    const area = options.uploadPath && path.relative(runDir, options.uploadPath).split(path.sep)[0]?.toLowerCase();
    if (area !== 'inputs') assertRunOwnership(manager, runId, 'computation');
    if (options.requireSelectedRun && manager.readState().run_id !== runId) {
      throw invalidParams('orchestrator run_id does not match execution run_id', {
        next_actions: [{ tool: 'orch_run_create', args: { project_root: projectRoot, run_id: runId, workflow_id: 'computation' } }],
      });
    }
  }
  const attempt = inspectAttempt(runDir, undefined, runId);
  if ('refusal' in attempt) throw invalidParams(attempt.refusal);
  if (attempt.priorStatus === 'paused' || attempt.priorStatus === 'running') {
    throw invalidParams(`Cannot replace inputs of a ${attempt.priorStatus} native execution.`);
  }
}

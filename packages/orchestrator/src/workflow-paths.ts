import * as path from 'node:path';
import { assertNoSymlinkComponents } from './computation/path-safety.js';
import { RunManifestManager } from './run-manifest.js';
import { runDirFor } from './run-paths.js';

// A provider may have changed the run directory during dispatch. Check again
// when opening its journal or writing an output, even after a clean preflight.
export function workflowJournal(projectRoot: string, runId: string): RunManifestManager {
  const directory = runDirFor(projectRoot, runId);
  assertNoSymlinkComponents(projectRoot, path.join(directory, 'manifest.json'), 'workflow journal');
  return new RunManifestManager(path.dirname(directory));
}

export function workflowStepArtifactPath(projectRoot: string, runId: string, stepId: string): string {
  if (!stepId || /[\\/\0]/.test(stepId) || stepId === '.' || stepId === '..') {
    throw new Error('workflow step_id must be one path segment');
  }
  const target = path.join(runDirFor(projectRoot, runId), 'workflow_steps', `${stepId}.json`);
  assertNoSymlinkComponents(projectRoot, target, 'workflow step output');
  return target;
}

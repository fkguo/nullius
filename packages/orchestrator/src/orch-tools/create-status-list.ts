import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  invalidParams,
  writeBytesAtomicDurable,
  writeHarnessInvocationMarker,
} from '@nullius/shared';
import { z } from 'zod';
import { assertRunSelectionAllowed, prepareFreshRun } from '../run-admission.js';
import { createStateManager, requireState } from './common.js';
import { buildRunStatusView, readRunListView } from './run-read-model.js';
import { OrchRunCreateSchema, OrchRunListSchema, OrchRunStatusSchema } from './schemas.js';

export async function handleOrchRunCreate(
  params: z.output<typeof OrchRunCreateSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = manager.readState();
  if (params.idempotency_key) {
    const existing = state.idempotency_key === params.idempotency_key
      ? state
      : state.previous_run_creations?.find(entry => entry.idempotency_key === params.idempotency_key);
    if (existing?.run_id) {
      return {
        idempotency_replay: true,
        run_id: existing.run_id,
        workflow_id: existing.workflow_id,
        run_status: existing.run_status,
        uri: `orch://runs/${existing.run_id}`,
        message: `Reused run "${existing.run_id}" for this creation key. The submitted parameters were not applied.`,
      };
    }
  }
  const checkSelection = () => assertRunSelectionAllowed(manager, params.run_id, params.workflow_id ?? null);
  checkSelection();
  if (state.run_id === params.run_id) {
    throw invalidParams(`run_id ${params.run_id} already exists; use the original creation key or choose a distinct run_id`);
  }
  prepareFreshRun(state, params.run_id, params.workflow_id ?? null);
  if (params.idempotency_key) state.idempotency_key = params.idempotency_key;
  manager.ensureDirs();
  manager.saveStateWithLedger(state, 'initialized', {
    details: { source: 'orch_run_create' }, before_commit: checkSelection,
  });

  const initializedPath = path.join(path.dirname(manager.statePath), '.initialized');
  if (!fs.existsSync(initializedPath)) {
    writeBytesAtomicDurable(initializedPath, `${new Date().toISOString()}\n`);
  }

  return {
    run_id: params.run_id,
    workflow_id: state.workflow_id,
    run_status: 'idle',
    uri: `orch://runs/${params.run_id}`,
    project_root: projectRoot,
    message: `Run "${params.run_id}" created.`,
  };
}

export async function handleOrchRunStatus(
  params: z.output<typeof OrchRunStatusSchema>,
): Promise<unknown> {
  // A refused status call must not renew the runtime admission receipt.
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  const view = buildRunStatusView(projectRoot, state);
  // P3-C: refresh the harness invocation marker on every successful status
  // call. This is the anchor receipt that *-mcp dispatchers verify; the
  // research-harness skill already invokes `nullius status --json` as
  // its recovery step, so existing skill flow becomes the anchor flow
  // without a new command surface.
  writeHarnessInvocationMarker(projectRoot);
  return view;
}

export async function handleOrchRunList(
  params: z.output<typeof OrchRunListSchema>,
): Promise<unknown> {
  const { manager } = createStateManager(params.project_root);
  const { runs, total, returned, errors } = readRunListView(manager, params);
  return { runs, total, returned, errors };
}

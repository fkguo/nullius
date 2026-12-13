import { verifyHarnessInvocationMarker } from '@nullius/shared';
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runCommand } from '../src/cli-run.js';
import { readWorkflowAcceptance } from '../src/workflow-acceptance.js';
import { acceptanceFixture, receiptPath } from './helpers/workflow-acceptance-fixture.js';

function connectionFixture() {
  const f = acceptanceFixture('pending');
  const state = f.manager.readState();
  const step = (state.plan as { steps: Array<{ execution: Record<string, unknown> }> }).steps[0]!;
  Object.assign(step.execution, {
    action: 'analyze.paper_connections', tool: 'inspire_find_connections', params: { recids: ['301', '302'] },
  });
  f.manager.saveState(state);
  const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => {
    verifyHarnessInvocationMarker(f.root, { env: {}, toolIsStateTouching: true });
    const token = args.resume_sha256;
    const complete = token === 'b'.repeat(64);
    const json = complete ? {
      complete: true, isolated_papers: ['301', '302'], internal_edges: [], bridge_papers: [], unknown_papers: [],
      reference_lookups: ['301', '302'].map(recid => ({
        recid, status: 'returned', returned_count: 0, unresolved_count: 0, truncated_by_limit: false,
      })),
    }
      : { error: { message: 'Missing edges', data: {
        reason: 'incomplete_connections', complete: false, resume_sha256: (token ? 'b' : 'a').repeat(64),
      } } };
    return { ok: complete, isError: !complete, rawText: JSON.stringify(json), json, errorCode: complete ? null : 'UPSTREAM_ERROR' };
  });
  const run = async (retryIncomplete = false, dryRun = false) => {
    f.output.length = 0;
    const code = await runCommand({ ...f.input, retryIncomplete, dryRun }, f.io, {
      workflowToolCaller: { callTool }, workflowAcceptance: f.deps,
    });
    return { code, ...JSON.parse(f.output.join('')) };
  };
  return { ...f, callTool, run };
}

it('does not upgrade a failed query, retries once per request and binds the new receipt to its outcome', async () => {
  const f = connectionFixture();
  expect(await f.run()).toMatchObject({ code: 1, status: 'failed', workflow_acceptance: { status: 'failed' } });
  const state = f.manager.readState();
  expect(state.workflow_outputs.fixture_output).toMatchObject({ reason_code: 'incomplete_connections', recoverable: true });
  const old = readWorkflowAcceptance(f.root, state, f.deps);
  expect(old.status).toBe('failed');
  const file = receiptPath(f.root, state.workflow_acceptance!);
  const bytes = fs.readFileSync(file);
  expect((await f.run()).code).toBe(1);
  expect((await f.run(true, true)).status).toBe('dry_run');
  expect(f.callTool).toHaveBeenCalledTimes(1);
  expect(await f.run(true)).toMatchObject({ code: 1, status: 'failed' });
  expect(await f.run(true)).toMatchObject({ code: 0, workflow_acceptance: { status: 'passed' } });
  expect((await f.run()).code).toBe(0);
  expect(f.callTool.mock.calls.map(([, args]) => args.resume_sha256)).toEqual([undefined, 'a'.repeat(64), 'b'.repeat(64)]);
  expect(f.callTool.mock.calls.every(([, args]) => fs.realpathSync(String(args.project_root)) === fs.realpathSync(f.root))).toBe(true);
  const fresh = readWorkflowAcceptance(f.root, f.manager.readState(), f.deps);
  expect(fresh.status).toBe('passed');
  expect(old.identity?.plan_sha256).toBe(fresh.identity?.plan_sha256);
  expect(old.identity?.outputs_sha256).not.toBe(fresh.identity?.outputs_sha256);
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(f.journal.loadManifest(f.input.runId!)!.checkpoints).toHaveLength(3);
  await expect(f.run(true)).rejects.toThrow(/incomplete/i);
  expect(f.callTool).toHaveBeenCalledTimes(3);
});

it('refuses input substitution before dispatching a retry', async () => {
  const f = connectionFixture();
  expect((await f.run()).code).toBe(1);
  const state = f.manager.readState();
  const step = (state.plan as { steps: Array<{ execution: Record<string, unknown> }> }).steps[0]!;
  step.execution.params = { recids: ['301', '303'] };
  f.manager.saveState(state);
  await expect(f.run(true)).rejects.toThrow();
  expect(f.callTool).toHaveBeenCalledTimes(1);
});

it.each([{ complete: true }, { complete: false }, { isolated_papers: [] }])('refuses a success without positive coverage, %j', async json => {
  const f = connectionFixture();
  const callTool = async () => ({ ok: true, isError: false, rawText: JSON.stringify(json), json, errorCode: null });
  expect(await runCommand(f.input, f.io, { workflowToolCaller: { callTool }, workflowAcceptance: f.deps })).toBe(1);
  expect(f.manager.readState().run_status).toBe('failed');
  await expect(f.run(true)).rejects.toThrow(/incomplete/i);
  expect(f.callTool).not.toHaveBeenCalled();
});

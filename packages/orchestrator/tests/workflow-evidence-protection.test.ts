import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCommand } from '../src/cli-run.js';
import { runWorkflowPlanCommand } from '../src/cli-workflow-plan.js';
import {
  compileWorkflowRuntimeRequest, executeWorkflowRuntimeRequest, type PersistedWorkflowPlanStep,
} from '../src/workflow-runtime.js';
import { acceptanceFixture } from './helpers/workflow-acceptance-fixture.js';

function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  function walk(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const key = path.relative(root, file);
      if (entry.isDirectory()) { entries[key] = 'directory'; walk(file); }
      else if (entry.isSymbolicLink()) entries[key] = 'link:' + fs.readlinkSync(file);
      else entries[key] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  }
  walk(root);
  return entries;
}

function evidenceFixture(skip = false) {
  const f = acceptanceFixture('pending');
  const stepId = skip ? 'connection_scan' : 'step-1';
  if (skip) {
    const state = f.manager.readState();
    const step = (state.plan!.steps as Array<{ step_id: string; execution: { params: unknown } }>)[0]!;
    step.step_id = stepId;
    step.execution.params = { recids: [] };
    f.manager.saveState(state);
  }
  const history = path.join(f.root, 'team/runs/history');
  const run = path.join(f.root, 'artifacts/runs', f.input.runId!);
  fs.mkdirSync(path.join(history, 'workflow_steps'), { recursive: true });
  fs.writeFileSync(path.join(history, 'workflow_steps', stepId + '.json'), 'original bytes');
  const execute = () => runCommand(f.input, f.io, { workflowToolCaller: { callTool: f.callTool } });
  return { ...f, stepId, history, run, execute };
}

describe('workflow evidence paths', () => {
  it.each(['run', 'workflow_steps', 'manifest.json', 'step-file', 'skip'] as const)(
    'rejects a preexisting %s link before dispatch and keeps normal execution available', async kind => {
      const f = evidenceFixture(kind === 'skip');
      const suffix = kind === 'run' ? '' : kind === 'step-file' ? 'workflow_steps/step-1.json'
        : kind === 'manifest.json' ? kind : 'workflow_steps';
      const link = path.join(f.run, suffix);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(f.history, suffix), link);
      const history = snapshot(f.history);
      const control = snapshot(path.join(f.root, '.nullius'));
      await expect(f.execute()).rejects.toThrow(/symlink|symbolic link|alias/i);
      expect.soft(snapshot(f.history)).toEqual(history);
      expect.soft(f.callTool).not.toHaveBeenCalled();
      expect(snapshot(path.join(f.root, '.nullius'))).toEqual(control);
      fs.unlinkSync(link);
      expect(await f.execute()).toBe(0);
      expect(f.callTool).toHaveBeenCalledTimes(kind === 'skip' ? 0 : 1);
      const artifact = JSON.parse(fs.readFileSync(path.join(f.run, 'workflow_steps', f.stepId + '.json'), 'utf8'));
      expect(artifact).toMatchObject({ run_id: f.input.runId, status: kind === 'skip' ? 'skipped' : 'completed' });
      expect(snapshot(f.history)).toEqual(history);
    },
  );

  it('protects a skip artifact even when the runtime is invoked without CLI preflight', async () => {
    const f = evidenceFixture(true);
    const step = (f.manager.readState().plan!.steps as PersistedWorkflowPlanStep[])[0]!;
    const request = compileWorkflowRuntimeRequest({
      projectRoot: f.root, runId: f.input.runId, workflowId: f.input.workflowId!, step,
    });
    const link = path.join(f.run, 'workflow_steps');
    fs.mkdirSync(f.run, { recursive: true });
    fs.symlinkSync(path.join(f.history, 'workflow_steps'), link);
    const before = snapshot(f.history);
    await expect(executeWorkflowRuntimeRequest(request)).rejects.toThrow(/symbolic link/);
    expect(snapshot(f.history)).toEqual(before);
    fs.unlinkSync(link);
    expect(await executeWorkflowRuntimeRequest(request)).toMatchObject({ status: 'skipped' });
    expect(snapshot(f.history)).toEqual(before);
  });

  it('refuses a persisted step ID escaping the workflow output directory', async () => {
    const f = evidenceFixture();
    const state = f.manager.readState();
    const step = (state.plan!.steps as PersistedWorkflowPlanStep[])[0]!;
    step.step_id = '../../../../team/runs/history/workflow_steps/step-1';
    f.manager.saveState(state);
    const before = snapshot(f.root);
    await expect(f.execute()).rejects.toThrow(/one path segment/);
    expect(f.callTool).not.toHaveBeenCalled();
    expect(snapshot(f.root)).toEqual(before);
    step.step_id = 'step-1';
    f.manager.saveState(state);
    const history = snapshot(f.history);
    expect(await f.execute()).toBe(0);
    expect(snapshot(f.history)).toEqual(history);
  });

  it('rechecks output paths after a response, then recovers the recorded result without another call', async () => {
    const f = evidenceFixture();
    const history = snapshot(f.history);
    const link = path.join(f.run, 'workflow_steps');
    f.callTool.mockImplementationOnce(async () => {
      fs.symlinkSync(path.join(f.history, 'workflow_steps'), link);
      return { ok: true, isError: false, rawText: '{"value":1}', json: { value: 1 }, errorCode: null };
    });
    await expect(f.execute()).rejects.toThrow(/symlink|symbolic link|alias/i);
    expect(snapshot(f.history)).toEqual(history);
    fs.unlinkSync(link);
    expect(await f.execute()).toBe(0);
    expect(f.callTool).toHaveBeenCalledTimes(1);
    expect(snapshot(f.history)).toEqual(history);
  });

  it('rechecks the journal after a provider returns before writing through a substituted run directory', async () => {
    const f = evidenceFixture();
    let history: Record<string, string> | undefined;
    f.callTool.mockImplementationOnce(async () => {
      fs.copyFileSync(path.join(f.run, 'manifest.json'), path.join(f.history, 'manifest.json'));
      history = snapshot(f.history);
      fs.renameSync(f.run, f.run + '-disconnected');
      fs.symlinkSync(f.history, f.run);
      return { ok: true, isError: false, rawText: '{"value":1}', json: { value: 1 }, errorCode: null };
    });
    await expect(f.execute()).rejects.toThrow(/symlink|symbolic link|alias/i);
    expect(f.callTool).toHaveBeenCalledTimes(1);
    expect(snapshot(f.history)).toEqual(history);
    fs.unlinkSync(f.run);
    fs.renameSync(f.run + '-disconnected', f.run);
    expect(await f.execute()).toBe(1);
    expect(f.manager.readState().run_status).toBe('needs_recovery');
    expect(f.callTool).toHaveBeenCalledTimes(1);
    expect(snapshot(f.history)).toEqual(history);
  });
});

describe('workflow plan replacement', () => {
  it.each(['explicit', 'derived'])('replays a completed %s ID read-only and refuses changed inputs before reset', async kind => {
    const f = acceptanceFixture('pending');
    const recipeId = 'literature_landscape';
    const runId = kind === 'explicit' ? 'completed' : recipeId + '-prework';
    const plan = (topic: string, id?: string) => runWorkflowPlanCommand({
      projectRoot: f.root, recipeId, phase: 'prework',
      inputs: { ...(id ? { run_id: id } : {}), query: topic, topic, seed_recid: '1234' },
      preferredProviders: [], allowedProviders: [], availableTools: [],
    }, f.io);
    const id = kind === 'explicit' ? runId : undefined;
    await plan('first topic', id);
    const deps = { workflowToolCaller: { callTool: f.callTool }, workflowAcceptance: f.deps };
    const execute = (selected: string) => runCommand({ ...f.input, workflowId: recipeId, runId: selected }, f.io, deps);
    expect(await execute(runId)).toBe(0);
    const before = snapshot(f.root);
    const calls = f.callTool.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(f.manager.readState().workflow_acceptance).toBeTruthy();
    f.output.length = 0;
    await expect(plan('another topic', id)).rejects.toThrow(/distinct run_id/);
    expect(snapshot(f.root)).toEqual(before);
    expect(f.output).toEqual([]);
    await plan('first topic', id);
    expect(JSON.parse(f.output.join(''))).toMatchObject({ recipe_id: recipeId });
    expect(snapshot(f.root)).toEqual(before);
    expect(f.callTool).toHaveBeenCalledTimes(calls);
    const original = path.join(f.root, 'artifacts/runs', runId);
    const history = snapshot(original);
    await plan('another topic', 'fresh');
    expect(await execute('fresh')).toBe(0);
    expect(f.manager.readState()).toMatchObject({ run_id: 'fresh', run_status: 'completed' });
    expect(snapshot(original)).toEqual(history);
  });
});

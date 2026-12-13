import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StateManager } from '../src/state-manager.js';
import { handleOrchRunCreate } from '../src/orch-tools/create-status-list.js';
import { handleOrchRunExport } from '../src/orch-tools/control.js';
import { buildRunStatusView } from '../src/orch-tools/run-read-model.js';
import { createManifest, createPythonStep } from './executeManifestTestUtils.js';
import { runWorkflowPlanCommand } from '../src/cli-workflow-plan.js';
import { runCommand } from '../src/cli-run.js';
import { acceptanceFixture } from './helpers/workflow-acceptance-fixture.js';

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nullius-admission-'));
  const manager = new StateManager(root);
  const create = (id: string, key?: string) => handleOrchRunCreate({
    project_root: root, run_id: id, workflow_id: 'computation', idempotency_key: key,
  });
  const io = { cwd: root, stdout: () => {}, stderr: () => {} };
  const plan = (id: string) => runWorkflowPlanCommand({
    projectRoot: root, recipeId: 'literature_gap_analysis', phase: null,
    inputs: { run_id: id, topic: id, query: id, recids: ['1234', '2345'], analysis_seed: '1234' },
    preferredProviders: [], allowedProviders: [], availableTools: [],
  }, io);
  return { manager, create, plan, root };
}
function controlBytes(manager: StateManager) {
  return [manager.statePath, manager.ledgerPath, manager.planMdPath].map(file =>
    fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
}

describe('project run admission', () => {
  it.each(['running', 'awaiting_approval', 'paused', 'blocked', 'needs_recovery', 'idle'] as const)(
    'preserves an occupied %s run through create and plan calls', async status => {
      const { manager, create, plan, root } = project();
      await create('first', 'original-key');
      const state = manager.readState();
      state.run_status = status;
      if (status === 'awaiting_approval' || status === 'idle') {
        state.approval_seq.A3 = 3;
        state.pending_approval = {
          approval_id: 'A3-0003', category: 'A3', packet_path: 'packet.md',
          requested_at: '2026-01-01T00:00:00Z', plan_step_ids: [], timeout_at: null, on_timeout: 'block',
        };
        fs.writeFileSync(path.join(root, 'packet.md'), 'pending');
      }
      manager.saveState(state);
      const before = controlBytes(manager);
      await expect(create('second')).rejects.toThrow(/run_status|pending approval/);
      await expect(create('second', 'second-key')).rejects.toThrow(/run_status|pending approval/);
      await expect(plan('second')).rejects.toThrow(/run_status|pending approval/);
      await expect(handleOrchRunCreate({ project_root: root, run_id: 'other', workflow_id: 'changed', idempotency_key: 'original-key' }))
        .resolves.toMatchObject({ idempotency_replay: true, run_id: 'first', workflow_id: 'computation', run_status: status });
      expect(controlBytes(manager)).toEqual(before);
      if (state.pending_approval) expect(fs.readFileSync(path.join(root, 'packet.md'), 'utf8')).toBe('pending');
    },
  );

  it.each(['.pause', '.stop'])('honors a live %s when replacing an idle run, even before status catches up', async marker => {
    const { manager, create, plan, root } = project();
    await create('first', 'original-key');
    fs.writeFileSync(path.join(root, marker), 'operator request');
    const before = controlBytes(manager);
    await expect(create('second')).rejects.toThrow(/pause|stop/);
    await expect(plan('second')).rejects.toThrow(/pause|stop/);
    await expect(create('replay', 'original-key')).resolves.toMatchObject({ run_id: 'first', idempotency_replay: true });
    expect(controlBytes(manager)).toEqual(before);
    expect(fs.readFileSync(path.join(root, marker), 'utf8')).toBe('operator request');
  });

  it('preserves project counters but retires run-local facts across terminal switches and late replays', async () => {
    const { manager, create, plan } = project();
    await create('first', 'key-a');
    const prior = manager.readState();
    prior.execution_mode = 'engine';
    prior.run_status = 'completed';
    prior.checkpoints.checkpoint_interval_seconds = 180;
    prior.approval_seq.A3 = 12;
    prior.approval_seq.A5 = 4;
    prior.gate_satisfied.A3 = 'A3-0012';
    prior.approval_history.push({ ts: '2026-01-01T00:00:00Z', approval_id: 'A3-0012', category: 'A3', decision: 'approved', note: '' });
    prior.artifacts.done = 'other';
    manager.saveState(prior);
    await create('second', 'key-b');
    await plan('third');
    const live = manager.readState();
    expect(live).toMatchObject({
      run_id: 'third', execution_mode: 'engine', checkpoints: { checkpoint_interval_seconds: 180 },
      approval_seq: { A3: 12, A5: 4 }, gate_satisfied: {}, approval_history: [], artifacts: {},
    });
    expect(manager.nextApprovalId(live, 'A3')).toBe('A3-0013');
    const before = controlBytes(manager);
    await expect(create('fourth', 'key-a')).resolves.toMatchObject({
      run_id: 'first', run_status: 'completed', workflow_id: 'computation', idempotency_replay: true,
    });
    expect(controlBytes(manager)).toEqual(before);
  });

  it('does not transfer a past workflow id to a computation without a creation key', async () => {
    const { manager, create, plan, root } = project();
    await create('current');
    await plan('review');
    await plan('other');
    const before = controlBytes(manager);
    await expect(create('review')).rejects.toThrow(/already belongs/);
    await expect(plan('review')).rejects.toThrow(/already belongs/);
    const dir = path.join(root, 'artifacts/runs/review');
    createPythonStep(dir, 'entry.py', "open('called', 'w').write('ran')");
    createManifest(dir, {
      schema_version: 1, entry_point: { script: 'entry.py', tool: 'python' },
      steps: [{ id: 'run', tool: 'python', script: 'entry.py' }],
      dependencies: {}, environment: { platform: 'any' },
    });
    for (const dryRun of [true, false]) {
      await expect(runCommand({
        command: 'run', runId: 'review', workflowId: 'computation', projectRoot: root,
        dryRun, manifestPath: null, runDir: null,
      }, { cwd: root, stdout() {}, stderr() {} })).rejects.toThrow(/already belongs/);
    }
    expect(fs.existsSync(path.join(dir, 'computation/called'))).toBe(false);
    expect(controlBytes(manager)).toEqual(before);
  });

  it('checks the original state version before committing a replacement', async () => {
    const { manager, create } = project();
    await create('first');
    const save = StateManager.prototype.saveStateWithLedger;
    const spy = vi.spyOn(StateManager.prototype, 'saveStateWithLedger').mockImplementationOnce(function (this: StateManager, ...args) {
      const live = manager.readState();
      live.run_status = 'running';
      manager.saveState(live);
      return save.call(this, ...args);
    });
    try {
      const before = fs.readFileSync(manager.ledgerPath);
      await expect(create('second')).rejects.toThrow(/stale state/);
      expect(manager.readState()).toMatchObject({ run_id: 'first', run_status: 'running' });
      expect(fs.readFileSync(manager.ledgerPath)).toEqual(before);
    } finally { spy.mockRestore(); }
  });
});

describe('persisted workflow identity', () => {
  it.each([true, false])('refuses wrong run or workflow for finished plans before dispatch or acceptance, dryRun=%s', async dryRun => {
    for (const check of [true, false]) {
      const f = acceptanceFixture('completed');
      f.seedCommittedOutput();
      f.setVerdict('incomplete');
      const deps = { workflowToolCaller: { callTool: f.callTool }, workflowAcceptance: check ? f.deps : { resolveChecks: () => [] } };
      expect(await runCommand(f.input, f.io, deps)).toBe(check ? 1 : 0);
      const before = controlBytes(f.manager);
      f.output.length = 0;
      await expect(runCommand({ ...f.input, runId: 'other', dryRun }, f.io, deps)).rejects.toThrow(/workflow-plan/);
      expect(controlBytes(f.manager)).toEqual(before);
      expect(f.output).toEqual([]);
      expect(f.callTool).not.toHaveBeenCalled();
      expect(f.markerCount()).toBe(check ? 1 : 0);
    }
  });

  it('rechecks identity before replying when the current run changes during acceptance', async () => {
    const f = acceptanceFixture('completed');
    const checks = () => {
      const state = f.manager.readState();
      state.run_id = 'changed';
      state.plan!.run_id = 'changed';
      state.run_status = 'idle';
      f.manager.saveState(state);
      return [];
    };
    await expect(runCommand(f.input, f.io, {
      workflowToolCaller: { callTool: f.callTool }, workflowAcceptance: { resolveChecks: checks },
    })).rejects.toThrow(/workflow-plan/);
    expect(f.output).toEqual([]);
    expect(f.manager.readState()).toMatchObject({ run_id: 'changed', run_status: 'idle' });
    expect(f.callTool).not.toHaveBeenCalled();
  });

  it.each(['run_id', 'workflow_id'])('refuses mismatched saved %s even when CLI matches state', async key => {
    const f = acceptanceFixture('pending');
    const state = f.manager.readState();
    state.plan![key] = 'other';
    f.manager.saveState(state);
    const before = controlBytes(f.manager);
    await expect(runCommand(f.input, f.io, { workflowToolCaller: { callTool: f.callTool } })).rejects.toThrow(/workflow-plan/);
    expect(controlBytes(f.manager)).toEqual(before);
    expect(f.callTool).not.toHaveBeenCalled();
  });
});

describe('workflow output ownership', () => {
  it('keeps unknown and mismatched state outputs historical without interpreting provider URIs', async () => {
    const f = acceptanceFixture();
    const state = f.manager.readState();
    const output = {
      step_id: 'step-1', tool: 'fixture', runtime_status: 'completed' as const,
      artifact_uri: 'provider://records/acceptance-run/artifact/opaque.json',
      additional_artifact_uris: [], summary_text: 'previous topic', reason_code: null, recoverable: false,
      payload: null, payload_truncated: false,
    };
    state.workflow_outputs = {
      missing: output,
      other: { ...output, run_id: 'other', workflow_id: state.workflow_id! },
      wrong: { ...output, run_id: state.run_id!, workflow_id: 'other' },
      current: { ...output, run_id: state.run_id!, workflow_id: state.workflow_id!,
        artifact_uri: 'provider://foreign-name/out', summary_text: 'current topic' },
    };
    for (const [key, value] of Object.entries(state.workflow_outputs)) state.artifacts[key] = value.artifact_uri!;
    f.manager.saveState(state);
    const before = controlBytes(f.manager);
    const view = buildRunStatusView(f.root, state);
    const exported = await handleOrchRunExport({ project_root: f.root, _confirm: true, include_artifacts: true, include_state: true }) as any;
    for (const result of [view, exported]) {
      expect(Object.keys(result.current_run_workflow_outputs)).toEqual(['current']);
      expect(result.current_run_workflow_outputs.current.artifact_uri).toBe('provider://foreign-name/out');
      expect(Object.keys(result.historical_workflow_outputs).sort()).toEqual(['missing', 'other', 'wrong']);
    }
    expect(Object.keys(view.workflow_outputs)).toEqual(['current']);
    expect(view.artifacts).toEqual({ current: 'provider://foreign-name/out' });
    expect(exported.state.workflow_outputs).toEqual(view.workflow_outputs);
    expect(exported.state.artifacts).toEqual(view.artifacts);
    expect(controlBytes(f.manager)).toEqual(before);
  });

  it('exports unbound history by itself and ignores a different workflow in the run ledger', async () => {
    const f = acceptanceFixture();
    const state = f.manager.readState();
    state.workflow_outputs.old = {
      step_id: 'old', tool: 'unbound', runtime_status: 'completed', artifact_uri: 'provider://old/value',
      additional_artifact_uris: [], summary_text: 'previous topic', reason_code: null, recoverable: false,
      payload: { value: 5 }, payload_truncated: false,
    };
    f.manager.saveState(state);
    const exported = await handleOrchRunExport({ project_root: f.root, _confirm: true, include_artifacts: true, include_state: false });
    expect(exported).toMatchObject({
      exported: true, current_run_workflow_outputs: null,
      historical_workflow_outputs: { old: { payload: { value: 5 } } },
    });
    f.manager.appendLedger('workflow_step_completed', {
      run_id: state.run_id, workflow_id: 'other', step_id: 'old',
      details: { artifact_key: 'old', artifact_uri: 'provider://old/value' },
    });
    expect(buildRunStatusView(f.root, state).current_run_workflow_outputs).toBeNull();
  });

  it('isolates a replacement plan before dispatch and after a failed second step', async () => {
    const { manager, root, plan } = project();
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const io = { cwd: root, stdout: () => {}, stderr: () => {} };
    const input = {
      command: 'run' as const, projectRoot: root, workflowId: 'literature_gap_analysis', runId: 'original',
      runDir: null, manifestPath: null, dryRun: false,
    };
    const success = { ok: true, isError: false, rawText: '{"ok":true}', json: { ok: true }, errorCode: null };
    const connections = {
      complete: true, isolated_papers: ['1234', '2345'], internal_edges: [], bridge_papers: [], unknown_papers: [],
      reference_lookups: ['1234', '2345'].map(recid => ({
        recid, status: 'returned', returned_count: 0, unresolved_count: 0, truncated_by_limit: false,
      })),
    };
    const callTool = vi.fn().mockImplementation(async (tool: string) => tool === 'inspire_find_connections'
      ? { ...success, rawText: JSON.stringify(connections), json: connections }
      : success);
    const deps = { workflowToolCaller: { callTool }, workflowAcceptance: { resolveChecks: () => [] } };
    await plan('original');
    expect(await runCommand(input, io, deps)).toBe(0);
    const original = manager.readState();
    expect(Object.keys(original.workflow_outputs).length).toBeGreaterThan(2);
    const first = path.join(root, 'artifacts/runs/original/manifest.json');
    const before = fs.readFileSync(first);
    await plan('replacement');
    expect(manager.readState()).toMatchObject({ artifacts: {}, workflow_outputs: {} });
    expect(buildRunStatusView(root, manager.readState()).current_run_workflow_outputs).toBeNull();
    deps.workflowToolCaller.callTool.mockReset().mockResolvedValueOnce(success).mockResolvedValue({
      ok: false, isError: true, rawText: 'second step failed', json: null, errorCode: 'TOOL_ERROR',
    });
    expect(await runCommand({ ...input, runId: 'replacement' }, io, deps)).toBe(1);
    expect(deps.workflowToolCaller.callTool).toHaveBeenCalledTimes(2);
    const current = manager.readState();
    expect(current.run_status).toBe('failed');
    expect(Object.keys(current.artifacts)).toHaveLength(1);
    expect(Object.keys(current.workflow_outputs)).toHaveLength(2);
    expect(Object.values(current.workflow_outputs).map(item => item.runtime_status).sort()).toEqual(['completed', 'failed']);
    for (const output of Object.values(current.workflow_outputs)) {
      expect(output).toMatchObject({ run_id: 'replacement', workflow_id: 'literature_gap_analysis' });
    }
    const view = buildRunStatusView(root, current);
    const exported = await handleOrchRunExport({ project_root: root, _confirm: true, include_artifacts: true, include_state: false }) as any;
    expect(Object.keys(view.current_run_workflow_outputs!)).toHaveLength(2);
    expect(exported.current_run_workflow_outputs).toEqual(view.current_run_workflow_outputs);
    expect(exported.artifact_runs).toContainEqual(expect.objectContaining({ run_id: 'original' }));
    expect(fs.readFileSync(first)).toEqual(before);
  });

  it('keeps a prior workflow plan out of computation recovery and preserves the original evidence', async () => {
    const f = acceptanceFixture('pending');
    expect(await runCommand(f.input, f.io, { workflowToolCaller: { callTool: f.callTool }, workflowAcceptance: f.deps })).toBe(0);
    const acceptance = path.join(f.root, f.manager.readState().workflow_acceptance!.path);
    const before = fs.readFileSync(acceptance);
    const run = path.join(f.root, 'artifacts/runs/calculation');
    createPythonStep(run, 'scripts/value.py', "from pathlib import Path\nPath('value.txt').write_text('5')\n");
    createManifest(run, { schema_version: 1, entry_point: { tool: 'python', script: 'scripts/value.py' },
      steps: [{ id: 'value', tool: 'python', script: 'scripts/value.py', expected_outputs: ['value.txt'] }],
      environment: { platform: 'any' }, dependencies: {} });
    expect(await runCommand({ ...f.input, runId: 'calculation', workflowId: 'computation' }, f.io)).toBe(0);
    const live = f.manager.readState();
    expect(live.workflow_outputs).toEqual({});
    expect(live.workflow_acceptance).toBeUndefined();
    expect(live.plan).toBeNull();
    const view = buildRunStatusView(f.root, live);
    expect(view.current_run_workflow_outputs).toBeNull();
    expect(view.recovery_context.plan_focus).toBeNull();
    expect(fs.readFileSync(acceptance)).toEqual(before);
  });
});

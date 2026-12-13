import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _setAtomicWriteAuditHook } from '@nullius/shared';
import { runComputationCommand } from '../src/cli-run.js';
import { sha256File } from '../src/computation/io.js';
import { assertComputationStaging } from '../src/computation/staging.js';
import { handleOrchRunApprove, handleOrchRunReject } from '../src/orch-tools/approval.js';
import { handleOrchRunExecuteManifest } from '../src/orch-tools/bridge-tools.js';
import { handleOrchRunCreate } from '../src/orch-tools/create-status-list.js';
import { StateManager } from '../src/state-manager.js';
import { readValidityLedger } from '../src/validity-ledger.js';
import { cleanupRegisteredDirs, createManifest, createPythonStep, makeTmpDir, registerCleanup, writeJson } from './executeManifestTestUtils.js';

afterEach(() => { vi.restoreAllMocks(); cleanupRegisteredDirs(); });

function fixture(runId = 'compute', root?: string) {
  const projectRoot = root ?? fs.realpathSync.native(makeTmpDir());
  if (!root) registerCleanup(projectRoot);
  const manager = new StateManager(projectRoot);
  if (!fs.existsSync(manager.statePath)) manager.saveState(manager.readState());
  const runDir = path.join(projectRoot, 'artifacts/runs', runId);
  const workspace = path.join(runDir, 'computation');
  const file = (name: string) => path.join(workspace, name);
  const read = (name: string) => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  createPythonStep(runDir, 'run.py', "from pathlib import Path\nPath('sum').write_text(str(sum(range(11))))\n");
  const manifest = {
    schema_version: 1, entry_point: { script: 'run.py', tool: 'python' },
    steps: [{ id: 'sum', script: 'run.py', tool: 'python', expected_outputs: ['sum'] }],
    environment: {}, dependencies: {},
  };
  const manifestPath = createManifest(runDir, manifest);
  const cli = (dryRun = false) => runComputationCommand({
    command: 'run', projectRoot, runId, runDir: null, workflowId: 'computation', dryRun, manifestPath: null,
  }, { cwd: projectRoot, stdout() {}, stderr() {} });
  const create = (workflow = 'computation') => handleOrchRunCreate({ project_root: projectRoot, run_id: runId, workflow_id: workflow });
  const direct = (dryRun = false) => handleOrchRunExecuteManifest({
    project_root: projectRoot, run_id: runId, run_dir: runDir, manifest_path: manifestPath, dry_run: dryRun,
  });
  const control = () => [manager.statePath, manager.ledgerPath].map(file => fs.existsSync(file) ? sha256File(file) : null);
  const unstarted = () => {
    for (const name of ['execution_status.json', 'sum', 'called', '../approvals', '../run_origin.json', '../artifacts/computation_result_v1.json']) {
      expect(fs.existsSync(file(name)), name).toBe(false);
    }
  };
  const gate = () => writeJson(manager.policyPath, { require_approval_for: { compute_runs: true } });
  return { projectRoot, runDir, runId, manifestPath, manifest, manager, file, read, cli, create, direct, control, unstarted, gate };
}

describe('computation admission before activating a run', () => {
  for (const reason of ['schema', 'tool', 'entry', 'preflight', 'missing file', 'blocked'] as const) {
    it(`rejects ${reason} in dry and live requests and admits a different run immediately`, async () => {
      const f = fixture();
      const before = f.control();
      const m = f.manifest;
      writeJson(f.manifestPath, {
        schema: {}, tool: { ...m, steps: [{ ...m.steps[0], tool: 'unknown' }] },
        entry: { ...m, entry_point: { ...m.entry_point, args: ['unexpected'] } },
        preflight: { ...m, preflight: ['missing-preflight-program'] },
        'missing file': { ...m, preflight: ['python3', 'missing.py'] },
        blocked: { ...m, preflight: ['chmod', '777', '{entry}'] },
      }[reason]);
      for (const dry of [true, false]) await expect(f.cli(dry)).rejects.toThrow();
      expect(f.control()).toEqual(before);
      f.unstarted();
      const next = fixture('another', f.projectRoot);
      expect(await next.cli()).toBe(0);
      expect(fs.readFileSync(next.file('sum'), 'utf8')).toBe('55');
    });
  }

  it.each(['absent', 'mismatched', 'similar name', 'comment only'])('checks %s package lock evidence before preflight or activation', async kind => {
    const f = fixture();
    fs.writeFileSync(f.file('check.py'), "from pathlib import Path\nPath('called').touch()\n");
    const locks: Record<string, string> = {
      'similar name': 'sympy-extra==1\n',
      'comment only': '# sympy\nother==1  # sympy\n',
    };
    fs.writeFileSync(f.file('requirements.lock'), locks[kind] ?? 'other\n');
    const manifest = {
      ...f.manifest, preflight: ['python3', 'check.py'],
      dependencies: { python_packages: ['sympy'], ...(kind === 'absent' ? {} : { lock_files: ['requirements.lock'] }) },
    };
    writeJson(f.manifestPath, manifest);
    const before = f.control();
    for (const dry of [true, false]) await expect(f.cli(dry)).rejects.toThrow(/lock_files|lock evidence/);
    expect(f.control()).toEqual(before);
    f.unstarted();
    fs.writeFileSync(f.file('requirements.lock'), 'sympy==1.12\n[[deps.Example]]\n');
    writeJson(f.manifestPath, { ...manifest, dependencies: {
      python_packages: ['sympy>=1.10'], julia_packages: ['Example'], lock_files: ['requirements.lock'],
    } });
    expect(await f.cli(true)).toBe(0);
    f.unstarted();
    expect(await f.cli()).toBe(0);
    expect(fs.existsSync(f.file('called'))).toBe(true);
  });

  it.each([
    { lock_files: ['./logs/requirements.lock'] }, { data_files: ['logs/in'] }, { data_files: ['execution_status.json'] },
  ])('refuses inputs excluded from workspace snapshots before dispatch: %j', async dependencies => {
    const f = fixture();
    writeJson(f.manifestPath, { ...f.manifest, dependencies });
    const before = f.control();
    for (const dry of [true, false]) await expect(f.cli(dry)).rejects.toThrow(/runtime-owned path/);
    expect(f.control()).toEqual(before);
    f.unstarted();
  });

  it.each(['logs', 'logs/sum', '../artifacts', '../approvals'])('refuses a non-directory at %s before admission', async name => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.file(name)), { recursive: true });
    fs.writeFileSync(f.file(name), 'existing');
    const before = f.control();
    await expect(f.cli(true)).rejects.toThrow(/directory/);
    await expect(f.cli()).rejects.toThrow(/directory|terminal result artifact is unreadable/);
    expect(f.control()).toEqual(before);
    expect(fs.readFileSync(f.file(name), 'utf8')).toBe('existing');
    expect(fs.existsSync(f.file('execution_status.json'))).toBe(false);
  });

  it('keeps the slot free when the manifest changes during start commit', async () => {
    const f = fixture();
    const before = f.control();
    let changed = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (!changed && event.kind === 'rename' && /^state\.json\.[^.]+\.next$/.test(path.basename(event.to))) {
        changed = true;
        fs.appendFileSync(f.manifestPath, ' ');
      }
    });
    try { await expect(f.cli()).rejects.toThrow(/changed/); } finally { restore(); }
    expect(changed).toBe(true);
    expect(f.control()).toEqual(before);
    f.unstarted();
    expect(await f.cli()).toBe(0);
  });

  it('never writes an approval packet through a request directory linked into history', async () => {
    const f = fixture();
    f.gate();
    const history = path.join(f.projectRoot, 'team/runs/old/approvals/A3-0001');
    fs.mkdirSync(history, { recursive: true });
    fs.mkdirSync(path.join(f.runDir, 'approvals'));
    fs.symlinkSync(history, path.join(f.runDir, 'approvals/A3-0001'));
    const file = path.join(history, 'packet.md');
    fs.writeFileSync(file, 'existing approval');
    const before = f.control();
    for (const dry of [true, false]) await expect(f.cli(dry)).rejects.toThrow(/symlink|link|approval artifact/i);
    expect(f.control()).toEqual(before);
    expect(fs.readdirSync(history)).toEqual(['packet.md']);
    expect(fs.readFileSync(file, 'utf8')).toBe('existing approval');
  });

  it('rejects invalid admission before approval and permits a corrected original id', async () => {
    const f = fixture();
    f.gate();
    const before = f.control();
    writeJson(f.manifestPath, {});
    await expect(f.cli()).rejects.toThrow(/manifest/);
    expect(f.control()).toEqual(before);
    f.unstarted();
    writeJson(f.manifestPath, f.manifest);
    expect(await f.cli()).toBe(0);
    expect(f.manager.readState()).toMatchObject({ run_status: 'awaiting_approval', pending_approval: { approval_id: 'A3-0001' } });
  });
});

describe('direct manifest without planning', () => {
  for (const policy of [false, true]) it(`activates exactly the idle computation with compute_runs=${policy}`, async () => {
    const f = fixture();
    await f.create();
    if (policy) f.gate();
    const before = f.control();
    expect((await f.direct(true)).status).toBe('dry_run');
    expect(f.control()).toEqual(before);
    f.unstarted();
    const result = await f.direct();
    expect(result.status).toBe(policy ? 'requires_approval' : 'completed');
    expect(f.manager.readState().run_status).toBe(policy ? 'awaiting_approval' : 'completed');
    if (policy) {
      expect(fs.existsSync(f.file('execution_status.json'))).toBe(false);
      expect(fs.existsSync(f.file('sum'))).toBe(false);
    } else {
      expect(f.read('execution_status.json').status).toBe('completed');
      expect(f.read('../artifacts/computation_result_v1.json').execution_status).toBe('completed');
      expect(fs.readFileSync(f.file('sum'), 'utf8')).toBe('55');
    }
  });

  it('binds a current idle run without a workflow only at real execution', async () => {
    const f = fixture();
    await handleOrchRunCreate({ project_root: f.projectRoot, run_id: f.runId });
    expect((await f.direct(true)).status).toBe('dry_run');
    expect(f.manager.readState().workflow_id).toBeNull();
    expect((await f.direct()).status).toBe('completed');
    expect(f.manager.readState().workflow_id).toBe('computation');
  });

  it('preserves a different historical workflow on both native entrances and previews', async () => {
    const f = fixture();
    await f.create('discovery');
    await fixture('elsewhere', f.projectRoot).create();
    const before = f.control();
    for (const enter of [f.cli, f.direct]) {
      for (const dry of [true, false]) await expect(enter(dry)).rejects.toThrow(/belongs to workflow/);
    }
    expect(f.control()).toEqual(before);
    f.unstarted();
  });

  for (const mode of ['workflow', 'id', 'paused', 'blocked', 'needs_recovery', 'rejected', 'active-other'] as const) {
    it(`preserves ownership and refuses dispatch for ${mode}`, async () => {
      const f = fixture();
      await f.create(mode === 'workflow' ? 'discovery' : 'computation');
      const state = f.manager.readState();
      if (mode === 'id' || mode === 'active-other') state.run_id = 'other';
      if (mode === 'active-other') state.run_status = 'running';
      if (mode !== 'workflow' && mode !== 'id' && mode !== 'active-other') state.run_status = mode;
      f.manager.saveState(state);
      const before = f.control();
      await expect(f.direct()).rejects.toThrow();
      if (mode === 'active-other') await expect(f.cli()).rejects.toThrow();
      expect(f.control()).toEqual(before);
      f.unstarted();
    });
  }
});

describe('preflight file binding', () => {
  for (const changed of ['check.py', 'data.txt', 'run.py', 'none', 'during publication'] as const) {
    it(`binds a direct script and declared data before the first child, changing ${changed}`, async () => {
      const f = fixture();
      f.manager.createRun(f.manager.readState(), f.runId, 'computation');
      f.gate();
      const script = "from pathlib import Path\nPath('called').open('a').write('p')\n";
      fs.writeFileSync(f.file('check.py'), script);
      fs.writeFileSync(f.file('data.txt'), 'rows');
      writeJson(f.manifestPath, { ...f.manifest, preflight: ['python3', 'check.py', '--input=data.txt'], dependencies: { data_files: ['data.txt'] } });
      const request = await f.direct();
      if (request.status !== 'requires_approval') throw new Error('missing A3');
      const packet = JSON.parse(fs.readFileSync(path.join(f.projectRoot, request.packet_json_path), 'utf8'));
      const { preflight, inputs } = packet.execution_binding.content;
      await handleOrchRunApprove({ project_root: f.projectRoot, approval_id: request.approval_id, approval_packet_sha256: request.approval_packet_sha256 });
      if (changed !== 'none' && changed !== 'during publication') fs.appendFileSync(f.file(changed), '\n# updated\n');
      let injected = false;
      const restore = _setAtomicWriteAuditHook(event => {
        if (changed === 'during publication' && !injected && event.kind === 'rename' && event.to === f.file('execution_status.json')
          && f.read('execution_status.json').active_child?.kind === 'preflight') {
          injected = true;
          fs.appendFileSync(f.file('check.py'), '# replaced\n');
        }
      });
      let retried;
      try { retried = await f.direct(); } finally { restore(); }
      if (changed === 'none') {
        expect(retried.status).toBe('completed');
        expect(fs.readFileSync(f.file('called'), 'utf8')).toBe('p');
      } else {
        expect(retried).toMatchObject({ status: 'requires_approval', approval_id: 'A3-0002' });
        if (retried.status === 'requires_approval') expect(retried.approval_packet_sha256).not.toBe(request.approval_packet_sha256);
        expect(injected).toBe(changed === 'during publication');
        expect(fs.existsSync(f.file('called'))).toBe(false);
        expect(fs.existsSync(f.file('sum'))).toBe(false);
      }
      expect(preflight.inputs).toEqual(expect.arrayContaining([expect.objectContaining({ path: f.file('check.py'), sha256: createHash('sha256').update(script).digest('hex') })]));
      expect(inputs).toEqual(expect.arrayContaining([expect.objectContaining({ path: f.file('data.txt'), sha256: createHash('sha256').update('rows').digest('hex') })]));
    });
  }
});

describe('preflight refusal', () => {
  it('preserves a spawn failure without creating a production outcome', async () => {
    const f = fixture();
    const executable = f.file('unavailable-runtime');
    fs.writeFileSync(executable, '#!/absent-fixture-interpreter\n', { mode: 0o755 });
    writeJson(f.manifestPath, { ...f.manifest, preflight: [executable] });
    await expect(f.cli()).rejects.toThrow(/preflight refused.*spawn-error/);
    expect(f.manager.readState().run_status).toBe('failed');
    const status = f.read('execution_status.json');
    expect(status.preflight_failure).toMatchObject({ exit_code: null, error: expect.stringMatching(/ENOENT/) });
    expect(f.read(status.preflight_failure.log_dir + '/meta.json').exit_code).toBeNull();
    expect(fs.existsSync(f.file('../artifacts/computation_result_v1.json'))).toBe(false);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
  });

  it('preserves a concurrent pause when the preflight child exits unsuccessfully', async () => {
    const f = fixture();
    const pause = path.join(f.projectRoot, '.pause');
    writeJson(f.manifestPath, { ...f.manifest, preflight: ['python3', '-c', `open(${JSON.stringify(pause)}, 'w').close(); raise SystemExit(1)`] });
    expect(await f.cli()).toBe(0);
    expect(f.manager.readState().run_status).toBe('paused');
    expect(f.read('execution_status.json')).toMatchObject({ status: 'paused', active_child: null });
    expect(fs.existsSync(pause)).toBe(true);
    expect(fs.existsSync(f.file('sum'))).toBe(false);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
  });

  it('rejects a stale declared external dependency before any preflight child', async () => {
    const f = fixture();
    const external = path.join(f.projectRoot, 'input.txt');
    fs.writeFileSync(external, 'data');
    writeJson(f.manifestPath, {
      ...f.manifest, preflight: ['python3', '-c', "open('called', 'w').close()"],
      dependencies: { external_dependency_refs: [{ path: external, sha256: '0'.repeat(64) }] },
    });
    const before = f.control();
    await expect(f.cli()).rejects.toThrow(/external/i);
    expect(f.control()).toEqual(before);
    f.unstarted();
  });

  it('rejects a missing preflight script during the last preflight dispatch check', async () => {
    const f = fixture();
    writeJson(f.manifestPath, { ...f.manifest, preflight: ['python3', 'check.py'] });
    fs.writeFileSync(f.file('check.py'), "open('called', 'w').close()");
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'rename' && event.to === f.file('execution_status.json')
        && f.read('execution_status.json').active_child?.kind === 'preflight') fs.unlinkSync(f.file('check.py'));
    });
    try { expect(await f.cli()).toBe(1); } finally { restore(); }
    expect(f.manager.readState().run_status).toBe('failed');
    expect(f.read('execution_status.json')).toMatchObject({ status: 'failed', active_child: null });
    expect(fs.existsSync(f.file('called'))).toBe(false);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
  });

  it('does not stamp or publish when preflight changes its own inputs', async () => {
    const f = fixture();
    writeJson(f.manifestPath, { ...f.manifest, preflight: ['python3', 'check.py'] });
    fs.writeFileSync(f.file('check.py'), "open('check.py', 'w').write('pass')");
    expect(await f.cli()).toBe(1);
    expect(f.manager.readState().run_status).toBe('failed');
    expect(fs.existsSync(f.file('../artifacts/computation_result_v1.json'))).toBe(false);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
  });

  it('does not publish or suggest reusing an expired preflight budget', async () => {
    const f = fixture();
    writeJson(f.manifestPath, { ...f.manifest, computation_budget: { max_runtime_minutes: 0 }, preflight: ['python3', '-c', 'pass'] });
    expect(await f.cli()).toBe(1);
    const current = f.manager.readState();
    expect(current.run_status).toBe('failed');
    expect(current.notes).toMatch(/deadline.*fresh run/);
    expect(current.notes).not.toMatch(/before retrying/);
    expect(fs.existsSync(f.file('../artifacts/computation_result_v1.json'))).toBe(false);
    await expect(f.cli()).rejects.toThrow(/deadline/);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
  });

  it.each(['approve', 'reject', 'switch'])('preserves a corrected preflight while pausing a second request (%s)', async decision => {
    const f = fixture();
    f.gate();
    writeJson(f.manifestPath, { ...f.manifest, preflight: ['python3', 'check.py'] });
    fs.writeFileSync(f.file('check.py'), 'raise SystemExit(1)');
    await f.create();
    const first = await f.direct();
    if (first.status !== 'requires_approval') throw new Error('missing gate');
    await handleOrchRunApprove({ project_root: f.projectRoot, approval_id: first.approval_id, approval_packet_sha256: first.approval_packet_sha256 });
    await expect(f.cli()).rejects.toThrow(/preflight refused/);
    const before = f.control();
    writeJson(f.manager.policyPath, { require_approval_for: { compute_runs: false } });
    await expect(f.cli()).rejects.toThrow(/origin binding/);
    expect(f.control()).toEqual(before);
    fs.writeFileSync(f.file('check.py'), 'pass');
    if (decision === 'switch') {
      await handleOrchRunCreate({ project_root: f.projectRoot, run_id: 'another', workflow_id: 'computation' });
      const switched = f.control();
      await expect(f.cli()).rejects.toThrow(/prior approval history/);
      expect(f.control()).toEqual(switched);
      expect(fs.existsSync(f.file('sum'))).toBe(false);
      return;
    }
    expect(await f.direct()).toMatchObject({ status: 'requires_approval', approval_id: 'A3-0002' });
    const state = f.manager.readState();
    expect(state.approval_history).toContainEqual(expect.objectContaining({ approval_id: first.approval_id, decision: 'approved' }));
    expect(fs.existsSync(f.file('sum'))).toBe(false);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
    const pending = state.pending_approval!;
    f.manager.pauseRun(state);
    f.manager.resumeRun(f.manager.readState());
    expect(f.manager.readState()).toMatchObject({ run_status: 'awaiting_approval', pending_approval: pending });
    expect(fs.existsSync(f.file('sum'))).toBe(false);
    if (decision === 'approve') {
      await handleOrchRunApprove({ project_root: f.projectRoot, approval_id: pending.approval_id, approval_packet_sha256: pending.packet_sha256! });
      expect(await f.direct()).toMatchObject({ status: 'completed' });
      expect(fs.readFileSync(f.file('sum'), 'utf8')).toBe('55');
    } else {
      expect(await handleOrchRunReject({
        project_root: f.projectRoot, approval_id: pending.approval_id, _confirm: true,
      })).toMatchObject({ run_status: 'rejected' });
      expect(f.manager.readState().run_status).toBe('rejected');
      expect(f.manager.checkStopPause()).toBeNull();
      await expect(f.direct()).rejects.toThrow();
      expect(fs.existsSync(f.file('sum'))).toBe(false);
      await handleOrchRunCreate({ project_root: f.projectRoot, run_id: 'another', workflow_id: 'computation' });
      expect(f.manager.readState().run_id).toBe('another');
    }
  });

  for (const retry of ['same', 'other'] as const) it(`closes both states without publishing and allows an explicit ${retry} run`, async () => {
    const f = fixture();
    writeJson(f.manifestPath, { ...f.manifest, preflight: ['python3', 'check.py'] });
    fs.writeFileSync(f.file('check.py'), 'raise SystemExit(1)\n');
    await expect(f.cli()).rejects.toThrow(/preflight refused/);
    expect(f.manager.readState()).toMatchObject({ run_status: 'failed', notes: expect.stringMatching(/preflight/) });
    expect(f.read('execution_status.json')).toMatchObject({ status: 'failed', active_child: null, preflight_failure: { exit_code: 1 } });
    const log = f.read('execution_status.json').preflight_failure.log_dir + '/meta.json';
    expect(f.read(log).exit_code).toBe(1);
    expect(fs.existsSync(f.file('sum'))).toBe(false);
    expect(fs.existsSync(f.file('../run_origin.json'))).toBe(false);
    expect(fs.existsSync(f.file('../artifacts/computation_result_v1.json'))).toBe(false);
    expect(readValidityLedger(f.projectRoot).exists).toBe(false);
    expect(() => assertComputationStaging(f.runDir)).not.toThrow();
    fs.writeFileSync(f.file('check.py'), 'pass\n');
    const next = retry === 'same' ? f : fixture('replacement', f.projectRoot);
    expect(await next.cli()).toBe(0);
    expect(f.read(log).exit_code).toBe(1);
    expect(fs.readFileSync(next.file('sum'), 'utf8')).toBe('55');
  });
});

import { executionHistoryView } from '../src/computation/execution-history.js';
import { _setAtomicWriteAuditHook } from '@nullius/shared';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactRefV1, ComputationResultV1 } from '@nullius/shared';
import { runComputationCommand } from '../src/cli-run.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { setCurrentResult, validateResultRegistry } from '../src/result-registry.js';
import { gradeExistingStamp, openRetryAttempt } from '../src/run-stamp.js';
import { StateManager } from '../src/state-manager.js';
import { readValidityLedger } from '../src/validity-ledger.js';
import { cleanupRegisteredDirs, createManifest, createPythonStep, initRunState, makeTmpDir, registerCleanup } from './executeManifestTestUtils.js';

afterEach(cleanupRegisteredDirs);

function fixture(options: { preflight?: boolean; first?: string; second?: string; feedback?: boolean } = {}) {
  const projectRoot = makeTmpDir();
  registerCleanup(projectRoot);
  const runId = 'outcome';
  const runDir = path.join(projectRoot, 'artifacts/runs', runId);
  const workspace = path.join(runDir, 'computation');
  const first = options.first ?? "Path('outputs/value.txt').write_text('13')";
  const second = options.second ?? "Path('outputs/square.txt').write_text(str(int(Path('outputs/value.txt').read_text())**2))";
  const script = (body: string) => "from pathlib import Path\nPath('outputs').mkdir(exist_ok=True)\n" + body + '\n';
  createPythonStep(runDir, 'first.py', script(first));
  createPythonStep(runDir, 'second.py', script(second));
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'first.py', tool: 'python' },
    ...(options.preflight ? { preflight: ['python3', '-c', "open('dispatches', 'a').write('p')"] } : {}),
    steps: [
      { id: 'first', tool: 'python', script: 'first.py', expected_outputs: ['outputs/value.txt', ...(options.feedback ? ['outputs/research_feedback.json'] : [])] },
      { id: 'second', tool: 'python', script: 'second.py', expected_outputs: ['outputs/square.txt'], depends_on: ['first'] },
    ],
    environment: { platform: 'any' }, dependencies: {},
  });
  const manager = initRunState(projectRoot, runId);
  const input = { projectRoot, runId, runDir, manifestPath };
  const cli = (id = runId) => runComputationCommand({
    command: 'run', projectRoot, runId: id, runDir: null, workflowId: null, dryRun: false, manifestPath: null,
  }, { cwd: projectRoot, stdout() {}, stderr() {} });
  const resultPath = path.join(runDir, 'artifacts/computation_result_v1.json');
  const statusPath = path.join(workspace, 'execution_status.json');
  return { input, workspace, manager, cli, resultPath, statusPath };
}

function digests(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (name.split(path.sep)[0] === '.git') continue;
    const file = path.join(root, name);
    if (fs.lstatSync(file).isFile()) files[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  return files;
}

function initRepository(root: string): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture');
}

describe('native computation re-entry', () => {
  it('an interrupted failed result publication cannot seed recommendations or leave a terminal event', async () => {
    const f = fixture({ first: 'raise SystemExit(7)' });
    let hit = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (!hit && event.kind === 'open' && event.path.startsWith(f.resultPath + '.tmp.')) {
        hit = true;
        throw new Error('interrupted receipt');
      }
    });
    try {
      await expect(executeComputationManifest(f.input)).rejects.toThrow(/interrupted receipt/);
    } finally { restore(); }
    expect(hit).toBe(true);
    expect(fs.existsSync(f.resultPath)).toBe(false);
    expect(fs.readFileSync(f.manager.ledgerPath, 'utf8')).not.toContain('execution_failed');
    expect(executionHistoryView(f.input.projectRoot).failed_executions).toBe(0);
  });
  for (const surface of ['cli', 'direct'] as const) {
    for (const witness of ['registered', 'no git', 'removed status', 'truncated result', 'status only', 'orchestrator only'] as const) {
      it(`protects ${witness} on the ${surface} surface before reset, approval or preflight`, async () => {
        const f = fixture({ preflight: true });
        const { runId, projectRoot } = f.input;
        if (witness === 'registered' || witness === 'no git') {
          fs.writeFileSync(path.join(projectRoot, 'project_index.md'), [
            '<!-- RESULT_REGISTRY_START -->',
            '| Result ID | Description & artifact | Artifact SHA-256 | Current run | Supersedes | Superseded by |',
            '|---|---|---|---|---|---|',
            '<!-- RESULT_REGISTRY_END -->', '',
          ].join('\n'));
          if (witness === 'registered') {
            // Deliberately keep the registry and dispatch witness outside
            // the tracked code. Assert the grade rather than assuming it.
            fs.writeFileSync(path.join(projectRoot, '.gitignore'), '/project_index.md\n/artifacts/runs/*/computation/dispatches\n');
            initRepository(projectRoot);
          }
        }
        expect((await executeComputationManifest(f.input)).status).toBe('completed');
        const register = () => setCurrentResult(projectRoot, {
          runId, resultId: 'square', artifactRelPath: 'artifacts/runs/outcome/computation/outputs/square.txt',
        });
        if (witness === 'registered') {
          register();
          expect(validateResultRegistry(projectRoot).issues).toEqual([]);
          const origin = readValidityLedger(projectRoot).runs.get(runId)!.origin;
          expect(gradeExistingStamp(projectRoot, runId, origin).grade).toBe('same_tree');
        }
        if (witness === 'no git') {
          const { row } = register();
          expect(row.effective_commit).toBeNull();
          expect(row.origin_event_id).toBe(readValidityLedger(projectRoot).runs.get(runId)!.origin!.event_id);
          expect(row.checked_workspace_inputs).toBe(true);
          expect(validateResultRegistry(projectRoot).issues).toEqual([]);
        }
        if (witness === 'removed status' || witness === 'orchestrator only') fs.unlinkSync(f.statusPath);
        if (witness === 'status only' || witness === 'orchestrator only') fs.unlinkSync(f.resultPath);
        if (witness === 'truncated result') {
          fs.unlinkSync(f.statusPath);
          fs.writeFileSync(f.resultPath, '{"execution_status":');
        }
        if (witness === 'removed status') {
          fs.writeFileSync(f.manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }));
        }
        const before = digests(projectRoot);
        const error = witness === 'truncated result' ? /unreadable/ : /COMPLETED/;
        await expect(surface === 'cli' ? f.cli() : executeComputationManifest(f.input)).rejects.toThrow(error);
        expect(digests(projectRoot)).toEqual(before);
        expect(fs.readFileSync(path.join(f.workspace, 'dispatches'), 'utf8')).toBe('p');
        expect((await executeComputationManifest({ ...f.input, dryRun: true })).status).toBe('dry_run');
        expect(digests(projectRoot)).toEqual(before);
      });
    }
  }

  it('allows a fresh run id while preserving the first execution', async () => {
    const f = fixture();
    const fresh = path.join(f.input.projectRoot, 'artifacts/runs/fresh');
    initRepository(f.input.projectRoot);
    fs.cpSync(f.workspace, path.join(fresh, 'computation'), { recursive: true });
    expect(await f.cli()).toBe(0);
    const before = digests(f.input.runDir);
    expect(await f.cli('fresh')).toBe(0);
    expect(digests(f.input.runDir)).toEqual(before);
    expect(fs.readFileSync(path.join(fresh, 'computation/outputs/square.txt'), 'utf8')).toBe('169');
    // The ledger retains the original completion after a different run
    // becomes active, even if both local receipts have since disappeared.
    fs.unlinkSync(f.statusPath);
    fs.unlinkSync(f.resultPath);
    const afterLoss = digests(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/ledger records a COMPLETED/);
    expect(openRetryAttempt(f.input.projectRoot, f.input.runDir, { reason: 'declared stall' }))
      .toMatchObject({ kind: 'rejected', message: expect.stringMatching(/ledger records a COMPLETED/) });
    expect(digests(f.input.projectRoot)).toEqual(afterLoss);
  });

  it('checks a concurrent completion again under native execution ownership', async () => {
    const f = fixture({ preflight: true });
    const read = StateManager.prototype.readState;
    const firstRead = vi.spyOn(StateManager.prototype, 'readState').mockImplementationOnce(function (this: StateManager) {
      const oldState = read.call(this);
      fs.mkdirSync(path.dirname(f.resultPath), { recursive: true });
      fs.writeFileSync(f.resultPath, '{"execution_status":"completed"}');
      return oldState;
    });
    const start = vi.fn();
    try {
      await expect(executeComputationManifest(f.input, start)).rejects.toThrow(/terminal result artifact records a COMPLETED/);
    } finally {
      firstRead.mockRestore();
    }
    expect(start).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(f.workspace, 'dispatches'))).toBe(false);
    expect(fs.existsSync(f.statusPath)).toBe(false);
    expect(fs.readFileSync(f.resultPath, 'utf8')).toBe('{"execution_status":"completed"}');
  });

  it('refuses another writer before preflight or A3 and leaves the owner lock intact', async () => {
    const f = fixture({ preflight: true });
    const lock = path.join(f.input.projectRoot, '.nullius/native-execution.lock');
    fs.writeFileSync(lock, 'another writer');
    fs.writeFileSync(f.manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }));
    const before = digests(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/execution is locked/);
    await expect(executeComputationManifest(f.input)).rejects.toThrow(/execution is locked/);
    expect(digests(f.input.projectRoot)).toEqual(before);
  });

  it('returns an expired failure through the CLI without resetting the run or minting an approval', async () => {
    const f = fixture({ first: 'raise SystemExit(7)' });
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.computation_budget = { max_runtime_minutes: 5 };
    fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
    expect(await f.cli()).toBe(1);
    const deadline = JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).deadline_at;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(deadline) + 1000);
    fs.writeFileSync(f.manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }));
    const before = digests(f.input.projectRoot);
    try {
      expect(await f.cli()).toBe(1);
      expect(digests(f.input.projectRoot)).toEqual(before);
    } finally {
      clock.mockRestore();
    }
  });

  it('restores a pending retry after an ordinary production failure without dispatch', async () => {
    const f = fixture({ first: 'raise SystemExit(7)' });
    initRepository(f.input.projectRoot);
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    const before = digests(f.input.runDir);
    fs.writeFileSync(f.manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }));
    const request = await executeComputationManifest(f.input);
    if (request.status !== 'requires_approval') throw new Error('expected retry approval');
    f.manager.pauseRun(f.manager.readState());
    f.manager.resumeRun(f.manager.readState());
    expect(f.manager.readState()).toMatchObject({
      run_status: 'awaiting_approval', pending_approval: { approval_id: request.approval_id },
    });
    const after = digests(f.input.runDir);
    for (const [file, hash] of Object.entries(before)) expect(after[file], file).toEqual(hash);
  });

  it('keeps the prior failed receipt when retrying an unchanged tree', async () => {
    const f = fixture({ first: "Path('outputs/value.txt').write_text('13')\nraise SystemExit(7)" });
    const { runDir, projectRoot } = f.input;
    initRepository(projectRoot);
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    const old = fs.readFileSync(f.resultPath);
    const attempt = await executeComputationManifest(f.input);
    expect(attempt).toMatchObject({ status: 'failed', origin_stamp: { status: 'retried', opened_ordinal: 2 } });
    expect(fs.readFileSync(path.join(runDir, 'attempts/attempt-1/artifacts/computation_result_v1.json'))).toEqual(old);
    if (attempt.status === 'failed') expect(attempt.errors.join(' ')).toContain('code 7');
  });

  it('retains the failed production attempt when a retry stops at preflight', async () => {
    const f = fixture({ first: 'raise SystemExit(7)' });
    const { runId, projectRoot, runDir, manifestPath } = f.input;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.preflight = ['python3', 'check.py'];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    createPythonStep(runDir, 'check.py', 'pass');
    initRepository(projectRoot);
    expect(await f.cli()).toBe(1);
    const old = fs.readFileSync(f.resultPath);
    const oldStatus = fs.readFileSync(f.statusPath);
    createPythonStep(runDir, 'check.py', 'raise SystemExit(1)');
    await expect(f.cli()).rejects.toThrow(/preflight refused/);
    expect(f.manager.readState()).toMatchObject({ run_status: 'failed', notes: expect.stringMatching(/fresh run/) });
    expect(f.manager.readState().notes).not.toMatch(/before retrying/);
    const archive = path.join(runDir, 'attempts/attempt-1');
    expect(fs.readFileSync(path.join(archive, 'artifacts/computation_result_v1.json'))).toEqual(old);
    expect(fs.readFileSync(path.join(archive, 'computation/execution_status.json'))).toEqual(oldStatus);
    expect(fs.existsSync(f.resultPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).steps.every((step: { status: string }) => step.status === 'pending')).toBe(true);
    const before = digests(projectRoot);
    await expect(f.cli()).rejects.toThrow(/fresh run/);
    expect(digests(projectRoot)).toEqual(before);
    expect(readValidityLedger(projectRoot).events.filter(e => e.event === 'attempt' && e.run_id === runId)).toHaveLength(1);
  });

  it('isolates a failed attempt before a retry with preflight and keeps exactly one retry event', async () => {
    const f = fixture({ preflight: true, first: 'raise SystemExit(7)' });
    const { runId, projectRoot, runDir } = f.input;
    initRepository(projectRoot);
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    const old = fs.readFileSync(f.resultPath);
    createPythonStep(runDir, 'first.py', "from pathlib import Path\nPath('outputs').mkdir(exist_ok=True)\nPath('outputs/value.txt').write_text('13')\n");
    const attempt = await executeComputationManifest(f.input);
    expect(attempt.status).toBe('completed');
    expect(attempt).toMatchObject({ origin_stamp: { status: 'retried', opened_ordinal: 2 } });
    const events = readValidityLedger(projectRoot).events.filter(e => e.event === 'attempt' && e.run_id === runId);
    expect(events).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).origin_event_id).toBe(events[0]!.event_id);
    expect(fs.readFileSync(path.join(runDir, 'attempts/attempt-1/artifacts/computation_result_v1.json'))).toEqual(old);
    const before = digests(projectRoot);
    await expect(executeComputationManifest(f.input)).rejects.toThrow(/COMPLETED/);
    expect(digests(projectRoot)).toEqual(before);
  });
});

function checkOutputs(f: ReturnType<typeof fixture>, names: string[]) {
  const result: ComputationResultV1 = JSON.parse(fs.readFileSync(f.resultPath, 'utf8'));
  const subject = JSON.parse(fs.readFileSync(path.join(f.input.runDir, 'artifacts/verification_subject_computation_result_v1.json'), 'utf8'));
  const structured = (refs: ArtifactRefV1[]) => refs.filter(ref => ref.kind === 'structured_result')
    .map(ref => path.basename(decodeURIComponent(ref.uri))).sort();
  expect(structured(result.produced_artifact_refs)).toEqual(names.toSorted());
  expect(structured(subject.source_refs)).toEqual(names.toSorted());
  expect(result.produced_artifact_refs.some(ref => ref.kind === 'execution_log')).toBe(true);
  expect(result.feedback_lowering).toBeNull();
  expect(result.next_actions).toEqual([]);
}

describe('per-step native result evidence', () => {
  it('publishes 13 and 169 on a complete run', async () => {
    const f = fixture();
    expect((await executeComputationManifest(f.input)).status).toBe('completed');
    checkOutputs(f, ['value.txt', 'square.txt']);
    expect(fs.readFileSync(path.join(f.workspace, 'outputs/square.txt'), 'utf8')).toBe('169');
  });

  it('records a terminal failure when a later successful step replaces an earlier post snapshot', async () => {
    const f = fixture({
      second: "Path('outputs/square.txt').write_text('169')\nPath('logs/first/post_snapshot_v1.json').write_text('{}')",
    });
    const result = await executeComputationManifest(f.input);
    expect(result.status).toBe('failed');
    expect(f.manager.readState().run_status).toBe('failed');
    expect(JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).status).toBe('failed');
    expect(JSON.parse(fs.readFileSync(f.resultPath, 'utf8')).execution_status).toBe('failed');
    checkOutputs(f, ['square.txt']);
  });

  it('keeps the first step but excludes a pre-existing second output and never authorizes failed scientific feedback', async () => {
    const f = fixture({ feedback: true, first: "Path('outputs/value.txt').write_text('13')\nPath('outputs/research_feedback.json').write_text('{\"feedback_signal\":\"success\"}')" });
    const file = path.join(f.workspace, 'outputs/square.txt');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '71');
    const result = await executeComputationManifest(f.input);
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.errors.join(' ')).toContain('existed before spawn');
    expect(fs.readFileSync(file, 'utf8')).toBe('71');
    checkOutputs(f, ['value.txt', 'research_feedback.json']);
  });

  it('keeps failed and unexecuted files in place, outside the result and verification references', async () => {
    const f = fixture({ first: "Path('outputs/value.txt').write_text('13')\nPath('outputs/square.txt').write_text('71')\nraise SystemExit(7)" });
    const result = await executeComputationManifest(f.input);
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.errors.join(' ')).toContain('code 7');
    expect(fs.readFileSync(path.join(f.workspace, 'outputs/value.txt'), 'utf8')).toBe('13');
    expect(fs.readFileSync(path.join(f.workspace, 'outputs/square.txt'), 'utf8')).toBe('71');
    checkOutputs(f, []);
  });

  it('checks sibling outputs separately and never sweeps unrelated log files into the receipt', async () => {
    const f = fixture({
      feedback: true,
      first: "Path('outputs/value.txt').write_text('13')\nPath('outputs/research_feedback.json').write_text('{}')",
      second: "Path('outputs/value.txt').write_text('61')\nraise SystemExit(7)",
    });
    fs.mkdirSync(path.join(f.workspace, 'logs'));
    fs.writeFileSync(path.join(f.workspace, 'logs/old.txt'), '71');
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    checkOutputs(f, ['research_feedback.json']);
    const result: ComputationResultV1 = JSON.parse(fs.readFileSync(f.resultPath, 'utf8'));
    expect(result.produced_artifact_refs.some(ref => ref.uri.includes('old.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(f.workspace, 'logs/old.txt'), 'utf8')).toBe('71');
  });

  for (const action of [
    "Path('outputs/value.txt').write_text('61')",
    "Path('logs/first/post_snapshot_v1.json').unlink()",
    "Path('logs/first/post_snapshot_v1.json').write_text('{}')",
  ]) it(`withholds the first output after a later step runs ${action}`, async () => {
    const f = fixture({ second: action + '\nraise SystemExit(7)' });
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    checkOutputs(f, []);
  });
});

describe('retry input ownership', () => {
  function custom(maxAttempts: number) {
    const f = fixture({ first: 'raise SystemExit(7)' });
    const { projectRoot } = f.input;
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.max_attempts = maxAttempts;
    manifest.entry_point.args = manifest.steps[0].args = ['arg.txt'];
    manifest.steps[1].args = ['outputs/value.txt'];
    manifest.dependencies = { data_files: ['data.txt'], lock_files: ['dep.lock'] };
    for (const file of ['arg.txt', 'data.txt', 'dep.lock']) fs.writeFileSync(path.join(f.workspace, file), file);
    fs.unlinkSync(f.input.manifestPath);
    f.input.manifestPath = path.join(f.workspace, 'job.json');
    fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(path.join(projectRoot, '.gitignore'), '/artifacts/\n');
    initRepository(projectRoot);
    const cli = () => runComputationCommand({
      command: 'run', ...f.input, workflowId: null, dryRun: false,
    }, { cwd: projectRoot, stdout() {}, stderr() {} });
    return { ...f, cli };
  }

  it('retains the active job, scripts and declared inputs in a Git-ignored workspace', async () => {
    const f = custom(2);
    const external = path.join(f.input.runDir, 'input.txt');
    fs.writeFileSync(external, 'source');
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.dependencies.external_dependency_refs = [{
      path: external, sha256: createHash('sha256').update('source').digest('hex'), size_bytes: 6,
    }];
    fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    createPythonStep(f.input.runDir, 'first.py', "from pathlib import Path\nPath('outputs').mkdir(exist_ok=True)\nPath('outputs/value.txt').write_text('13')\n");
    const inputs = ['job.json', 'first.py', 'second.py', 'data.txt', 'dep.lock', 'arg.txt'];
    const original = inputs.map(name => fs.readFileSync(path.join(f.workspace, name)));
    const old = fs.readFileSync(f.resultPath);
    const retry = await executeComputationManifest(f.input);
    expect(retry).toMatchObject({ status: 'completed', origin_stamp: { status: 'retried', opened_ordinal: 2 } });
    expect(inputs.map(name => fs.readFileSync(path.join(f.workspace, name)))).toEqual(original);
    expect(fs.readFileSync(external, 'utf8')).toBe('source');
    expect(fs.readFileSync(path.join(f.workspace, 'outputs/square.txt'), 'utf8')).toBe('169');
    expect(fs.readFileSync(path.join(f.input.runDir, 'attempts/attempt-1/artifacts/computation_result_v1.json'))).toEqual(old);
  });

  it('honors the original job budget before creating state, approvals or archives', async () => {
    const f = custom(1);
    expect(await f.cli()).toBe(1);
    const before = digests(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/crash budget/);
    await expect(executeComputationManifest(f.input)).rejects.toThrow(/crash budget/);
    expect(digests(f.input.projectRoot)).toEqual(before);
  });

  it('refuses changing the manifest identity for a retry without touching the previous attempt', async () => {
    const f = custom(2);
    expect(await f.cli()).toBe(1);
    const substitute = path.join(f.workspace, 'manifest.json');
    fs.copyFileSync(f.input.manifestPath, substitute);
    f.input.manifestPath = substitute;
    const before = digests(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/manifest/);
    expect(digests(f.input.projectRoot)).toEqual(before);
  });

  it('does not relax a recorded cap if the declared job bytes are replaced', async () => {
    const f = custom(1);
    expect(await f.cli()).toBe(1);
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.max_attempts = 3;
    fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
    const before = digests(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/manifest changed/);
    expect(openRetryAttempt(f.input.projectRoot, f.input.runDir)).toMatchObject({ kind: 'rejected', message: expect.stringMatching(/manifest changed/) });
    expect(digests(f.input.projectRoot)).toEqual(before);
  });

  it('retries a directly recorded no-Git failure and preserves the original receipt', async () => {
    const f = fixture({ first: 'raise SystemExit(7)' });
    expect((await executeComputationManifest(f.input)).status).toBe('failed');
    const first = fs.readFileSync(f.resultPath);
    const event = JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).origin_event_id;
    createPythonStep(f.input.runDir, 'first.py', "from pathlib import Path\nPath('outputs').mkdir(exist_ok=True)\nPath('outputs/value.txt').write_text('13')\n");
    const retry = await executeComputationManifest(f.input);
    expect(retry).toMatchObject({ status: 'completed', origin_stamp: { status: 'retried', binding_quality: 'unbound', opened_ordinal: 2 } });
    const recorded = readValidityLedger(f.input.projectRoot).runs.get(f.input.runId)!;
    expect(recorded.origin?.event_id).not.toBe(event);
    expect(JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).origin_event_id).toBe(recorded.origin!.event_id);
    expect(fs.readFileSync(path.join(f.input.runDir, 'attempts/attempt-1/artifacts/computation_result_v1.json'))).toEqual(first);
  });

  for (const mode of ['outside run root', 'missing stamp'] as const) {
    it(`refuses a failed attempt without an eligible binding (${mode})`, async () => {
      const f = fixture({ first: 'raise SystemExit(7)' });
      const { projectRoot } = f.input;
      if (mode === 'outside run root') {
        const outside = path.join(projectRoot, 'scratch');
        fs.renameSync(f.input.runDir, outside);
        f.input.runDir = outside;
        f.input.manifestPath = path.join(outside, 'computation/manifest.json');
      }
      const ledger = path.join(projectRoot, 'artifacts/runs/validity_ledger.jsonl');
      if (mode === 'missing stamp') fs.mkdirSync(ledger);
      expect((await executeComputationManifest(f.input)).status).toBe('failed');
      if (mode === 'missing stamp') fs.rmdirSync(ledger);
      const before = digests(projectRoot);
      const cli = () => runComputationCommand({
        command: 'run', ...f.input, workflowId: null, dryRun: false,
      }, { cwd: projectRoot, stdout() {}, stderr() {} });
      await expect(cli()).rejects.toThrow(/origin|binding|run root/);
      expect(digests(projectRoot)).toEqual(before);
      await expect(executeComputationManifest(f.input)).rejects.toThrow(/origin|binding|run root/);
      expect(digests(projectRoot)).toEqual(before);
    });
  }

  it('prevents the preflight command and a method step from sharing log files', async () => {
    const f = fixture({ preflight: true });
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.steps[0].id = 'preflight';
    manifest.steps[1].depends_on = ['preflight'];
    fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
    const before = digests(f.input.projectRoot);
    await expect(executeComputationManifest(f.input)).rejects.toThrow(/preflight/);
    expect(digests(f.input.projectRoot)).toEqual(before);
  });

  it('keeps a failed preflight unstamped and preserves the original diagnostics on re-entry', async () => {
    const f = fixture();
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.preflight = ['python3', '-c', "open('dispatches', 'a').write('p'); raise SystemExit(7)"];
    fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
    initRepository(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/preflight refused/);
    const before = digests(f.input.projectRoot);
    await expect(f.cli()).rejects.toThrow(/origin binding/);
    await expect(executeComputationManifest(f.input)).rejects.toThrow(/origin binding/);
    expect(digests(f.input.projectRoot)).toEqual(before);
    expect(fs.readFileSync(path.join(f.workspace, 'dispatches'), 'utf8')).toBe('p');
    expect(readValidityLedger(f.input.projectRoot).exists).toBe(false);
  });

  for (const expired of [false, true]) {
    it(`preserves the original deadline across a manual retry (expired=${expired})`, async () => {
      const f = fixture({ first: 'raise SystemExit(7)' });
      const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
      manifest.computation_budget = { max_runtime_minutes: 5 };
      fs.writeFileSync(f.input.manifestPath, JSON.stringify(manifest));
      initRepository(f.input.projectRoot);
      expect(await f.cli()).toBe(1);
      const deadline = JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).deadline_at;
      expect(openRetryAttempt(f.input.projectRoot, f.input.runDir).kind).toBe('retried');
      if (expired) {
        const before = digests(f.input.projectRoot);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(deadline) + 1000);
        try {
          await expect(f.cli()).rejects.toThrow(/deadline/);
          expect(digests(f.input.projectRoot)).toEqual(before);
        } finally {
          clock.mockRestore();
        }
      } else {
        expect(await f.cli()).toBe(1);
        expect(JSON.parse(fs.readFileSync(f.statusPath, 'utf8')).deadline_at).toBe(deadline);
      }
    });
  }
});

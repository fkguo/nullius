import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ComputationResultV1 } from '@nullius/shared';
import { runComputationCommand } from '../src/cli-run.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { readExecutionHistory } from '../src/computation/execution-history.js';
import { sha256File } from '../src/computation/io.js';
import { buildLiveProductionBinding } from '../src/orch-tools/validation-chain-binding.js';
import { setCurrentResult, validateResultRegistry } from '../src/result-registry.js';
import { findComputationWorkspaces, openRetryAttempt, stampRunDirectory } from '../src/run-stamp.js';
import { cleanupRegisteredDirs, initRunState, makeTmpDir, registerCleanup, writeJson } from './executeManifestTestUtils.js';

afterEach(cleanupRegisteredDirs);

const first = { id: 'calc', tool: 'python', script: 'calc.py' };
const second = { id: 'finish', tool: 'python', script: 'finish.py', depends_on: ['calc'] };

function fixture(directory = 'custom', body = "print('first')", extra: Record<string, unknown> = {}) {
  const projectRoot = fs.realpathSync.native(makeTmpDir());
  registerCleanup(projectRoot);
  const runId = 'manifest';
  const runDir = path.join(projectRoot, 'artifacts/runs', runId);
  const manager = initRunState(projectRoot, runId);
  const file = (name: string) => path.join(runDir, directory, name);
  const manifestPath = file('job.json');
  writeJson(manifestPath, {
    schema_version: 1, entry_point: { script: first.script }, steps: [first], environment: {}, dependencies: {}, ...extra,
  });
  fs.writeFileSync(file(first.script), body + '\n');
  const input = { runDir, runId, manifestPath, projectRoot };
  const cli = (dryRun = false) => runComputationCommand({
    command: 'run', ...input, workflowId: 'computation', dryRun,
  }, { cwd: projectRoot, stdout() {}, stderr() {} });
  const receipt = (): ComputationResultV1 =>
    JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts/computation_result_v1.json'), 'utf8'));
  const refused = async (message: RegExp) => {
    const before = [manifestPath, manager.statePath, manager.ledgerPath].map(sha256File);
    for (const dry of [true, false]) await expect(cli(dry)).rejects.toThrow(message);
    expect([manifestPath, manager.statePath, manager.ledgerPath].map(sha256File)).toEqual(before);
    expect(fs.existsSync(file('logs'))).toBe(false);
    expect(fs.existsSync(file('execution_status.json'))).toBe(false);
    expect(fs.existsSync(path.join(runDir, 'run_origin.json'))).toBe(false);
  };
  return { cli, file, input, manager, receipt, refused };
}

describe('manifest identity before native dispatch', () => {
  it.each([['calc', 'Calc'], ['étape', 'e\u0301tape']])('keeps %s and %s out of a shared log directory', async (a, b) => {
    const f = fixture('custom', undefined, { steps: [{ ...first, id: a }, { ...second, id: b, depends_on: [a] }] });
    fs.writeFileSync(f.file(second.script), "print('second')");
    await f.refused(/duplicate step id.*log directory/);
  });

  it.each(['artifacts/custom', 'attempts/old', 'approvals/job', 'deep/.git/job', 'computation/logs/job',
    'computation/outputs/job', 'nested/workspace/job'])('refuses a workspace below %s', async directory => {
    const f = fixture(directory, 'raise SystemExit(7)', { max_attempts: 1 });
    if (directory.startsWith('nested/')) writeJson(path.join(f.input.runDir, 'nested/manifest.json'), {});
    await f.refused(/reserved path/);
  });

  it('finds the actual manifest in a relocated workspace and enforces its crash budget', async () => {
    const f = fixture('custom/.inputs', 'raise SystemExit(7)', { max_attempts: 1 });
    expect(await f.cli()).toBe(1);
    expect(findComputationWorkspaces(f.input.runDir)).toMatchObject([{ manifestPath: f.input.manifestPath }]);
    expect(openRetryAttempt(f.input.projectRoot, f.input.runDir, { reason: 'retry' }))
      .toMatchObject({ kind: 'rejected', message: expect.stringMatching(/crash budget/) });
    expect(fs.existsSync(f.input.manifestPath)).toBe(true);
    expect(fs.existsSync(f.file(first.script))).toBe(true);
  });

  it.each(['calc.py', 'job.json', 'data.txt', 'dep.lock'])('keeps explicit input %s out of the output set', async output => {
    const f = fixture('custom', undefined, {
      outputs: [output], dependencies: { data_files: ['data.txt'], lock_files: ['dep.lock'] },
    });
    fs.writeFileSync(f.file('data.txt'), 'test');
    fs.writeFileSync(f.file('dep.lock'), 'pinned');
    await f.refused(/conflicts with a declared input/);
  });

  it('checks declared spelling before admission on a case-insensitive volume', async ({ skip }) => {
    const f = fixture('custom', undefined, { dependencies: { data_files: ['INPUT.txt'] } });
    fs.writeFileSync(f.file('input.txt'), 'test');
    if (!fs.existsSync(f.file('INPUT.txt'))) return skip();
    await f.refused(/stored spelling 'input.txt'/);
  });

  it('refuses output paths that collapse on a case-insensitive filesystem', async () => {
    const f = fixture('custom', undefined, {
      steps: [{ ...first, expected_outputs: ['result.txt'] }, { ...second, expected_outputs: ['RESULT.txt'] }],
    });
    fs.writeFileSync(f.file(second.script), "print('second')");
    await f.refused(/declared by more than one step/);
  });

  it('keeps the input in place on a historical input/output conflict', () => {
    const f = fixture('computation', undefined, { outputs: ['calc.py'] });
    const { projectRoot, runDir, manifestPath } = f.input;
    fs.renameSync(manifestPath, f.file('manifest.json'));
    expect(stampRunDirectory(projectRoot, runDir, { actor: 'operator' }).kind).toBe('stamped');
    writeJson(f.file('execution_status.json'), { status: 'failed' });
    const before = ['manifest.json', 'calc.py', 'execution_status.json'].map(name => sha256File(f.file(name)));
    expect(openRetryAttempt(projectRoot, runDir)).toMatchObject({ kind: 'rejected', message: expect.stringMatching(/protected output/) });
    expect(['manifest.json', 'calc.py', 'execution_status.json'].map(name => sha256File(f.file(name)))).toEqual(before);
    expect(fs.existsSync(path.join(runDir, 'attempts'))).toBe(false);
  });

  it('archives status and a partial output passed as an argument without moving nested inputs', async () => {
    const args = ['value'];
    const f = fixture('computation/custom', "import sys\nopen(sys.argv[1], 'w').write('partial')\nraise SystemExit(7)", {
      entry_point: { script: first.script, args }, steps: [{ ...first, args }], outputs: args, max_attempts: 2,
    });
    const inputs = [f.input.manifestPath, f.file(first.script)];
    const before = inputs.map(sha256File);
    expect(await f.cli()).toBe(1);
    expect(openRetryAttempt(f.input.projectRoot, f.input.runDir)).toMatchObject({ kind: 'retried', previousOutcome: 'failed' });
    expect(inputs.map(sha256File)).toEqual(before);
    for (const name of ['execution_status.json', 'value']) {
      expect(fs.existsSync(f.file(name))).toBe(false);
      expect(fs.existsSync(path.join(f.input.runDir, 'attempts/attempt-1/computation/custom', name))).toBe(true);
    }
  });
});

describe('producer ownership of manifest outputs', () => {
  it.each([false, true])('requires a fresh top-level output even after a zero exit (pre-existing: %s)', async stale => {
    const f = fixture('custom', undefined, { outputs: ['value'] });
    if (stale) fs.writeFileSync(f.file('value'), 'old');
    expect(await f.cli()).toBe(1);
    expect(f.receipt().execution_status).toBe('failed');
    expect(f.receipt().produced_artifact_refs.filter(ref => ref.kind === 'structured_result')).toEqual([]);
    if (stale) expect(fs.readFileSync(f.file('value'), 'utf8')).toBe('old');
  });

  it('applies the runtime path guard to inferred outputs as well', async () => {
    await fixture('custom', undefined, { outputs: ['logs/calc/stdout.txt'] }).refused(/runtime-owned/);
  });

  it('binds a single-step declaration to a verified output and rechecks it at registration', async () => {
    const f = fixture('custom', "open('value', 'w').write('ok')", { outputs: ['value'] });
    const before = sha256File(f.input.manifestPath);
    expect(await executeComputationManifest({ ...f.input, dryRun: true })).toMatchObject({
      status: 'dry_run', steps: [{ expected_outputs: ['value'] }],
    });
    expect(await executeComputationManifest(f.input)).toMatchObject({ status: 'completed', produced_outputs: [f.file('value')] });
    const binding = buildLiveProductionBinding({ ...f.input, computationResult: f.receipt() });
    expect(binding.production_steps[0].output_refs).toMatchObject([{ sha256: sha256File(f.file('value')) }]);
    const { projectRoot, runId } = f.input;
    fs.writeFileSync(path.join(projectRoot, 'project_index.md'), [
      '<!-- RESULT_REGISTRY_START -->',
      '| Result ID | Description & artifact | Artifact SHA-256 | Current run | Supersedes | Superseded by |',
      '|---|---|---|---|---|---|',
      '<!-- RESULT_REGISTRY_END -->', '',
    ].join('\n'));
    const { row } = setCurrentResult(projectRoot, { runId, resultId: 'value', artifactRelPath: 'artifacts/runs/manifest/custom/value' });
    expect(row.checked_workspace_inputs).toBe(true);
    expect(validateResultRegistry(projectRoot).issues).toEqual([]);
    expect(sha256File(f.input.manifestPath)).toBe(before);
    fs.writeFileSync(f.file('value'), 'changed');
    expect(validateResultRegistry(projectRoot).issues.map(i => i.code)).toContain('result_artifact_mutated');
  });

  it('retains the recorded output scope in history, including a step with no declarations', async () => {
    const signatures = [];
    for (const outputs of [[], ['value'], ['other']]) {
      const f = fixture('custom', "open('value', 'w').write('one')\nopen('other', 'w').write('two')", { outputs });
      expect(await f.cli()).toBe(0);
      const history = readExecutionHistory(f.input.projectRoot);
      expect(history.excluded).toEqual([]);
      signatures.push(history.observations[0]!.workflowSignature);
      expect(f.receipt().produced_artifact_refs.filter(ref => ref.kind === 'structured_result')).toHaveLength(outputs.length);
    }
    expect(new Set(signatures).size).toBe(3);
  });

  it('lists the complete deduplicated output set at the actual workspace in A3', async () => {
    const f = fixture('custom', undefined, {
      steps: [{ ...first, expected_outputs: ['value', 'detail'] }], outputs: ['./value', 'extra'],
    });
    writeJson(f.manager.policyPath, { require_approval_for: { compute_runs: true } });
    const response = await executeComputationManifest(f.input);
    if (response.status !== 'requires_approval') throw new Error('missing approval request');
    const packet = JSON.parse(fs.readFileSync(path.join(f.input.projectRoot, response.packet_json_path), 'utf8'));
    expect(packet.outputs.sort()).toEqual(['custom/detail', 'custom/extra', 'custom/value']);
  });

  it('requires an explicit producer on multi-step manifests and accepts an unambiguous subset', async () => {
    const f = fixture('custom', undefined, { steps: [first, second], outputs: ['value'] });
    fs.writeFileSync(f.file(second.script), "print('second')\nopen('value', 'w').write('ok')");
    await f.refused(/producing step.*expected_outputs/);
    const manifest = JSON.parse(fs.readFileSync(f.input.manifestPath, 'utf8'));
    manifest.steps[1].expected_outputs = ['./value'];
    writeJson(f.input.manifestPath, manifest);
    expect(await f.cli()).toBe(0);
    expect(fs.readFileSync(f.file('logs/calc/stdout.txt'), 'utf8').trim()).toBe('first');
    expect(fs.readFileSync(f.file('logs/finish/stdout.txt'), 'utf8').trim()).toBe('second');
    expect(buildLiveProductionBinding({ ...f.input, computationResult: f.receipt() }).production_steps
      .map(step => step.output_refs.length)).toEqual([0, 1]);
  });
});

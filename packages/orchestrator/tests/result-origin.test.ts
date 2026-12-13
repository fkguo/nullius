import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { runCli } from '../src/cli.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { executionBinding } from '../src/computation/execution-binding.js';
import { assertStepPathArgumentsDeclared } from '../src/computation/dependency-closure.js';
import { assertComputationManifestValid, prepareManifest } from '../src/computation/manifest.js';
import { buildLiveProductionBinding } from '../src/orch-tools/validation-chain-binding.js';
import { checkRetainedInputs } from '../src/computation/production-evidence.js';
import type { ExecutionStatusFile } from '../src/computation/types.js';
import { backfillRunOrigins } from '../src/trace-backfill.js';
import { setCurrentResult, validateResultRegistry } from '../src/result-registry.js';
import { computeRunIndexProjection } from '../src/run-index.js';
import { buildTraceabilityView, renderTraceabilityProse } from '../src/traceability-view.js';
import { readValidityLedger } from '../src/validity-ledger.js';
import { cleanupRegisteredDirs, createManifest, createPythonStep, initRunState, makeTmpDir, registerCleanup } from './executeManifestTestUtils.js';

let root: string;
const run = (id: string) => path.join(root, 'artifacts/runs', id);
const selection = { runId: 'study', resultId: 'answer', artifactRelPath: 'artifacts/runs/study/answer.txt' };
const output: string[] = [];
function cli(...args: string[]) {
  const record = (s: string) => { output.push(s); };
  return runCli(args, { cwd: root, stdout: record, stderr: record });
}
beforeEach(() => {
  root = makeTmpDir();
  registerCleanup(root);
  output.length = 0;
  fs.mkdirSync(run('study'), { recursive: true });
  fs.writeFileSync(path.join(root, 'project_index.md'), '<!-- RESULT_REGISTRY_START -->\n<!-- RESULT_REGISTRY_END -->\n');
});
afterEach(cleanupRegisteredDirs);

it.each([false, true])('binds a file to an attempt without claiming code equality (unborn Git %s)', async unborn => {
  if (unborn) execFileSync('git', ['init', '-q', root]);
  const stamp = () => cli('trace', 'stamp', run('study'));
  expect(await stamp()).toBe(0);
  fs.writeFileSync(path.join(root, selection.artifactRelPath), 'notes');
  expect(await stamp()).toBe(0);
  expect(output.join('')).toContain('code equality not checked');
  expect(await cli('result', 'set-current', 'answer', '--run', 'study', '--artifact', selection.artifactRelPath)).toBe(0);
  const origin = readValidityLedger(root).runs.get('study')!.origin!;
  const view = buildTraceabilityView(root);
  expect(view.results.issues).toEqual([]);
  expect(view.results.current[0]).toMatchObject({ effective_commit: null, origin_event_id: origin.event_id,
    checked_workspace_inputs: false, defective: false });
  expect(renderTraceabilityProse(view)).toContain('no Git revision');
  const indexed = () => computeRunIndexProjection(root).families.flatMap(f => f.current_results)[0];
  expect(indexed()).toMatchObject({ no_git: true, defective: false });
  const index = path.join(root, 'project_index.md');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace(origin.event_id, '0'.repeat(26)));
  expect(validateResultRegistry(root).issues.map(i => i.code)).toContain('result_run_event_mismatch');
  expect(indexed()?.defective).toBe(true);
  expect(fs.existsSync(path.join(root, '.git'))).toBe(unborn);
});

it('checks both direct origin events, file hash and source validity without Git', async () => {
  fs.mkdirSync(run('other'));
  for (const id of ['study', 'other']) expect(await cli('trace', 'stamp', run(id))).toBe(0);
  fs.writeFileSync(path.join(root, selection.artifactRelPath), 'notes');
  const source = 'study@' + createHash('sha256').update('notes').digest('hex');
  const select = () => setCurrentResult(root, { ...selection, runId: 'other', source });
  select();
  expect(validateResultRegistry(root).issues).toEqual([]);
  fs.writeFileSync(path.join(root, selection.artifactRelPath), 'edited');
  expect(validateResultRegistry(root).issues.map(i => i.code)).toContain('result_artifact_mutated');
  expect(select).toThrow(/matching the file/);
  fs.writeFileSync(path.join(root, selection.artifactRelPath), 'notes');
  expect(await cli('trace', 'void', 'study', '--reason', 'withdrawn')).toBe(0);
  expect(select).toThrow(/void/);
  expect(validateResultRegistry(root).issues.map(i => i.code)).toContain('result_source_not_active');
});

it('keeps retrospective no-history estimates out of the current registry', () => {
  fs.writeFileSync(path.join(root, selection.artifactRelPath), 'notes');
  expect(backfillRunOrigins(root).unbound).toBe(1);
  expect(() => setCurrentResult(root, selection)).toThrow(/retrospective/);
});

it('checks native inputs against retained bytes independently of Git and unrelated files', async () => {
  const runId = 'study', runDir = run(runId), workspace = path.join(runDir, 'computation');
  initRunState(root, runId);
  createPythonStep(runDir, 'solve.py', "from pathlib import Path\nPath('answer.txt').write_bytes(Path('data.txt').read_bytes())\n");
  fs.writeFileSync(path.join(workspace, 'data.txt'), 'sample');
  fs.writeFileSync(path.join(workspace, 'scratch.txt'), 'draft');
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'solve.py', tool: 'python' },
    steps: [{ id: 'solve', tool: 'python', script: 'solve.py', expected_outputs: ['answer.txt'] }],
    environment: { platform: 'any' }, dependencies: { data_files: ['data.txt'] },
  });
  expect((await executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath })).status).toBe('completed');
  const select = () => setCurrentResult(root, { ...selection, artifactRelPath: 'artifacts/runs/study/computation/answer.txt' });
  fs.writeFileSync(path.join(workspace, 'scratch.txt'), 'revision');
  expect(select().row.checked_workspace_inputs).toBe(true);
  expect(buildTraceabilityView(root).results.current[0]).toMatchObject({ checked_workspace_inputs: true, defective: false });
  for (const name of ['solve.py', 'data.txt', 'logs/solve/pre_snapshot_v1.json']) {
    const file = path.join(workspace, name);
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, ' ');
    expect(select).toThrow(/production evidence invalid/);
    expect(validateResultRegistry(root).defective_result_ids.has('answer')).toBe(true);
    fs.unlinkSync(file);
    expect(select).toThrow(/production evidence invalid/);
    fs.writeFileSync(file, original);
    expect(validateResultRegistry(root).issues).toEqual([]);
  }
});

it('binds file options and response files, preserves literal argv and ignores ordinary option values', async () => {
  const runId = 'study', runDir = run(runId), workspace = path.join(runDir, 'computation');
  initRunState(root, runId);
  const args = ['--input=input.dat', '@response.dat', '--iterations=3', '--label=absent.txt', '--other', 'plain.dat'];
  createPythonStep(runDir, 'solve.py', [
    'import sys',
    'from pathlib import Path',
    `assert sys.argv[1:] == ${JSON.stringify(args)}`,
    'files = [sys.argv[1].split("=", 1)[1], sys.argv[2][1:], sys.argv[-1]]',
    'Path("answer.txt").write_text("".join(Path(name).read_text() for name in files))',
  ].join('\n'));
  const inputs = ['input.dat', 'response.dat', 'plain.dat'];
  for (const name of inputs) fs.writeFileSync(path.join(workspace, name), name);
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'solve.py', tool: 'python', args },
    steps: [{ id: 'solve', tool: 'python', script: 'solve.py', args, expected_outputs: ['answer.txt'] }],
    environment: { platform: 'any' }, dependencies: {},
  });
  const request = { projectRoot: root, runId, runDir, manifestPath };
  const prepared = prepareManifest(request);
  const bound = executionBinding(root, prepared);
  expect((await executeComputationManifest(request)).status).toBe('completed');
  expect(fs.readFileSync(path.join(workspace, 'answer.txt'), 'utf8')).toBe(inputs.join(''));
  const select = () => setCurrentResult(root, { ...selection, artifactRelPath: 'artifacts/runs/study/computation/answer.txt' });
  expect(select().row.checked_workspace_inputs).toBe(true);
  expect.soft(bound.content.inputs.map(entry => path.basename(entry.path))).toEqual([...inputs].sort());
  for (const name of inputs) {
    const file = path.join(workspace, name);
    fs.writeFileSync(file, 'different');
    expect.soft(executionBinding(root, prepared).sha256, name).not.toBe(bound.sha256);
    expect.soft(validateResultRegistry(root).defective_result_ids.has('answer'), name).toBe(true);
    fs.unlinkSync(file);
    expect.soft(validateResultRegistry(root).defective_result_ids.has('answer'), name).toBe(true);
    if (name !== 'plain.dat') {
      output.length = 0;
      expect(await cli('export', '--run-id', runId, '--out', name + '.zip')).toBe(0);
      expect(output.join('')).toContain('EXPORT_PARTIAL');
    }
    fs.writeFileSync(file, name);
    expect(validateResultRegistry(root).issues).toEqual([]);
  }
  const outside = path.join(root, 'outside.dat');
  fs.writeFileSync(outside, 'outside');
  for (const arg of ['--input=' + outside, '@' + outside]) {
    const manifest = structuredClone(prepared.manifest);
    manifest.steps[0].args = [arg];
    expect.soft(() => assertStepPathArgumentsDeclared({ externalRefs: [], manifest, workspaceDir: workspace }))
      .toThrow(/external_dependency_refs/);
  }
});

it('requires relative scripts and outputs at dispatch while leaving historical manifests readable', async () => {
  const runId = 'study', runDir = run(runId), workspace = path.join(runDir, 'computation');
  initRunState(root, runId);
  createPythonStep(runDir, 'solve.py', "open('answer.txt','w').write('ok')\n");
  const script = path.join(workspace, 'solve.py');
  const output = path.join(workspace, 'answer.txt');
  for (const field of ['entry', 'step', 'both', 'expected_outputs', 'outputs']) {
    const manifestPath = createManifest(runDir, {
      schema_version: 1, entry_point: { script: field === 'entry' || field === 'both' ? script : 'solve.py', tool: 'python' },
      steps: [{ id: 'solve', tool: 'python', script: field === 'step' || field === 'both' ? script : 'solve.py',
        expected_outputs: [field === 'expected_outputs' ? output : 'answer.txt'] }],
      ...(field === 'outputs' ? { outputs: [output] } : {}),
      environment: { platform: 'any' }, dependencies: {},
    });
    const bytes = fs.readFileSync(manifestPath);
    const raw = JSON.parse(bytes.toString('utf8'));
    expect(assertComputationManifestValid(raw)).toEqual(raw);
    await expect.soft(executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath, dryRun: true }), field)
      .rejects.toThrow(/workspace-relative/);
    expect(fs.readFileSync(manifestPath)).toEqual(bytes);
  }
  expect(fs.existsSync(output)).toBe(false);
  expect(readValidityLedger(root).exists).toBe(false);
});

it('keeps embedded inputs in place when retrying a failed run without Git', async () => {
  const runId = 'study', runDir = run(runId), workspace = path.join(runDir, 'computation');
  initRunState(root, runId);
  createPythonStep(runDir, 'solve.py', 'raise SystemExit(7)\n');
  const args = ['--input=input.dat', '@options.dat'];
  for (const name of ['input.dat', 'options.dat']) fs.writeFileSync(path.join(workspace, name), name);
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'solve.py', tool: 'python', args },
    steps: [{ id: 'solve', tool: 'python', script: 'solve.py', args, expected_outputs: ['answer.txt'] }],
    environment: { platform: 'any' }, dependencies: {}, max_attempts: 2,
  });
  const execute = () => executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath });
  expect((await execute()).status).toBe('failed');
  createPythonStep(runDir, 'solve.py', "from pathlib import Path\nPath('answer.txt').write_text(Path('input.dat').read_text() + Path('options.dat').read_text())\n");
  expect(await execute()).toMatchObject({ status: 'completed', origin_stamp: { status: 'retried' } });
  expect(fs.readFileSync(path.join(workspace, 'answer.txt'), 'utf8')).toBe('input.datoptions.dat');
});

it('checks absolute arguments and preflight inputs in the retained workspace after a move', async () => {
  const runId = 'study', runDir = run(runId), workspace = path.join(runDir, 'computation');
  initRunState(root, runId);
  createPythonStep(runDir, 'solve.py', "from pathlib import Path\nimport sys\nPath('answer.txt').write_bytes(Path(sys.argv[1]).read_bytes())\n");
  createPythonStep(runDir, 'check.py', "from pathlib import Path\nimport sys\nassert Path(sys.argv[1].split('=', 1)[1]).read_text()\n");
  const alias = path.join(makeTmpDir(), 'project');
  registerCleanup(path.dirname(alias));
  fs.symlinkSync(root, alias, 'dir');
  const files = ['local.dat', 'aliased.dat', 'embedded.dat', 'options.dat', 'config'];
  for (const name of files) fs.writeFileSync(path.join(workspace, name), name);
  const viaAlias = (name: string) => path.join(alias, path.relative(root, workspace), name);
  const args = [path.join(workspace, 'local.dat'), viaAlias('aliased.dat'),
    '--input=' + viaAlias('embedded.dat'), '@' + path.join(workspace, 'options.dat')];
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'solve.py', tool: 'python', args },
    preflight: ['python3', 'check.py', '--config=' + path.join(workspace, 'config')],
    steps: [{ id: 'solve', tool: 'python', script: 'solve.py', args, expected_outputs: ['answer.txt'] }],
    environment: { platform: 'any' }, dependencies: {},
  });
  expect((await executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath })).status).toBe('completed');
  const moved = makeTmpDir();
  registerCleanup(moved);
  fs.cpSync(root, moved, { recursive: true });
  const retained = path.join(moved, path.relative(root, workspace));
  const select = () => setCurrentResult(moved, { ...selection, artifactRelPath: 'artifacts/runs/study/computation/answer.txt' });
  expect(select().row.checked_workspace_inputs).toBe(true);
  const computationResult = JSON.parse(fs.readFileSync(path.join(retained, '../artifacts/computation_result_v1.json'), 'utf8'));
  expect(() => buildLiveProductionBinding({ projectRoot: moved, runId, runDir: path.dirname(retained), computationResult })).not.toThrow();
  for (const name of [...files, 'check.py']) {
    const file = path.join(retained, name);
    const bytes = fs.readFileSync(file);
    fs.appendFileSync(file, ' ');
    expect(validateResultRegistry(moved).defective_result_ids.has('answer'), name).toBe(true);
    expect(select).toThrow(/retained input changed/);
    fs.writeFileSync(file, bytes);
    expect(validateResultRegistry(moved).issues).toEqual([]);
  }
  expect(fs.readFileSync(path.join(retained, 'manifest.json'))).toEqual(fs.readFileSync(manifestPath));
  expect(fs.existsSync(path.join(moved, '.git'))).toBe(false);
});

it('reads prior snapshots without consulting vanished paths or rebasing another project with a matching suffix', async () => {
  const runId = 'study', runDir = run(runId), workspace = path.join(runDir, 'computation');
  initRunState(root, runId);
  createPythonStep(runDir, 'solve.py', "open('answer.txt', 'w').write('ok')\n");
  createPythonStep(runDir, 'check.py', 'pass\n');
  const other = makeTmpDir();
  registerCleanup(other);
  const external = path.join(other, path.relative(root, workspace), 'other.txt');
  fs.mkdirSync(path.dirname(external), { recursive: true });
  fs.writeFileSync(external, 'outside');
  fs.writeFileSync(path.join(workspace, 'other.txt'), 'unrelated');
  const data = path.join(workspace, 'data.txt');
  fs.writeFileSync(data, 'input');
  const args = [data, external];
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'solve.py', tool: 'python', args },
    preflight: ['python3', path.join(workspace, 'check.py'), '{entry}'],
    steps: [{ id: 'solve', tool: 'python', script: 'solve.py', args, expected_outputs: ['answer.txt'] }],
    environment: { platform: 'any' },
    dependencies: { external_dependency_refs: [{ path: external, sha256: createHash('sha256').update('outside').digest('hex') }] },
  });
  expect((await executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath })).status).toBe('completed');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // Exercise the earlier in-memory record shape. No receipt on disk is rewritten.
  const status: ExecutionStatusFile = JSON.parse(fs.readFileSync(path.join(workspace, 'execution_status.json'), 'utf8'));
  delete status.workspace_inputs;
  const moved = root + '-retained';
  fs.renameSync(root, moved);
  registerCleanup(moved);
  const dir = path.join(moved, path.relative(root, runDir));
  const check = () => checkRetainedInputs(dir, manifest, status.steps[0]!, status);
  fs.appendFileSync(path.join(dir, 'computation/other.txt'), ' edits');
  expect(check).not.toThrow();
  for (const name of ['data.txt', 'check.py']) {
    const file = path.join(dir, 'computation', name);
    const initial = fs.readFileSync(file);
    fs.appendFileSync(file, ' ');
    expect(check).toThrow(/retained input changed/);
    fs.writeFileSync(file, initial);
  }
  status.steps[0]!.command[1] = path.join(root, 'team/runs/study/computation/solve.py');
  expect(check).toThrow(/structured argv/);
});

it('keeps CLI, MCP and new on-disk run names in agreement without enforcing a date pattern', async () => {
  const { OrchRunCreateSchema } = await import('../src/orch-tools/schemas.js');
  const { assertWritableRunId } = await import('../src/run-paths.js');
  const ids = ['a'.repeat(129), '.gitattributes', 'VALIDITY_LEDGER.JSONL', 'validity_ledger.jsonl.lock', 'round_chain_proposal.json', 'bulk_manifest.json'];
  for (const id of [...ids, 'a'.repeat(128), 'free-topic']) {
    const valid = !ids.includes(id);
    expect(OrchRunCreateSchema.safeParse({ project_root: root, run_id: id }).success).toBe(valid);
    if (valid) assertWritableRunId(root, id);
    else expect(() => assertWritableRunId(root, id)).toThrow(/RUN_ID_INVALID/);
  }
});

it('requires CLI computation records to share the selected run directory before executing', async () => {
  const { runComputationCommand } = await import('../src/cli-run.js');
  initRunState(root, 'study');
  const dir = path.join(root, 'scratch');
  createPythonStep(dir, 'step.py', "open('marker','w').close()");
  const manifestPath = createManifest(dir, {
    schema_version: 1, entry_point: { script: 'step.py', tool: 'python' },
    steps: [{ id: 'step', tool: 'python', script: 'step.py', expected_outputs: ['marker'] }],
    environment: { platform: 'any' }, dependencies: {},
  });
  await expect(runComputationCommand({
    command: 'run', projectRoot: root, runId: 'study', runDir: dir, workflowId: null, manifestPath, dryRun: false,
  }, { cwd: root, stdout() {}, stderr() {} })).rejects.toThrow(/canonical run root/);
  expect(fs.existsSync(path.join(dir, 'computation/marker'))).toBe(false);
  expect(readValidityLedger(root).exists).toBe(false);
});

it.each(['pending', 'void', 'superseded', 'consumed', 'backfill', 'changed', 'approval'])(
  'respects a pre-stamped identity before a first native launch (%s)', async state => {
    const runId = 'study', runDir = run(runId);
    initRunState(root, runId);
    createPythonStep(runDir, 'step.py', "open('marker','w').close()");
    const manifestPath = createManifest(runDir, {
      schema_version: 1, entry_point: { script: 'step.py', tool: 'python' },
      steps: [{ id: 'step', tool: 'python', script: 'step.py', expected_outputs: ['marker'] }],
      environment: { platform: 'any' }, dependencies: {},
    });
    if (state === 'approval') fs.writeFileSync(path.join(root, '.nullius/approval_policy.json'),
      JSON.stringify({ require_approval_for: { compute_runs: true } }));
    if (state === 'changed' || state === 'approval') {
      const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
      git('init', '-q');
      git('add', '.');
      git('-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'commit', '-qm', 'baseline');
    }
    if (state === 'backfill') {
      expect(backfillRunOrigins(root).unbound).toBe(1);
    } else expect(await cli('trace', 'stamp', runDir)).toBe(0);
    if (state === 'void') expect(await cli('trace', 'void', runId, '--reason', 'withdrawn')).toBe(0);
    if (state === 'superseded') {
      fs.mkdirSync(run('other'));
      expect(await cli('trace', 'supersede', runId, '--by', 'other', '--reason', 'updated')).toBe(0);
    }
    if (state === 'consumed') {
      fs.writeFileSync(path.join(root, selection.artifactRelPath), 'notes');
      setCurrentResult(root, selection);
    }
    if (state === 'changed') fs.appendFileSync(path.join(runDir, 'computation/step.py'), '\n# changed');
    const invoke = () => executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath });
    if (state === 'approval') {
      const request = await invoke();
      expect(request.status).toBe('requires_approval');
      if (request.status !== 'requires_approval') throw new Error('missing A3 request');
      const id = request.approval_id;
      expect(await cli('integrity-record', '--approval-id', id, '--modes', 'M1,M3', '--notes', 'Checked fixture inputs')).toBe(0);
      expect(await cli('approve', id)).toBe(0);
      const extra = path.join(runDir, 'approvals', id, 'helper.py');
      fs.writeFileSync(extra, 'pass');
      await expect(invoke()).rejects.toThrow(/changed/);
      fs.unlinkSync(extra);
    }
    if (state === 'pending' || state === 'approval') {
      expect((await invoke()).status).toBe('completed');
    } else {
      const paths = [path.join(root, '.nullius/state.json'), path.join(runDir, 'run_origin.json'),
        path.join(root, 'artifacts/runs/validity_ledger.jsonl')];
      const capture = () => paths.map(p => fs.readFileSync(p));
      const original = capture();
      await expect(invoke()).rejects.toThrow(/fresh run|different|reconstructed|changed|decided|registry/i);
      expect(await cli('trace', 'stamp', runDir)).toBe(1);
      expect(capture()).toEqual(original);
      expect(fs.existsSync(path.join(runDir, 'computation/marker'))).toBe(false);
      expect(fs.existsSync(path.join(runDir, 'computation/execution_status.json'))).toBe(false);
    }
  },
);

it('backfills independent candidates without overwriting an orphan origin or rejecting old names in bulk', () => {
  const original = Buffer.from([0xff, 0x20, 0x41]);
  const orphan = path.join(run('study'), 'run_origin.json');
  fs.writeFileSync(orphan, original);
  for (const id of ['old name', 'other']) fs.mkdirSync(run(id));
  const result = backfillRunOrigins(root);
  expect(result).toMatchObject({ skipped: 2, unbound: 1 });
  expect(fs.readFileSync(orphan)).toEqual(original);
  expect(fs.readdirSync(run('old name'))).toEqual([]);
  expect([...readValidityLedger(root).runs.keys()]).toEqual(['other']);
});

it.each([true, false])('separates generated navigation (tracked %s) from project scripts', async tracked => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-q');
  fs.mkdirSync(path.join(root, 'team'));
  const navigation = ['team/trajectory_index.json', 'team/LATEST.md', 'team/LATEST_TEAM.md',
    'team/LATEST_DRAFT.md', 'artifacts/LATEST.md'];
  if (tracked) for (const name of navigation) fs.writeFileSync(path.join(root, name), 'prior');
  git('add', '.');
  git('-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'commit', '-qm', 'baseline');
  const stamp = () => cli('trace', 'stamp', run('study'));
  expect(await stamp()).toBe(0);
  for (const name of navigation) fs.writeFileSync(path.join(root, name), 'updated');
  expect(await stamp()).toBe(0);
  fs.writeFileSync(path.join(root, 'team/helper.py'), 'pass');
  expect(await stamp()).toBe(1);
});

it('keeps an ignored manual script outside the assurance granted by a clean Git tree', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  // Keep both observations on one clean tracked tree, even when
  // registration updates the project's index between the two runs.
  fs.writeFileSync(path.join(root, '.gitignore'), 'artifacts/\nmanual.py\nproject_index.md\n');
  git('add', '.');
  git('-c', 'user.name=Tester', '-c', 'user.email=t@example.com', 'commit', '-qm', 'baseline');
  const head = git('rev-parse', 'HEAD').trim();
  const script = path.join(root, 'manual.py');
  for (const [id, value] of [['study', 1], ['next', 2]] as const) {
    fs.mkdirSync(run(id), { recursive: true });
    fs.writeFileSync(script, `print(${value})\n`);
    expect(await cli('trace', 'stamp', run(id))).toBe(0);
    const result = execFileSync('python3', [script], { encoding: 'utf8' });
    expect(result.trim()).toBe(String(value));
    fs.writeFileSync(path.join(run(id), 'answer.txt'), result);
    setCurrentResult(root, { runId: id, resultId: id, artifactRelPath: `artifacts/runs/${id}/answer.txt` });
  }
  expect(git('ls-tree', head, '--', 'manual.py')).toBe('');
  const view = buildTraceabilityView(root);
  expect(view.results.current).toHaveLength(2);
  const { runs } = readValidityLedger(root);
  for (const row of view.results.current) {
    expect(runs.get(row.run_id)?.origin).toMatchObject({ baseline_commit: head, binding_quality: 'exact_clean' });
    expect(row).toMatchObject({ checked_workspace_inputs: false, effective_commit: head.slice(0, 12), defective: false });
  }
  expect(renderTraceabilityProse(view).match(/computation inputs not verified/g)).toHaveLength(2);
});

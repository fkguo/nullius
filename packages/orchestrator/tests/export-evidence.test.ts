import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stampRunDirectory } from '../src/run-stamp.js';
import { runCli } from '../src/cli.js';
import { createRunArtifactRef } from '../src/computation/artifact-refs.js';
import { executionHistoryView } from '../src/computation/execution-history.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { sha256File, sha256Text } from '../src/computation/io.js';
import { handleOrchRunExport } from '../src/orch-tools/control.js';
import { handleOrchRunRecordVerification } from '../src/orch-tools/verification.js';
import { appendValidityEvent, buildValidityEvent, validityLedgerPath } from '../src/validity-ledger.js';
import {
  cleanupRegisteredDirs, createManifest, createPythonStep, initRunState,
  makeTmpDir, markA3Satisfied, registerCleanup, writeJson,
} from './executeManifestTestUtils.js';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupRegisteredDirs();
});

function directory() {
  const dir = fs.realpathSync.native(makeTmpDir());
  registerCleanup(dir);
  return dir;
}
function write(root: string, name: string, bytes = 'original') {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return file;
}
function unpack(archive: string) {
  const root = directory();
  execFileSync('unzip', ['-q', archive, '-d', root]);
  return root;
}
async function cli(cwd: string, ...args: string[]) {
  let out = '', err = '';
  expect(await runCli(['export', ...args], { cwd, stdout: text => out += text, stderr: text => err += text })).toBe(0);
  return { out, err };
}
function bundle(root: string, ...args: string[]) {
  return cli(root, '--run-id', 'sample', ...args);
}

describe('archive publication', () => {
  it('protects every run, control area and alias before creating parents or touching existing bytes', async () => {
    const root = directory();
    write(root, 'artifacts/runs/sample/output.txt');
    const other = write(root, 'artifacts/runs/other/output.txt');
    vi.stubEnv('NULLIUS_CONTROL_DIR', 'runtime');
    for (const dir of ['artifacts/runs/other', 'team/runs/other', '.nullius', '.git', 'runtime']) {
      const actual = path.join(root, dir);
      fs.mkdirSync(actual, { recursive: true });
      const alias = path.join(root, 'via');
      fs.symlinkSync(actual, alias, 'dir');
      for (const spelling of [actual, alias]) {
        await expect(bundle(root, '--out', path.join(spelling, 'new', 'file.zip'))).rejects.toThrow(/OVERLAP|READ_ONLY/);
      }
      expect(fs.existsSync(path.join(actual, 'new'))).toBe(false);
      fs.unlinkSync(alias);
    }
    await expect(bundle(root, '--out', other)).rejects.toThrow('OVERLAP');
    const old = write(root, 'old.zip');
    const alias = path.join(root, 'old-alias');
    fs.linkSync(other, alias);
    const linked = path.join(root, 'old-link');
    fs.symlinkSync(old, linked);
    for (const name of [old, alias, linked]) {
      await expect(bundle(root, '--out', name)).rejects.toThrow('EXISTS');
      expect(fs.readFileSync(name, 'utf8')).toBe('original');
      expect(fs.statSync(name).mode & 0o777).toBe(0o600);
    }
    expect(fs.readlinkSync(linked)).toBe(old);
    expect(fs.statSync(other).ino).toBe(fs.statSync(alias).ino);
  });

  it('accepts safe historical spelling and rejects separators, traversal and control characters', async () => {
    const root = directory();
    const id = '历史 记录..一';
    const file = `team/runs/${id}/记录.txt`;
    write(root, file);
    await cli(root, '--run-id', id, '--run-root', 'team/runs');
    const copy = unpack(path.join(root, 'exports', id + '.zip'));
    expect(fs.readFileSync(path.join(copy, file), 'utf8')).toBe('original');
    for (const bad of ['.', '..', '../r', 'one/two', 'one\\two', 'line\nbreak', 'ctl\x7f']) {
      await expect(cli(root, '--run-id', bad)).rejects.toThrow('safe path segment');
    }
  });

  it('never replaces the first archive when duplicate roots select the same default name', async () => {
    const root = directory();
    write(root, 'team/runs/sample/old', 'older');
    write(root, 'artifacts/runs/sample/current', 'newer');
    await bundle(root, '--run-root', 'team/runs');
    const archive = path.join(root, 'exports/sample.zip');
    const digest = sha256File(archive);
    await expect(bundle(root, '--run-root', 'artifacts/runs')).rejects.toThrow('EXISTS');
    expect(sha256File(archive)).toBe(digest);
    expect(fs.readFileSync(path.join(unpack(archive), 'team/runs/sample/old'), 'utf8')).toBe('older');
    await bundle(root, '--run-root', 'artifacts/runs', '--out=exports/another=copy.zip');
    expect(fs.existsSync(path.join(root, 'exports/another=copy.zip'))).toBe(true);
  });

  it('rejects a failing or corrupt compressor and a concurrent destination without leaving a partial file', async () => {
    const root = directory();
    write(root, 'artifacts/runs/sample/result');
    const old = write(root, 'exports/keep.zip');
    const bin = path.join(root, 'bin');
    const realZip = execFileSync('which', ['zip'], { encoding: 'utf8' }).trim();
    vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
    function compressor(script: string) {
      fs.chmodSync(write(bin, 'zip', '#!/bin/sh\n' + script + '\n'), 0o755);
    }
    // Consume the list supplied to zip -@ before returning. Otherwise EPIPE
    // can mask the exit status or prevent validation of the broken archive.
    compressor('cat >/dev/null\nexit 42');
    await expect(bundle(root)).rejects.toThrow('zip failed with status 42');
    await expect(bundle(root, '--out', old)).rejects.toThrow('EXISTS');
    expect(fs.readFileSync(old, 'utf8')).toBe('original');
    compressor(`if [ "$1" = "-sf" ]; then exec "${realZip}" "$@"; fi\ncat >/dev/null\necho broken > "$5"`);
    await expect(bundle(root)).rejects.toThrow('EXPORT_ARCHIVE_INVALID');
    expect(fs.readdirSync(path.dirname(old))).toEqual(['keep.zip']);
    compressor(`if [ "$1" != "-sf" ]; then echo concurrent > exports/sample.zip; fi\nexec "${realZip}" "$@"`);
    await expect(bundle(root)).rejects.toThrow('EXISTS');
    expect(fs.readFileSync(path.join(root, 'exports/sample.zip'), 'utf8')).toBe('concurrent\n');
    expect(fs.readdirSync(path.dirname(old)).sort()).toEqual(['keep.zip', 'sample.zip']);
  });

  it('checks in-place bulk bytes before export, including nested files, independent of Git and store availability', async () => {
    const root = directory();
    const dir = path.join(root, 'artifacts/runs/sample');
    const data = 'demo'.repeat(64_000);
    const digest = sha256Text(data);
    write(root, `.git/nullius/store/sha256/${digest.slice(0, 2)}/${digest}`, data);
    const manifest = path.join(dir, 'bulk_manifest.json');
    const entry = { path: 'payload/[样例].bin', size: data.length, sha256: digest };
    const save = (...entries: unknown[]) => writeJson(manifest, { schema: 'bulk_manifest_v1', entries });
    save(entry);
    await expect(bundle(root)).rejects.toThrow(/EXPORT_BULK_UNAVAILABLE.*verify.*materialize/);
    write(dir, entry.path, data.toUpperCase());
    await expect(bundle(root)).rejects.toThrow(/mismatched bulk/);
    const file = write(dir, entry.path, data);
    save(entry, entry);
    await expect(bundle(root)).rejects.toThrow(/repeated/);
    save({ ...entry, size: entry.size + 1 });
    await expect(bundle(root)).rejects.toThrow(/mismatched/);
    save({ ...entry, path: '../foreign' });
    await expect(bundle(root)).rejects.toThrow(/EXPORT_BULK_UNAVAILABLE/);
    save(entry);
    write(dir, 'empty', '');
    expect((await bundle(root)).err).toBe('');
    expect(sha256File(path.join(unpack(path.join(root, 'exports/sample.zip')), 'artifacts/runs/sample', entry.path))).toBe(digest);
    fs.unlinkSync(file);
    const old = path.join(root, 'team/runs/sample');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.renameSync(dir, old);
    const before = sha256File(path.join(old, 'bulk_manifest.json'));
    const partial = await bundle(root, '--run-root', 'team/runs', '--out', 'history.zip');
    expect(partial.err).toContain('EXPORT_PARTIAL');
    expect(partial.out).not.toContain('[ok]');
    const copy = unpack(path.join(root, 'history.zip'));
    expect(sha256File(path.join(copy, 'team/runs/sample/bulk_manifest.json'))).toBe(before);
    await expect(cli(copy, '--check-snapshot', '.')).rejects.toThrow('EXPORT_PARTIAL');
    expect(sha256File(path.join(old, 'bulk_manifest.json'))).toBe(before);
    expect(fs.existsSync(path.join(old, entry.path))).toBe(false);
  });

  it('checks only the selected records in a pre-existing run-root manifest', async () => {
    const root = directory();
    write(root, 'artifacts/runs/sample/notes.txt');
    const entry = { size: 4, sha256: sha256Text('data') };
    writeJson(path.join(root, 'artifacts/runs/bulk_manifest.json'), {
      schema: 'bulk_manifest_v1', entries: [{ ...entry, path: 'sample/file' }, { ...entry, path: 'another/missing' }],
    });
    await expect(bundle(root)).rejects.toThrow(/missing.*sample\/file/);
    write(root, 'artifacts/runs/sample/file', 'data');
    await bundle(root);
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    expect(fs.readdirSync(path.join(copy, 'artifacts/runs'))).toEqual(['sample']);
  });

  it('MCP exposes top-level truncation without implying that nested files were counted', async () => {
    const root = directory();
    for (let i = 0; i < 49; i++) write(root, 'artifacts/runs/sample/' + i);
    write(root, 'artifacts/runs/sample/nested/value');
    const summary = async () => await handleOrchRunExport({
      project_root: root, _confirm: true, include_artifacts: true, include_state: false,
    }) as { artifact_runs: { files: string[] }[] };
    expect((await summary()).artifact_runs[0]).toMatchObject({ recursive: false, top_level_count: 50, truncated: false });
    write(root, 'artifacts/runs/sample/extra');
    const run = (await summary()).artifact_runs[0]!;
    expect(run.files).toHaveLength(50);
    expect(run).toMatchObject({ recursive: false, top_level_count: 51, truncated: true });
  });
});

const checker = String.raw`import hashlib, json, sys
from pathlib import Path
raw = Path(sys.argv[sys.argv.index('--nullius-request')+1]).read_bytes()
r = json.loads(raw)
target, = r['output_targets']
data = Path(target['path']).read_bytes()
def accept(value):
    return value == (b'yes' if r['quantity_id'] == 'text' else b'yes\n')
ok = accept(data)
v = {k: r[k] for k in ['schema_version','check_kind','quantity_id','layer_id','disputed_dimensions']}
v.update(request_sha256=hashlib.sha256(raw).hexdigest(), status='pass' if ok else 'fail', summary='Checked fixture.',
         consumed_output_observations=[dict(**target, sha256=hashlib.sha256(data).hexdigest())],
         negative_control_results=[dict(control_id='changed', status='fail' if accept(b'no') else 'pass')])
Path(sys.argv[sys.argv.index('--nullius-verdict')+1]).write_text(json.dumps(v))
raise SystemExit(0 if ok else 1)
`;

async function computation(fail = false, portable = false) {
  const root = directory();
  const runId = 'sample';
  const runDir = path.join(root, 'artifacts/runs', runId);
  const manager = initRunState(root, runId);
  markA3Satisfied(manager, 'A3-0001');
  createPythonStep(runDir, 'emit.py', fail ? 'raise SystemExit(7)\n' : "from pathlib import Path\nPath('value').write_text('yes')\n");
  const args = portable ? [write(runDir, 'computation/input.txt')] : [];
  const check = portable ? write(runDir, 'computation/pre.py', 'pass\n') : '';
  const manifestPath = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'emit.py', tool: 'python', args },
    ...(portable ? { preflight: ['python3', check, '{entry}'] } : {}),
    steps: [{ id: 'emit', tool: 'python', script: 'emit.py', args, expected_outputs: ['value'] }],
    environment: { platform: 'any' }, dependencies: {},
  });
  const result = await executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath });
  expect(result.status).toBe(fail ? 'failed' : 'completed');
  const manifest = createRunArtifactRef(runId, runDir, manifestPath, 'reference');
  if (portable) write(runDir, 'helper.py', 'PASS = True\n');
  write(runDir, 'check.py', (portable ? 'from helper import PASS\n' : '') + checker);
  const verify = (quantity: string, supersedes?: string, reference = manifest) => handleOrchRunRecordVerification({
    project_root: root, run_id: runId, checker_runtime: 'python3', checker_path: 'check.py',
    ...(portable ? { checker_helper_paths: ['helper.py'] } : {}),
    check_kind: 'decisive_verification', summary: 'Checked fixture.', evidence_paths: ['computation/value'],
    quantity_id: quantity, disputed_dimensions: ['contents'], layer_id: 'format', confidence_level: 'high',
    reference_provenance: [{ reference_id: 'declared', uri: reference.uri, sha256: reference.sha256 }],
    required_negative_control_ids: ['changed'], status: quantity === 'text' ? 'passed' : 'failed',
    ...(supersedes ? { supersedes_check_run_uri: supersedes, supersession_reason: 'Repeat with the same scope' } : {}),
  }) as Promise<{ check_run_uri: string }>;
  return { root, runDir, manager, verify };
}

describe('read-only offline evidence', () => {
  it('checks local reference bytes before a checker starts, on status and on export', async () => {
    const { root, runDir, verify } = await computation();
    const file = write(runDir, 'refs/source', 'trusted');
    const ref = createRunArtifactRef('sample', runDir, file, 'reference');
    await expect(verify('text', undefined, { ...ref, sha256: 'a'.repeat(64) })).rejects.toThrow(/reference.*hash/i);
    expect(fs.existsSync(path.join(runDir, 'artifacts/validation-chain'))).toBe(false);
    await verify('text', undefined, ref);
    expect(executionHistoryView(root).included[0]?.recorded_decisive_checks).toBe('passed');
    expect((await bundle(root)).err).toBe('');
    fs.writeFileSync(file, 'changed');
    expect(executionHistoryView(root).included[0]).toMatchObject({
      recorded_decisive_checks: 'unknown', verification_index_error: expect.stringMatching(/reference.*hash/i),
    });
    expect((await bundle(root, '--out', 'bad.zip')).err).toMatch(/EXPORT_PARTIAL.*reference.*hash/i);
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    fs.writeFileSync(path.join(copy, path.relative(root, file)), 'changed');
    const snapshotPath = path.join(copy, 'run-evidence.json');
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    snapshot.files.find((entry: {path: string}) => entry.path === path.relative(root, file)).sha256 = sha256Text('changed');
    writeJson(snapshotPath, snapshot);
    await expect(cli(copy, '--check-snapshot', '.')).rejects.toThrow(/reference.*hash/i);
  });

  it('checks relocated workspace and checker paths without trusting bytes from the original project', async () => {
    const { root, runDir, verify } = await computation(false, true);
    await verify('text');
    const moved = directory();
    fs.cpSync(root, moved, { recursive: true });
    const prefix = path.relative(root, runDir);
    const status = () => executionHistoryView(moved).included[0];
    const receipt = 'computation/execution_status.json';
    const original = sha256File(path.join(runDir, receipt));
    fs.writeFileSync(path.join(runDir, 'computation/pre.py'), 'raise SystemExit(1)');
    expect(status()).toMatchObject({ recorded_decisive_checks: 'passed', verification_index_error: null });
    expect((await bundle(moved)).err).toBe('');
    const copy = unpack(path.join(moved, 'exports/sample.zip'));
    expect(JSON.parse((await cli(copy, '--check-snapshot', '.')).out).verification_records).toMatchObject([{ recorded_status: 'passed' }]);
    for (const name of ['computation/input.txt', 'computation/pre.py', 'check.py', 'helper.py']) {
      const file = path.join(moved, prefix, name);
      const bytes = fs.readFileSync(file);
      fs.appendFileSync(file, ' ');
      expect(status()?.recorded_decisive_checks, name).toBe('unknown');
      expect((await bundle(moved, '--out', path.basename(name) + '.zip')).err).toMatch(/EXPORT_PARTIAL/);
      fs.writeFileSync(file, bytes);
      expect(status()?.recorded_decisive_checks).toBe('passed');
    }
    expect(sha256File(path.join(moved, prefix, receipt))).toBe(original);
    expect(fs.existsSync(path.join(moved, '.git'))).toBe(false);
  });
  it('keeps an unstamped historical withdrawal only while the run identity is unique', async () => {
    const root = directory();
    const file = write(root, 'team/runs/sample/notes.txt');
    const io = { cwd: root, stdout: () => {}, stderr: () => {} };
    expect(await runCli(['trace', 'void', 'sample', '--reason', 'withdrawn'], io)).toBe(0);
    write(root, 'artifacts/runs/other/file');
    appendValidityEvent(root, buildValidityEvent({ run_id: 'other', event: 'void', actor: 'fixture', reason: 'unrelated' }));
    const before = sha256File(validityLedgerPath(root));
    const { out, err } = await bundle(root);
    expect(err).toBe('');
    const hash = /snapshot_sha256: ([a-f0-9]{64})/.exec(out)![1]!;
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    const checked = JSON.parse((await cli(copy, '--check-snapshot', '.', '--snapshot-sha256', hash)).out);
    expect(checked).toMatchObject({
      validity_at_export: 'void', reason: 'withdrawn', origin_event_id: null, binding_quality: null,
      execution: null, verification_records: [],
    });
    expect(fs.readFileSync(path.join(copy, 'run-evidence.json'), 'utf8')).not.toContain('unrelated');
    write(root, 'artifacts/runs/sample/another.txt');
    for (const [i, source] of ['team/runs', 'artifacts/runs'].entries()) {
      const name = 'ambiguous-' + i + '.zip';
      expect((await bundle(root, '--run-root', source, '--out', name)).err).toMatch(/EXPORT_PARTIAL.*ambiguous/);
      const partial = unpack(path.join(root, name));
      expect(JSON.parse(fs.readFileSync(path.join(partial, 'run-evidence.json'), 'utf8')).validity_events).toEqual([]);
      await expect(cli(partial, '--check-snapshot', '.')).rejects.toThrow('EXPORT_PARTIAL');
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(sha256File(validityLedgerPath(root))).toBe(before);
  });

  it('keeps a manual origin without claiming execution or granting a verification', async () => {
    const root = directory();
    write(root, 'artifacts/runs/sample/notes.txt');
    const stamp = stampRunDirectory(root, 'artifacts/runs/sample', { actor: 'operator' });
    if (stamp.kind !== 'stamped') throw new Error('expected the manual fixture to be stamped');
    expect((await bundle(root)).err).toBe('');
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    expect(JSON.parse((await cli(copy, '--check-snapshot', '.')).out)).toMatchObject({
      origin_event_id: stamp.origin.event_id, binding_quality: 'unbound', validity_at_export: 'active',
      execution: null, verification_records: [],
    });
    write(copy, 'artifacts/runs/sample/notes.txt', 'changed');
    await expect(cli(copy, '--check-snapshot', '.')).rejects.toThrow('EXPORT_SNAPSHOT_MISMATCH');
  });

  it('distinguishes a recorded closure from corrupt or completed evidence', async () => {
    const root = directory();
    write(root, 'artifacts/runs/sample/notes.txt');
    const runDir = 'artifacts/runs/sample';
    expect(stampRunDirectory(root, runDir, { actor: 'operator' }).kind).toBe('stamped');
    expect(await runCli(['trace', 'retry', runDir, '--record-only', '--reason', 'interrupted'],
      { cwd: root, stdout() {}, stderr() {} })).toBe(0);
    expect((await bundle(root)).err).toBe('');
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    expect(JSON.parse((await cli(copy, '--check-snapshot', '.')).out)).toMatchObject({
      attempt_closed: true, execution: null, verification_records: [],
    });
    expect(stampRunDirectory(root, runDir, { actor: 'operator' }).kind).toBe('rejected');
  });

  it('refuses to downgrade missing native terminal evidence to manual history', async () => {
    const { root, runDir, manager } = await computation();
    await bundle(root);
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    const note = path.join(copy, 'run-evidence.json');
    writeJson(note, { ...JSON.parse(fs.readFileSync(note, 'utf8')), terminal: null });
    await expect(cli(copy, '--check-snapshot', '.')).rejects.toThrow(/terminal event/);
    fs.unlinkSync(path.join(runDir, 'computation/execution_status.json'));
    fs.unlinkSync(path.join(runDir, 'artifacts/computation_result_v1.json'));
    fs.unlinkSync(manager.ledgerPath);
    expect((await bundle(root, '--out', 'partial.zip')).err).toMatch(/EXPORT_PARTIAL.*terminal event/);
    await expect(cli(unpack(path.join(root, 'partial.zip')), '--check-snapshot', '.')).rejects.toThrow('EXPORT_PARTIAL');
  });

  it('binds both outcomes, excluding other runs, and rejects modified bytes, missing commits or mismatched origins', async () => {
    const { root, runDir, manager, verify } = await computation();
    await verify('text');
    await verify('newline');
    const unrelated = 'unrelated-run-marker';
    fs.appendFileSync(manager.ledgerPath, JSON.stringify({ run_id: unrelated, event_type: 'execution_completed' }) + '\n');
    write(root, 'artifacts/runs/other/output', unrelated);
    appendValidityEvent(root, buildValidityEvent({ run_id: 'sample', event: 'void', actor: 'tester', reason: 'withdrawn' }));
    const hashes = [manager.ledgerPath, validityLedgerPath(root), path.join(runDir, 'artifacts/computation_result_v1.json')];
    const original = hashes.map(sha256File);
    const { out, err } = await bundle(root);
    expect(err).toBe('');
    expect(hashes.map(sha256File)).toEqual(original);
    const hash = /snapshot_sha256: ([a-f0-9]{64})/.exec(out)![1]!;
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    expect(fs.readdirSync(copy).sort()).toEqual(['artifacts', 'run-evidence.json']);
    expect(fs.readdirSync(path.join(copy, 'artifacts/runs'))).toEqual(['sample']);
    const note = path.join(copy, 'run-evidence.json');
    const text = fs.readFileSync(note, 'utf8');
    expect(text).not.toContain(unrelated);
    expect(text).not.toContain(root);
    const inaccessible = root + '-unavailable';
    fs.renameSync(root, inaccessible);
    registerCleanup(inaccessible);
    const read = async (...args: string[]) => JSON.parse((await cli(copy, '--check-snapshot', '.', ...args)).out);
    const snapshot = await read('--snapshot-sha256', hash);
    expect(snapshot).toMatchObject({
      consistency: 'matches_supplied_digest', validity_at_export: 'void', binding_quality: 'unbound',
      verification_records: [{ recorded_status: 'passed' }, { recorded_status: 'failed' }],
    });
    expect((await read()).consistency).toBe('internal_only');
    await expect(read('--snapshot-sha256', '0'.repeat(64))).rejects.toThrow('EXPORT_SNAPSHOT_MISMATCH');
    for (const edit of [
      (s: any) => { s.terminal.details.origin_event_id = 'wrong'; },
      (s: any) => { s.verifications.shift(); },
      (s: any) => { s.verifications[1].run_id = 'other'; },
      (s: any) => { s.verifications[0].details.verification_index_sha256 = 'b'.repeat(64); },
      (s: any) => { s.validity_events = []; },
      (s: any) => { s.files[0].path = 'artifacts/runs/sample/../../../secret'; },
    ]) {
      const next = JSON.parse(text);
      edit(next);
      writeJson(note, next);
      await expect(read()).rejects.toThrow();
    }
    fs.writeFileSync(note, text);
    fs.appendFileSync(path.join(copy, 'artifacts/runs/sample/computation/value'), 'changed');
    await expect(read('--snapshot-sha256', hash)).rejects.toThrow('EXPORT_SNAPSHOT_MISMATCH');
    expect(fs.existsSync(path.join(copy, '.nullius'))).toBe(false);
  });

  it('keeps superseded checks as historical receipts and marks incomplete source ledgers in both outputs', async () => {
    const { root, verify, manager } = await computation();
    const old = await verify('newline');
    await verify('newline', old.check_run_uri);
    const original = fs.readFileSync(manager.ledgerPath, 'utf8');
    expect((await bundle(root)).err).toBe('');
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    const checked = JSON.parse((await cli(copy, '--check-snapshot', '.')).out);
    expect(checked.verification_records).toMatchObject([
      { recorded_status: 'failed', superseded: true }, { recorded_status: 'failed', superseded: false },
    ]);
    const events = original.trim().split('\n').map(s => JSON.parse(s));
    for (const [i, rows] of [
      events.filter(row => row.details?.check_run_uri !== old.check_run_uri),
      events.filter(row => row.event_type !== 'execution_completed'), [],
    ].entries()) {
      const name = 'partial-' + i + '.zip';
      fs.writeFileSync(manager.ledgerPath, rows.map(row => JSON.stringify(row)).join('\n'));
      const exported = await bundle(root, '--out', name);
      expect(exported.out).toContain('[partial]');
      expect(exported.err).toContain('EXPORT_PARTIAL');
      const partial = unpack(path.join(root, name));
      await expect(cli(partial, '--check-snapshot', '.')).rejects.toThrow('EXPORT_PARTIAL');
    }
  });

  it('checks retained scripts before packaging a completed run, even without a verification attempt', async () => {
    const { root, runDir } = await computation();
    write(runDir, 'computation/notes', 'unrelated');
    expect((await bundle(root)).err).toBe('');
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    expect(JSON.parse((await cli(copy, '--check-snapshot', '.')).out)).toMatchObject({
      execution: 'completed', verification_records: [],
    });
    write(runDir, 'computation/emit.py', 'print(0)');
    const changed = await bundle(root, '--out', 'changed.zip');
    expect(changed.err).toMatch(/EXPORT_PARTIAL: .*retained input changed/);
    const changedCopy = unpack(path.join(root, 'changed.zip'));
    await expect(cli(changedCopy, '--check-snapshot', '.')).rejects.toThrow('EXPORT_PARTIAL');
  });

  it('distinguishes a committed failed execution from a failed verification', async () => {
    const { root } = await computation(true);
    expect((await bundle(root)).err).toBe('');
    const copy = unpack(path.join(root, 'exports/sample.zip'));
    expect(JSON.parse((await cli(copy, '--check-snapshot', '.')).out)).toMatchObject({
      execution: 'failed', verification_records: [],
    });
  });
});

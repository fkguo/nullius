import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { _setAtomicWriteAuditHook, mintUlid } from '@nullius/shared';
import { runCli } from '../src/cli.js';
import { runTraceCommand, type TraceParsed } from '../src/cli-trace.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { setCurrentResult, validateResultRegistry } from '../src/result-registry.js';
import { computeRunIndexProjection } from '../src/run-index.js';
import { openRetryAttempt } from '../src/run-stamp.js';
import { CHAIN_PROPOSAL_RELATIVE_PATH, confirmRoundChains } from '../src/trace-backfill.js';
import { buildTraceabilityView, renderTraceabilityProse } from '../src/traceability-view.js';
import { appendValidityEvent, buildValidityEvent, readValidityLedger, validityLedgerPath } from '../src/validity-ledger.js';
import { createManifest, createPythonStep, initRunState, markA3Satisfied } from './executeManifestTestUtils.js';

let root: string;
const index = () => path.join(root, 'project_index.md');
const run = (id: string) => path.join(root, 'artifacts/runs', id);
const history = (id: string) => path.join(root, 'team/runs', id);
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const files = () => [index(), validityLedgerPath(root)].map(file => fs.existsSync(file) ? digest(fs.readFileSync(file)) : null);
const selection = { resultId: 'value', runId: 'consumer', artifactRelPath: 'artifacts/runs/producer/value.txt' };
const source = 'producer@' + digest('169');
const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { cwd: root, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), err, out };
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-provenance-'));
  fs.writeFileSync(index(), [
    '<!-- RESULT_REGISTRY_START -->',
    '| Result ID | Description & artifact | Artifact SHA-256 | Current run | Supersedes | Superseded by |',
    '|---|---|---|---|---|---|',
    '<!-- RESULT_REGISTRY_END -->', '',
  ].join('\n'));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function stamp(id: string): void {
  fs.mkdirSync(run(id), { recursive: true });
  const eventId = mintUlid();
  appendValidityEvent(root, buildValidityEvent({
    event: 'stamp', run_id: id, actor: 'test', event_id: eventId,
    stamp: { schema_id: 'run_origin_v1', run_id: id, event_id: eventId,
      captured_at_utc: '2026-08-01T00:00:00Z', binding_quality: 'exact_clean',
      baseline_commit: 'a'.repeat(40), dirty: { tracked_modified: 0, untracked_count: 0 } },
  }));
}
function trace(action: 'void' | 'supersede' | 'reinstate', target: string, by: string | null = null, scope: string | null = null) {
  const parsed: TraceParsed = { action, target, by, scope, actor: 'test', reason: 'test', eventId: null, recordOnly: false, deps: {} };
  const output = io();
  return { code: runTraceCommand(root, parsed, output), err: output.err.join('') };
}

describe('validity writes and historical reads', () => {
  it('rejects ambiguous targets and successors independent of spelling and rechecks at append', () => {
    stamp('shared');
    stamp('unique');
    fs.mkdirSync(history('shared'), { recursive: true });
    fs.writeFileSync(path.join(history('shared'), 'original'), 'unchanged');
    const before = files();
    for (const id of ['shared', 'artifacts/runs/shared/', './team/runs/shared', history('shared'), run('shared')]) {
      for (const call of [() => trace('void', id), () => trace('reinstate', id),
        () => trace('supersede', id, 'unique'), () => trace('supersede', 'unique', id)]) {
        expect(call()).toMatchObject({ code: 1, err: expect.stringContaining('RUN_ID_AMBIGUOUS') });
        expect(files()).toEqual(before);
      }
    }
    expect(() => appendValidityEvent(root, buildValidityEvent({
      event: 'supersede', run_id: 'unique', by_run_id: 'shared', reason: 'test', actor: 'test',
    }))).toThrow('RUN_ID_AMBIGUOUS');
    expect(files()).toEqual(before);
    expect(fs.readFileSync(path.join(history('shared'), 'original'), 'utf8')).toBe('unchanged');
    expect(trace('void', 'unknown').code).toBe(1);
    fs.mkdirSync(history('archived'), { recursive: true });
    expect(trace('void', history('archived')).code).toBe(0);
    fs.rmdirSync(history('archived'));
    expect(trace('reinstate', 'archived').code).toBe(0);
    expect(trace('void', 'unique').code).toBe(0);
  });

  it('requires known successors when confirming a hand-edited chain proposal', () => {
    stamp('a');
    fs.writeFileSync(path.join(root, CHAIN_PROPOSAL_RELATIVE_PATH), JSON.stringify({
      proposals: [{ slug: 'test', supersede: [{ old_run_id: 'a', new_run_id: 'missing' }] }],
    }));
    const before = files();
    expect(() => confirmRoundChains(root, 'test')).toThrow(/no run directory/);
    expect(files()).toEqual(before);
    stamp('missing');
    expect(confirmRoundChains(root, 'test').appended).toBe(1);
  });

  it('rejects normalized self-replacement and closes no effective supersession cycle', () => {
    for (const id of ['a', 'b', 'c']) stamp(id);
    for (const [from, to] of [['a', 'a'], ['b', 'a'], ['c', 'a']] as const) {
      if (from === 'b') expect(trace('supersede', 'a', 'b').code).toBe(0);
      if (from === 'c') expect(trace('supersede', 'b', 'c').code).toBe(0);
      const before = files();
      expect(trace('supersede', from, run(to))).toMatchObject({ code: 1, err: expect.stringMatching(/cycle|itself/) });
      expect(files()).toEqual(before);
    }
    expect(trace('supersede', 'c', 'a', 'partial').code).toBe(0);
    expect(trace('reinstate', 'a').code).toBe(0);
    expect(trace('supersede', 'c', 'a').code).toBe(0);
    const view = readValidityLedger(root);
    expect(view.runs.get('c')).toMatchObject({ superseded_by: 'a', scoped_annotations: [{ scope: 'partial' }] });
    expect(view.runs.get('a')?.validity).toBe('active');
  });

  it('quarantines only the members of a pre-existing merged cycle and preserves its lines', () => {
    for (const id of ['a', 'b', 'c', 'd']) stamp(id);
    for (const [oldId, by] of [['a', 'b'], ['b', 'a']] as const) {
      fs.appendFileSync(validityLedgerPath(root), JSON.stringify(buildValidityEvent({
        event: 'supersede', run_id: oldId, by_run_id: by, actor: 'test', reason: 'branch',
      })) + '\n');
    }
    const before = files();
    const view = buildTraceabilityView(root);
    expect(view.runs.no_authoritative_identity.sort()).toEqual(['a', 'b']);
    expect(renderTraceabilityProse(view)).toMatch(/cycle.*a.*b/i);
    expect(files()).toEqual(before);
    expect(trace('supersede', 'c', 'b').code).toBe(1);
    expect(trace('supersede', 'c', 'd').code).toBe(0);
    expect(trace('reinstate', 'a').code).toBe(0);
    expect(buildTraceabilityView(root).runs.no_authoritative_identity).toEqual([]);
  });
});

describe('current result ownership', () => {
  beforeEach(() => {
    stamp('consumer');
    stamp('producer');
    fs.writeFileSync(path.join(run('producer'), 'value.txt'), '169');
  });

  it('checks both roots before publication and preserves ambiguous rows for diagnosis', () => {
    const item = { ...selection, runId: 'producer' };
    const before = files();
    let fd: number | undefined;
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'open' && event.path.includes('project_index.md') && event.path.includes('.tmp')) fd = event.fd;
      if (event.kind === 'write' && event.fd === fd) fs.mkdirSync(history('producer'), { recursive: true });
    });
    try { expect(() => setCurrentResult(root, item)).toThrow(/ambiguous/i); } finally { restore(); }
    expect(() => setCurrentResult(root, item)).toThrow(/ambiguous/i);
    expect(files()).toEqual(before);
    fs.rmdirSync(history('producer'));
    setCurrentResult(root, item);
    expect(validateResultRegistry(root).issues).toEqual([]);
    fs.mkdirSync(history('producer'));
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_run_ambiguous');
    fs.writeFileSync(path.join(root, 'note.md'), 'project-level note');
    setCurrentResult(root, { ...selection, resultId: 'note', artifactRelPath: 'note.md' });
    expect([...validateResultRegistry(root).defective_result_ids]).toEqual(['value']);
  });

  it('refuses unstated or invalid dependencies and diagnoses a hand-edited wrong run', () => {
    const before = files();
    expect(() => setCurrentResult(root, { ...selection, artifactRelPath: './artifacts//runs/producer/./value.txt' })).toThrow(/source/);
    expect(() => setCurrentResult(root, { ...selection, source: 'producer@' + digest('61') })).toThrow(/SHA-256/);
    expect(() => setCurrentResult(root, { ...selection, source: 'other@' + digest('169') })).toThrow(/source/);
    expect(files()).toEqual(before);
    setCurrentResult(root, { ...selection, runId: 'producer' });
    fs.writeFileSync(index(), fs.readFileSync(index(), 'utf8').replace('producer @ ', 'consumer @ '));
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_source_mismatch');
    expect(trace('void', 'producer').code).toBe(0);
    const withdrawn = files();
    expect(() => setCurrentResult(root, selection)).toThrow(/source/);
    expect(() => setCurrentResult(root, { ...selection, source })).toThrow(/void/);
    expect(files()).toEqual(withdrawn);
  });

  it('records an explicit source via the CLI, follows both run states and rechecks the digest on reinstatement', async () => {
    const output = io();
    const command = ['result', 'set-current', 'value', '--run', 'consumer', '--artifact', selection.artifactRelPath, '--source', source];
    expect(await runCli(command, output)).toBe(0);
    expect(output.out.join('')).toContain('producer');
    expect(validateResultRegistry(root).issues).toEqual([]);
    expect(buildTraceabilityView(root).results.current[0]).toMatchObject({
      run_id: 'consumer', source: { run_id: 'producer', origin_event_id: expect.any(String) }, defective: false,
    });
    expect(openRetryAttempt(root, run('producer'), { actor: 'test', reason: 'retry' })).toMatchObject({
      kind: 'rejected', message: expect.stringMatching(/results registry/),
    });
    expect(trace('void', 'producer').code).toBe(0);
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_source_not_active');
    expect(computeRunIndexProjection(root).families.flatMap(f => f.current_results)[0]?.defective).toBe(true);
    expect(trace('reinstate', 'producer').code).toBe(0);
    expect(validateResultRegistry(root).issues).toEqual([]);
    fs.writeFileSync(path.join(run('producer'), 'value.txt'), '61');
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_artifact_mutated');
    expect(await runCli(command, io())).toBe(1);
  });
});

async function nativeOutput(preexisting = false) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'artifacts/\n.nullius/\n');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const runId = 'native';
  const runDir = run(runId);
  markA3Satisfied(initRunState(root, runId), 'A3-0001');
  createPythonStep(runDir, 'square.py', "from pathlib import Path\nPath('value').write_text(str(13**2))\n");
  createManifest(runDir, {
    schema_version: 1,
    entry_point: { tool: 'python', script: 'square.py' },
    steps: [{ id: 'square', tool: 'python', script: 'square.py', expected_outputs: ['value'] }],
    environment: { python_version: '3.11', platform: 'any' }, dependencies: {},
  });
  const workspace = path.join(runDir, 'relocated');
  fs.renameSync(path.join(runDir, 'computation'), workspace);
  const file = path.join(workspace, 'value');
  if (preexisting) fs.writeFileSync(file, '71');
  const result = await executeComputationManifest({ projectRoot: root, runId, runDir, manifestPath: path.join(workspace, 'manifest.json') });
  expect(result.status).toBe(preexisting ? 'failed' : 'completed');
  expect(fs.readFileSync(file, 'utf8')).toBe(preexisting ? '71' : '169');
  const input = { resultId: 'value', runId, artifactRelPath: path.relative(root, file) };
  return { file, input, workspace, terminal: path.join(runDir, 'artifacts/computation_result_v1.json') };
}

describe('native result registration', () => {
  it('cannot archive a live execution or race a registration', async () => {
    const { input, workspace } = await nativeOutput();
    const before = files();
    const lock = path.join(root, '.nullius/native-execution.lock');
    fs.writeFileSync(lock, 'live');
    const output = io();
    const retry = () => runTraceCommand(root, { action: 'retry', target: path.dirname(workspace),
      by: null, scope: null, actor: 'test', reason: 'stall', eventId: null, recordOnly: false, deps: {} }, output);
    expect(() => retry()).toThrow(/locked/);
    expect(fs.readFileSync(lock, 'utf8')).toBe('live');
    fs.unlinkSync(lock);
    const carrier = index() + '.lock';
    fs.writeFileSync(carrier, 'live');
    expect(() => openRetryAttempt(root, path.dirname(workspace), { reason: 'stall' })).toThrow(/locked/);
    expect(fs.readFileSync(carrier, 'utf8')).toBe('live');
    expect(files()).toEqual(before);
    fs.unlinkSync(carrier);
    expect(setCurrentResult(root, input).row.artifact_sha256).toBe(digest('169'));
  });

  it('never downgrades a known native workspace to manual evidence when receipts disappear together', async () => {
    const { input, file, workspace, terminal } = await nativeOutput();
    setCurrentResult(root, input);
    const before = files();
    for (const evidence of [terminal, path.join(workspace, 'manifest.json'), path.join(workspace, 'execution_status.json')]) {
      fs.renameSync(evidence, evidence + '.saved');
    }
    expect(validateResultRegistry(root).defective_result_ids.has(input.resultId)).toBe(true);
    fs.writeFileSync(file, '61');
    expect(() => setCurrentResult(root, input)).toThrow(/production/);
    expect(files()).toEqual(before);
    const note = path.join(run(input.runId), 'note.txt');
    fs.writeFileSync(note, 'Independent observation');
    expect(setCurrentResult(root, { ...input, resultId: 'note', artifactRelPath: path.relative(root, note) }).row.result_id).toBe('note');
  });

  it('rejects pre-existing outputs after failed execution without touching either carrier', async () => {
    const { input } = await nativeOutput(true);
    const before = files();
    expect(() => setCurrentResult(root, input)).toThrow(/production/);
    expect(files()).toEqual(before);
  });

  it('checks the attempt identity even after rehashing status and the terminal snapshot reference', async () => {
    const { input, workspace, terminal } = await nativeOutput();
    setCurrentResult(root, input);
    const before = files();
    const statusFile = path.join(workspace, 'execution_status.json');
    const original = fs.readFileSync(statusFile);
    const receipt = fs.readFileSync(terminal, 'utf8');
    const result = JSON.parse(receipt);
    const status = JSON.parse(original.toString());
    status.origin_event_id = mintUlid();
    fs.writeFileSync(statusFile, JSON.stringify(status));
    const statusRef = result.produced_artifact_refs.find((ref: { kind: string }) => ref.kind === 'execution_status');
    statusRef.sha256 = digest(fs.readFileSync(statusFile));
    statusRef.size_bytes = fs.statSync(statusFile).size;
    fs.writeFileSync(terminal, JSON.stringify(result));
    expect(() => setCurrentResult(root, input)).toThrow(/attempt/);
    expect(validateResultRegistry(root).defective_result_ids.has('value')).toBe(true);
    fs.writeFileSync(statusFile, original);
    const conflict = JSON.parse(receipt);
    const post = conflict.produced_artifact_refs.find((ref: { uri: string }) => ref.uri.endsWith('post_snapshot_v1.json'));
    post.sha256 = digest('conflicting evidence');
    fs.writeFileSync(terminal, JSON.stringify(conflict));
    expect(() => setCurrentResult(root, input)).toThrow(/snapshot/);
    expect(validateResultRegistry(root).defective_result_ids.has('value')).toBe(true);
    expect(files()).toEqual(before);
    fs.writeFileSync(terminal, receipt);
    expect(validateResultRegistry(root).issues).toEqual([]);
  });

  it('verifies native evidence before first selection, update and every read including hand-edited hashes', async () => {
    const { input, file, workspace, terminal } = await nativeOutput();
    const before = files();
    fs.writeFileSync(file, '61');
    expect(() => setCurrentResult(root, input)).toThrow(/production/);
    expect(files()).toEqual(before);
    fs.writeFileSync(file, '169');
    expect(setCurrentResult(root, input).row.artifact_sha256).toBe(digest('169'));
    expect(validateResultRegistry(root).issues).toEqual([]);
    const registered = files();
    fs.writeFileSync(file, '61');
    expect(() => setCurrentResult(root, input)).toThrow(/production/);
    expect(files()).toEqual(registered);
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_artifact_mutated');
    fs.writeFileSync(index(), fs.readFileSync(index(), 'utf8').replace(digest('169'), digest('61')));
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_production_mismatch');
    fs.writeFileSync(file, '169');
    fs.writeFileSync(index(), fs.readFileSync(index(), 'utf8').replace(digest('61'), digest('169')));
    for (const evidence of [terminal, path.join(workspace, 'manifest.json'), path.join(workspace, 'execution_status.json'),
      path.join(workspace, 'logs/square/post_snapshot_v1.json')]) {
      const bytes = fs.readFileSync(evidence);
      fs.unlinkSync(evidence);
      expect(() => setCurrentResult(root, input)).toThrow(/production/);
      expect(validateResultRegistry(root).defective_result_ids.has('value')).toBe(true);
      fs.writeFileSync(evidence, bytes);
    }
    expect(validateResultRegistry(root).issues).toEqual([]);
    fs.unlinkSync(file);
    expect(validateResultRegistry(root).issues.map(issue => issue.code)).toContain('result_artifact_missing');
    expect(() => setCurrentResult(root, input)).toThrow(/does not exist/);
  });
});

describe('registration and human-readable destinations', () => {
  it('keeps literal names distinct from URI syntax even on re-selection', () => {
    stamp('a');
    for (const [name, href] of [
      ['raw one', 'raw%20one'], ['raw%20one', 'raw%2520one'],
      ['raw(one)#?%2F', 'raw%28one%29%23%3F%252F'], ['λ & q', '%CE%BB%20%26%20q'],
    ] as const) {
      fs.writeFileSync(path.join(run('a'), name), name);
      const artifactRelPath = 'artifacts/runs/a/' + name;
      const description = name === 'raw one' ? 'raw `[hint](x)` [open](artifacts/runs/a/raw%20one)' : undefined;
      const { row } = setCurrentResult(root, { resultId: 'r', runId: 'a', artifactRelPath, description });
      expect(row.description).toBe('raw `[hint](x)` [open](artifacts/runs/a/' + href + ')');
      const state = validateResultRegistry(root);
      expect(state.issues).toEqual([]);
      expect(state.current[0]).toMatchObject({ artifact_target: artifactRelPath, artifact_sha256: digest(name) });
    }
  });
  it('diagnoses invisible or ambiguous links and preserves both the ledger and index', () => {
    stamp('a');
    const artifactRelPath = 'artifacts/runs/a/x';
    fs.writeFileSync(path.join(root, artifactRelPath), 'known');
    const args = { resultId: 'r', runId: 'a', artifactRelPath };
    const { row } = setCurrentResult(root, args);
    const valid = fs.readFileSync(index(), 'utf8');
    for (const description of [
      '`[x](artifacts/runs/a/x)`', '\\[x](artifacts/runs/a/x)', '![x](artifacts/runs/a/x)',
      '<!-- [x](artifacts/runs/a/x) -->', '[ ](artifacts/runs/a/x)', '[x](artifacts/runs/a/x) [y](wrong)',
      '[x](artifacts/runs/a/%2e%2e/a/x)', '[x](artifacts/runs/a%2fx)', '[x](artifacts/runs/a%5Cx)',
      '[x](artifacts/runs/a/x#other)', '[x](artifacts/runs/a/x?other)', '[x](artifacts/runs/a/x%zz)',
      '[x](artifacts/runs/a/x raw)', '[x](artifacts/runs/a/x%00)',
    ]) {
      fs.writeFileSync(index(), valid.replace(row.description, description));
      const before = files();
      expect(validateResultRegistry(root).defective_result_ids.has('r'), description).toBe(true);
      expect(() => setCurrentResult(root, args)).toThrow();
      expect(files()).toEqual(before);
    }
    fs.writeFileSync(index(), '```md\n' + valid + '```\n');
    expect(validateResultRegistry(root).issues.length).toBeGreaterThan(0);
    expect(() => setCurrentResult(root, args)).toThrow();
  });
});

it('keeps the index out of its own artifact set and diagnoses rows without IDs', () => {
  stamp('a');
  const initial = files();
  const args = { resultId: 'r', runId: 'a', artifactRelPath: 'project_index.md' };
  expect(() => setCurrentResult(root, args)).toThrow(/itself/);
  expect(files()).toEqual(initial);
  fs.writeFileSync(path.join(run('a'), 'v'), 'result');
  setCurrentResult(root, { ...args, artifactRelPath: 'artifacts/runs/a/v' });
  const valid = fs.readFileSync(index(), 'utf8');
  for (const bad of ['', 'Result ID', '---']) {
    fs.writeFileSync(index(), valid.replace('| `r` |', '| ' + bad + ' |'));
    expect(validateResultRegistry(root).issues.map(i => i.code)).toContain('invalid_result_id');
  }
  for (const open of ['<div hidden>', '<div style="display:none">', '<div style="visibility: hidden">']) {
    fs.writeFileSync(index(), open + '\n\n' + valid + '\n</div>');
    expect(validateResultRegistry(root).issues.length).toBeGreaterThan(0);
  }
});

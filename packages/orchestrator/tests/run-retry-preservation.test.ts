import { devNull as osDevNull } from 'node:os';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { captureRunOrigin } from '../src/run-origin.js';
import { gradeExistingStamp, openRetryAttempt, stampRunDirectory } from '../src/run-stamp.js';
import { readTaskBriefNavigation } from '../src/task-brief-navigation.js';
import { backfillRunOrigins } from '../src/trace-backfill.js';
import { readValidityLedger } from '../src/validity-ledger.js';
import { cleanupRegisteredDirs, makeTmpDir, registerCleanup, writeJson } from './executeManifestTestUtils.js';

afterEach(cleanupRegisteredDirs);

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: osDevNull, GIT_CONFIG_SYSTEM: osDevNull },
  }).trim();
}

function project(withGit = true): string {
  const root = makeTmpDir();
  registerCleanup(root);
  fs.writeFileSync(path.join(root, 'source'), 'baseline');
  if (withGit) {
    git(root, 'init', '-q');
    git(root, 'config', 'user.name', 'test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'add', 'source');
    git(root, 'commit', '-qm', 'initial');
  }
  return root;
}

function stamp(root: string, id: string) {
  const runDir = path.join(root, 'artifacts/runs', id);
  fs.mkdirSync(runDir, { recursive: true });
  const result = stampRunDirectory(root, runDir, { actor: 'test' });
  if (result.kind !== 'stamped') throw new Error(JSON.stringify(result));
  return { runDir, origin: result.origin };
}

function fail(runDir: string) {
  writeJson(path.join(runDir, 'computation/execution_status.json'), { status: 'failed', errors: ['failure'] });
}

function recover(root: string, commit: string, expected: string): string {
  // An object readable by SHA alone may already have lost its last ref.
  const ref = git(root, 'for-each-ref', '--format=%(refname)', '--points-at', commit, 'refs/nullius').split('\n')[0]!;
  expect(ref).toMatch(/^refs\/nullius\//);
  expect(git(root, 'show', ref + ':source')).toBe(expected);
  return ref;
}

describe('project Git scope', () => {
  it('records a direct event without touching an enclosing checkout, then uses an independent child checkout', async () => {
    const parent = project();
    const child = path.join(parent, 'child');
    fs.mkdirSync(child);
    fs.writeFileSync(path.join(parent, 'source'), 'unrelated edit');
    const state = () => ({
      refs: git(parent, 'show-ref'),
      objects: git(parent, 'count-objects', '-v'),
      index: fs.readFileSync(path.join(parent, '.git/index')),
    });
    const before = state();
    const output: string[] = [];
    const cli = (...args: string[]) => runCli(['--project-root', child, ...args], {
      cwd: parent, stdout: text => output.push(text), stderr: text => output.push(text),
    });
    expect(await cli('init')).toBe(0);
    expect(fs.existsSync(path.join(child, '.git'))).toBe(false);
    fs.mkdirSync(path.join(child, 'artifacts/runs/direct'), { recursive: true });
    expect(await cli('trace', 'stamp', 'artifacts/runs/direct')).toBe(0);
    expect(state()).toEqual(before);
    const origin = readValidityLedger(child).runs.get('direct')!.origin!;
    expect(origin).toMatchObject({ binding_quality: 'unbound', baseline_commit: null });
    expect(origin.snapshot_commit).toBeUndefined();
    expect(output.join('')).toMatch(/enclosing git/i);
    expect(await cli('init', '--runtime-only', '--no-git')).toBe(0);
    expect(fs.readFileSync(path.join(child, '.nullius/ledger.jsonl'), 'utf8')).toContain('git_bootstrap_declined');

    git(child, 'init', '-q');
    fs.writeFileSync(path.join(child, 'source'), 'child baseline');
    git(child, 'add', 'source');
    git(child, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'child');
    fs.writeFileSync(path.join(child, 'source'), 'child edit');
    const bound = stamp(child, 'own').origin;
    expect(bound.baseline_commit).toBe(git(child, 'rev-parse', 'HEAD'));
    recover(child, bound.snapshot_commit!, 'child edit');
    expect(state()).toEqual(before);
  });
});

describe('snapshot retention across independent attempts', () => {
  it('keeps initial snapshots distinct even when the human-readable names collide', () => {
    const root = project();
    const legacy = 'refs/nullius/runs/alpha';
    git(root, 'update-ref', legacy, 'HEAD');
    const snapshots = ['alpha', 'alpha.lock'].map(id => {
      fs.writeFileSync(path.join(root, 'source'), id);
      return { id, sha: stamp(root, id).origin.snapshot_commit! };
    });
    expect(git(root, 'show', legacy + ':source')).toBe('baseline');
    for (const { id, sha } of snapshots) expect(recover(root, sha, id)).toMatch(/^refs\/nullius\/runs\//);
  });

  it('preserves both retry pins and the previous naming scheme after a same-name collision', () => {
    const root = project();
    const runs = ['alpha', 'alpha.lock'].map(id => stamp(root, id));
    const legacy = 'refs/nullius/attempts/alpha/2';
    git(root, 'update-ref', legacy, 'HEAD');
    for (const { runDir } of runs) {
      fs.writeFileSync(path.join(root, 'source'), path.basename(runDir));
      fail(runDir);
      expect(openRetryAttempt(root, runDir)).toMatchObject({ kind: 'retried', openedOrdinal: 2 });
    }
    expect(git(root, 'show', legacy + ':source')).toBe('baseline');
    const ledger = readValidityLedger(root);
    for (const id of ['alpha', 'alpha.lock']) {
      expect(recover(root, ledger.runs.get(id)!.origin!.snapshot_commit!, id)).toMatch(/^refs\/nullius\/attempts\/.+\/2$/);
    }
  });

  it('does not reclaim a sibling checkout’s pin or let an interrupted retry block the next one', () => {
    const root = project();
    const sibling = path.join(path.dirname(root), path.basename(root) + '-linked');
    git(root, 'worktree', 'add', '--detach', '-q', sibling, 'HEAD');
    registerCleanup(sibling);
    const id = 'same-run';
    const a = stamp(root, id);
    const b = stamp(sibling, id);
    fs.writeFileSync(path.join(root, 'source'), 'checkout A');
    fail(a.runDir);
    expect(openRetryAttempt(root, a.runDir).kind).toBe('retried');
    const first = readValidityLedger(root).runs.get(id)!.origin!.snapshot_commit!;
    const firstRef = recover(root, first, 'checkout A');
    fs.writeFileSync(path.join(sibling, 'source'), 'interrupted');
    const interrupted = captureRunOrigin(sibling, id, { attemptOrdinal: 2 });
    fs.writeFileSync(path.join(sibling, 'source'), 'checkout B');
    fail(b.runDir);
    expect(openRetryAttempt(sibling, b.runDir)).toMatchObject({ kind: 'retried', openedOrdinal: 2 });
    expect(recover(root, first, 'checkout A')).toBe(firstRef);
    recover(root, interrupted.snapshot_commit!, 'interrupted');
    recover(root, readValidityLedger(sibling).runs.get(id)!.origin!.snapshot_commit!, 'checkout B');
  });
});

describe('retry evidence boundaries', () => {
  it('rejects foreign status evidence before moving bytes or appending a closure, including record-only', async () => {
    const root = project(false);
    const { runDir, origin } = stamp(root, 'current');
    const other = stamp(root, 'other').origin;
    const status = path.join(runDir, 'computation/execution_status.json');
    const partial = path.join(runDir, 'computation/partial');
    const ledger = path.join(root, 'artifacts/runs/validity_ledger.jsonl');
    const files = [ledger, path.join(runDir, 'run_origin.json'), status, partial];
    const snapshot = () => files.map(file => [fs.statSync(file).mode, fs.readFileSync(file)]);
    const retry = async (...options: string[]) => {
      const errors: string[] = [];
      const code = await runCli(['trace', 'retry', 'artifacts/runs/current', ...options], {
        cwd: root, stdout: () => {}, stderr: text => errors.push(text),
      });
      return { code, error: errors.join('') };
    };
    const matching = { run_id: 'current', origin_event_id: origin.event_id, status: 'failed' };
    writeJson(status, matching);
    fs.writeFileSync(partial, 'partial output');
    for (const mismatch of [{ run_id: 'other' }, { origin_event_id: other.event_id }]) {
      writeJson(status, { ...matching, ...mismatch });
      const before = snapshot();
      for (const options of [[], ['--record-only']]) {
        expect(await retry(...options)).toMatchObject({ code: 1, error: expect.stringContaining(Object.keys(mismatch)[0]!) });
        expect(snapshot()).toEqual(before);
        expect(fs.existsSync(path.join(runDir, 'attempts'))).toBe(false);
      }
    }
    writeJson(status, matching);
    const terminal = path.join(runDir, 'artifacts/computation_result_v1.json');
    for (const mismatch of [{ run_id: 'other' }, { origin_event_id: other.event_id }]) {
      writeJson(terminal, { execution_status: 'failed', ...mismatch });
      const bytes = fs.readFileSync(terminal);
      const before = snapshot();
      expect(await retry()).toMatchObject({ code: 1, error: expect.stringContaining('terminal result') });
      expect(snapshot()).toEqual(before);
      expect(fs.readFileSync(terminal)).toEqual(bytes);
      expect(fs.existsSync(path.join(runDir, 'attempts'))).toBe(false);
    }
    fs.unlinkSync(terminal);
    const original = fs.readFileSync(status);
    expect((await retry()).code).toBe(0);
    expect(fs.readFileSync(path.join(runDir, 'attempts/attempt-1/computation/execution_status.json'))).toEqual(original);
    // Reusing the first status in the same run also contradicts the new origin.
    writeJson(status, matching);
    expect(await retry()).toMatchObject({ code: 1, error: expect.stringContaining('origin_event_id') });
    // Existing hand-written statuses carrying neither identifier remain usable.
    fail(runDir);
    expect((await retry()).code).toBe(0);
    expect(readValidityLedger(root).runs.get('current')!.attempts.latest_ordinal).toBe(3);
  });

  it('keeps a tracked storage manifest and its ignored output together and permits a record-only closure', () => {
    const root = project();
    const { runDir } = stamp(root, 'stowed');
    fail(runDir);
    const output = path.join(runDir, 'computation/outputs/data');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, Buffer.alloc(4096, 7));
    const storage = fileURLToPath(new URL('../../../skills/research-harness/scripts/run_storage.py', import.meta.url));
    const store = (...args: string[]) => execFileSync('python3', [storage, ...args], { cwd: root, encoding: 'utf8' });
    store('stow', runDir, '--threshold', '4096');
    git(root, 'add', path.join(runDir, 'bulk_manifest.json'), path.join(runDir, '.gitignore'));
    git(root, 'commit', '-qm', 'record bulk outputs');
    const files = [output, path.join(runDir, 'bulk_manifest.json'), path.join(runDir, '.gitignore')];
    const snapshot = () => files.map(file => [fs.statSync(file).mode, fs.readFileSync(file)]);
    const before = snapshot();
    expect(openRetryAttempt(root, runDir)).toMatchObject({ kind: 'rejected', message: expect.stringContaining('bulk_manifest.json') });
    expect(openRetryAttempt(root, runDir, { recordOnly: true })).toMatchObject({ kind: 'retried', openedOrdinal: null });
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(path.join(runDir, 'attempts'))).toBe(false);
    expect(JSON.parse(store('verify', runDir, '--json')).entries[0].status).toBe('ok');
  });

  it('keeps the default and the selected task brief while moving failed products', () => {
    const root = project();
    const { runDir } = stamp(root, 'brief');
    fail(runDir);
    const selected = 'artifacts/runs/brief/notes/selected.md';
    fs.writeFileSync(path.join(root, 'research_plan.md'), '## Current Status\n[Task brief](' + selected + ')\n');
    fs.mkdirSync(path.join(runDir, 'notes'));
    fs.writeFileSync(path.join(root, selected), 'current brief');
    fs.writeFileSync(path.join(runDir, 'task_brief.md'), 'original brief');
    writeJson(path.join(runDir, 'computation/manifest.json'), { dependencies: { data_files: ['settings'] } });
    fs.writeFileSync(path.join(runDir, 'computation/settings'), 'inputs');
    git(root, 'add', path.join(runDir, 'computation/manifest.json'), path.join(runDir, 'computation/settings'));
    git(root, 'commit', '-qm', 'inputs');
    fs.writeFileSync(path.join(runDir, 'notes/partial.txt'), 'failed attempt');
    expect(openRetryAttempt(root, runDir).kind).toBe('retried');
    expect(readTaskBriefNavigation(root)).toMatchObject({ status: 'available', path: selected });
    expect(fs.readFileSync(path.join(root, selected), 'utf8')).toBe('current brief');
    expect(fs.readFileSync(path.join(runDir, 'task_brief.md'), 'utf8')).toBe('original brief');
    expect(fs.readFileSync(path.join(runDir, 'computation/settings'), 'utf8')).toBe('inputs');
    expect(fs.readFileSync(path.join(runDir, 'attempts/attempt-1/notes/partial.txt'), 'utf8')).toBe('failed attempt');
  });

  it.each(['computation/execution_status.json', 'artifacts/computation_result_v1.json', 'computation/diagnostic'])(
    'does not carry a tracked product into the next attempt (%s)', name => {
      const root = project();
      const { runDir } = stamp(root, 'tracked');
      fail(runDir);
      const output = path.join(runDir, name);
      if (name === 'computation/diagnostic') {
        writeJson(path.join(runDir, 'computation/manifest.json'), { steps: [{ expected_outputs: ['diagnostic'] }] });
        fs.writeFileSync(output, 'partial');
      } else if (name.startsWith('artifacts/')) {
        writeJson(output, { run_id: 'tracked', execution_status: 'failed' });
      }
      git(root, 'add', output);
      git(root, 'commit', '-qm', 'previous attempt');
      const before = fs.readFileSync(output);
      expect(openRetryAttempt(root, runDir)).toMatchObject({ kind: 'rejected', message: expect.stringContaining(name) });
      expect(fs.readFileSync(output)).toEqual(before);
      expect(readValidityLedger(root).events).toHaveLength(1);
      expect(openRetryAttempt(root, runDir, { recordOnly: true })).toMatchObject({ kind: 'retried', openedOrdinal: null });
    },
  );

  it('respects nested and shared historical storage manifests without blocking unrelated runs', () => {
    const root = project(false);
    const nested = stamp(root, 'nested').runDir;
    const shared = stamp(root, 'shared').runDir;
    const other = stamp(root, 'other').runDir;
    for (const run of [nested, shared, other]) fail(run);
    writeJson(path.join(nested, 'computation/outputs/bulk_manifest.json'), { schema: 'bulk_manifest_v1', entries: [] });
    writeJson(path.join(root, 'artifacts/runs/bulk_manifest.json'), {
      schema: 'bulk_manifest_v1', entries: [{ path: 'shared/data', size: 8, sha256: 'a'.repeat(64) }],
    });
    for (const run of [nested, shared]) {
      expect(openRetryAttempt(root, run)).toMatchObject({ kind: 'rejected', message: expect.stringContaining('bulk_manifest.json') });
      expect(fs.existsSync(path.join(run, 'computation/execution_status.json'))).toBe(true);
    }
    expect(openRetryAttempt(root, other).kind).toBe('retried');
  });

  it('cannot grant execution by backfilling an unbound record', () => {
    const root = project(false);
    const runDir = path.join(root, 'artifacts/runs/unrecorded');
    fail(runDir);
    expect(backfillRunOrigins(root).unbound).toBe(1);
    expect(openRetryAttempt(root, runDir)).toMatchObject({ kind: 'rejected', message: expect.stringContaining('reconstructed') });
    expect(readValidityLedger(root).events).toHaveLength(1);
  });

  it('allows an unbound direct launch to retry without inferring equality or carrying failed outputs forward', () => {
    const root = project(false);
    const { runDir, origin } = stamp(root, 'direct');
    fs.writeFileSync(path.join(root, 'source'), 'changed');
    expect(gradeExistingStamp(root, 'direct', origin)).toEqual({ grade: 'unbound', bindingQuality: 'unbound' });
    fail(runDir);
    const output = 'computation/outputs/result';
    fs.mkdirSync(path.join(runDir, path.dirname(output)), { recursive: true });
    fs.writeFileSync(path.join(runDir, output), 'first');
    expect(openRetryAttempt(root, runDir)).toMatchObject({ kind: 'retried', origin: { binding_quality: 'unbound', attempt_ordinal: 2 } });
    expect(fs.existsSync(path.join(runDir, output))).toBe(false);
    fs.mkdirSync(path.join(runDir, path.dirname(output)), { recursive: true });
    fs.writeFileSync(path.join(runDir, output), 'second');
    expect(fs.readFileSync(path.join(runDir, 'attempts/attempt-1', output), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(runDir, output), 'utf8')).toBe('second');
    writeJson(path.join(runDir, 'computation/execution_status.json'), { status: 'completed' });
    expect(openRetryAttempt(root, runDir).kind).toBe('rejected');
  });
});

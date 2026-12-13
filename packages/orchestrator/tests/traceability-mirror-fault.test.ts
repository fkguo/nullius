import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Fail the parent-directory fsync after the new mirror became visible.
// Cleanup must never unlink a file that belongs to another writer.
const faultState = { armed: false, fired: false, before: undefined as (() => void) | undefined };

vi.mock('@nullius/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nullius/shared')>();
  return {
    ...actual,
    writeBytesAtomicDurable: (filePath: string, bytes: string): void => {
      if (faultState.before && filePath.endsWith('run_origin.json')) {
        const callback = faultState.before;
        faultState.before = undefined;
        callback();
      }
      actual.writeBytesAtomicDurable(filePath, bytes);
    },
    fsyncParentDirectoryDurable: (filePath: string): void => {
      actual.fsyncParentDirectoryDurable(filePath);
      if (faultState.armed && !faultState.fired && filePath.endsWith('run_origin.json')) {
        faultState.fired = true;
        throw new Error('injected post-link durability failure');
      }
    },
  };
});

// Imported AFTER the mock so their module graphs resolve the mocked shared.
import { runTraceCommand } from '../src/cli-trace.js';
import { backfillRunOrigins } from '../src/trace-backfill.js';
import { readValidityLedger } from '../src/validity-ledger.js';

let projectRoot: string;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-fault-'));
  faultState.before = undefined;
  faultState.armed = false;
  faultState.fired = false;
});
afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function initRepo(dir: string): void {
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'T']);
}
function commitAt(dir: string, isoDate: string, fileName: string): string {
  fs.writeFileSync(path.join(dir, fileName), isoDate);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', fileName], {
    env: { ...process.env, GIT_COMMITTER_DATE: isoDate, GIT_AUTHOR_DATE: isoDate },
  });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
}

describe('mirror write failing AFTER the link landed (commit-uncertain)', () => {
  it('stamp removes its new mirror and records run_dir_unwritable', () => {
    initRepo(projectRoot);
    fs.writeFileSync(path.join(projectRoot, '.gitignore'), 'artifacts/\n');
    commitAt(projectRoot, '2026-08-01T10:00:00Z', 'a.txt');
    const runDir = path.join(projectRoot, 'artifacts', 'runs', 'the-run');
    fs.mkdirSync(runDir, { recursive: true });
    const mirrorPath = path.join(runDir, 'run_origin.json');
    faultState.armed = true;
    const out: string[] = [];
    runTraceCommand(projectRoot, {
      action: 'stamp', target: 'artifacts/runs/the-run', eventId: null,
      by: null, reason: null, scope: null, actor: 'test', deps: {},
    }, { cwd: projectRoot, stdout: (t: string) => { out.push(t); }, stderr: () => {} });
    expect(faultState.fired).toBe(true);
    expect(fs.existsSync(mirrorPath)).toBe(false);
    // The ledger event honestly records the mirror as unwritable.
    const view = readValidityLedger(projectRoot);
    const run = view.runs.get('the-run');
    expect(run?.stamped).toBe(true);
    expect((run?.origin as unknown as Record<string, unknown>).run_dir_unwritable).toBe(true);
  });

  it('backfill preserves a direct stamp written after the initial inventory', () => {
    const runDir = path.join(projectRoot, 'artifacts', 'runs', 'work');
    fs.mkdirSync(runDir, { recursive: true });
    faultState.before = () => {
      runTraceCommand(projectRoot, {
        action: 'stamp', target: runDir, eventId: null, by: null, reason: null, scope: null, actor: 'direct', deps: {},
      }, { cwd: projectRoot, stdout() {}, stderr() {} });
    };
    const result = backfillRunOrigins(projectRoot);
    expect(result.skipped).toBe(1);
    const ledger = readValidityLedger(projectRoot);
    expect(ledger.events.map(event => event.actor)).toEqual(['direct']);
    const origin = JSON.parse(fs.readFileSync(path.join(runDir, 'run_origin.json'), 'utf8'));
    expect(origin).toEqual(ledger.runs.get('work')?.origin);
  });

  it('backfill removes its new mirror and records run_dir_unwritable', () => {
    initRepo(projectRoot);
    commitAt(projectRoot, '2026-08-01T10:00:00Z', 'a.txt');
    const runDir = path.join(projectRoot, 'artifacts', 'runs', '20260802T121530Z-m1-alpha-r1');
    fs.mkdirSync(runDir, { recursive: true });
    const mirrorPath = path.join(runDir, 'run_origin.json');
    faultState.armed = true;
    const result = backfillRunOrigins(projectRoot);
    expect(faultState.fired).toBe(true);
    expect(result.aligned).toBe(1);
    expect(fs.existsSync(mirrorPath)).toBe(false);
    const view = readValidityLedger(projectRoot);
    const run = view.runs.get('20260802T121530Z-m1-alpha-r1');
    expect(run?.stamped).toBe(true);
    expect((run?.origin as unknown as Record<string, unknown>).run_dir_unwritable).toBe(true);
  });
});

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { _setAtomicWriteAuditHook, integrityLogPath, readIntegrityReceipts } from '@nullius/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execute as projectCall } from '../../project-mcp/src/execute.js';
import { runCli } from '../src/cli.js';
import { prepareApprovalFiles } from '../src/approval-packet.js';
import * as conclusions from '../src/orch-tools/final-conclusions.js';
import { StateManager } from '../src/state-manager.js';
import { createManifest, createPythonStep } from './executeManifestTestUtils.js';

const projects: string[] = [];
const policies = [
  { action: 'reject', status: 'rejected' },
  { action: 'block', status: 'blocked' },
  { action: 'escalate', status: 'needs_recovery' },
];

beforeEach(() => vi.stubEnv('NULLIUS_INTEGRITY_VERIFY', 'on'));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of projects.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function project(action = 'block', timeout = 60) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'approval-boundary-')));
  projects.push(root);
  const manager = new StateManager(root);
  manager.ensureDirs();
  manager.saveState(manager.readState());
  fs.writeFileSync(manager.policyPath, JSON.stringify({
    require_approval_for: { compute_runs: true },
    timeouts: { compute_runs: { timeout_seconds: timeout, on_timeout: action } },
  }));
  const cli = async (...args: string[]) => {
    let text = '';
    const code = await runCli(args, { cwd: root, stdout: chunk => { text += chunk; }, stderr: () => {} });
    expect(code, text).toBe(0);
    return text;
  };
  const events = (type: string) => fs.readFileSync(manager.ledgerPath, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(e => e.event_type === type);
  return { root, manager, cli, events, log: integrityLogPath(root), pause: path.join(root, '.pause') };
}

async function pending(f = project(), runId = 'first') {
  const runDir = path.join(f.root, 'artifacts', 'runs', runId);
  const script = 'scripts/run.py';
  const witness = path.join(runDir, 'computation', 'outputs', 'calls.txt');
  createPythonStep(runDir, script, [
    'from pathlib import Path',
    'Path("outputs").mkdir(exist_ok=True)',
    'with Path("outputs/calls.txt").open("a") as output: output.write("call\\n")',
  ].join('\n'));
  createManifest(runDir, {
    schema_version: 1, entry_point: { script, tool: 'python' }, environment: { platform: 'any' }, dependencies: {},
    steps: [{ id: 'one', script, tool: 'python', expected_outputs: ['outputs/calls.txt'] }],
  });
  const run = async () => JSON.parse(await f.cli('run', '--workflow-id', 'computation', '--run-id', runId));
  const request = await run();
  expect(request).toMatchObject({ status: 'requires_approval', gate_id: 'A3' });
  const id = request.approval_id;
  const packet = path.join(f.root, request.packet_json_path);
  const bytes = fs.readFileSync(packet);
  const sha = createHash('sha256').update(bytes).digest('hex');
  expect(f.manager.readState().pending_approval).toMatchObject({ category: 'A3', approval_id: id, packet_sha256: sha });
  const deadline = Date.parse(f.manager.readState().pending_approval!.timeout_at!);
  const record = (approvalId = id) => f.cli('integrity-record', '--approval-id', approvalId, '--modes', 'M1,M3', '--notes', 'Checked the execution inputs');
  const approve = () => f.cli('approve', id);
  return { ...f, run, id, runId, packet, sha, bytes, witness, deadline, record, approve };
}

type Fixture = Awaited<ReturnType<typeof pending>>;

function assertTimeout(f: Fixture, status: string) {
  const state = f.manager.readState();
  expect(state.run_status).toBe(status);
  expect(state.approval_history.map(e => e.decision)).toEqual(status === 'rejected' ? ['timeout_rejected'] : []);
  expect(state.gate_satisfied.A3).toBeUndefined();
  expect(f.events('approval_approved')).toHaveLength(0);
  expect(f.events('approval_timeout')).toHaveLength(1);
  expect(fs.existsSync(f.witness)).toBe(false);
  expect(fs.readFileSync(f.packet)).toEqual(f.bytes);
}

describe('local integrity receipts', () => {
  it('requires the current packet even after a historical sequence reset and a completed run', async () => {
    const f = await pending();
    await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
    await f.record();
    const old = fs.readFileSync(f.log, 'utf8');
    await f.approve();
    expect((await f.run()).status).toBe('completed');
    expect(fs.readFileSync(f.witness, 'utf8')).toBe('call\n');
    // Deliberately recreate an old counter collision in a synthetic project.
    const state = f.manager.readState();
    state.approval_seq.A3 = 0;
    f.manager.saveState(state);
    const g = await pending(f, 'second');
    expect(g.id).toBe(f.id);
    expect(g.sha).not.toBe(f.sha);
    await expect(g.approve()).rejects.toThrow(/integrity receipt/i);
    expect(fs.readFileSync(f.log, 'utf8')).toBe(old);
    expect(fs.readFileSync(f.packet)).toEqual(f.bytes);
    await g.record();
    await g.record();
    expect(fs.readFileSync(g.log, 'utf8').startsWith(old)).toBe(true);
    expect(readIntegrityReceipts(g.root).slice(1)).toEqual([0, 1].map(() => expect.objectContaining({
      approval_id: g.id, gate_id: 'A3', run_id: g.runId, packet_sha256: g.sha,
      project_identity_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    })));
    await expect(projectCall(g.root, 'orch_run_approve', { _confirm: true, approval_id: g.id, approval_packet_sha256: g.sha }))
      .rejects.toThrow(/not exposed/);
    await g.approve();
    await expect(g.approve()).rejects.toThrow();
    expect(g.events('approval_approved').map(e => e.run_id)).toEqual([f.runId, g.runId]);
    expect(fs.existsSync(g.witness)).toBe(false);
  });

  it('treats unbound historical receipts as read-only even for the same approval id', async () => {
    const f = await pending();
    const old = JSON.stringify({ schema_version: 1, kind: 'nullius_integrity_receipt', approval_id: f.id,
      timestamp_utc: '2025-01-01T00:00:00Z', modes_checked: ['M1'], notes: 'prior request' }) + '\n';
    fs.writeFileSync(f.log, old);
    expect(readIntegrityReceipts(f.root)).toHaveLength(1);
    await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
    await f.record();
    await f.approve();
    expect(fs.readFileSync(f.log, 'utf8').startsWith(old)).toBe(true);
    expect(f.events('approval_approved')).toHaveLength(1);
  });

  it('refuses a wrong id, tampered bytes or a foreign packet without appending a receipt', async () => {
    const f = await pending();
    await expect(f.record('A3-9999')).rejects.toThrow(/approval/i);
    fs.appendFileSync(f.packet, ' ');
    await expect(f.record()).rejects.toThrow(/packet/i);
    const state = f.manager.readState();
    const changed = JSON.stringify({ ...JSON.parse(f.bytes.toString()), run_id: 'unrelated' });
    fs.writeFileSync(f.packet, changed);
    state.pending_approval!.packet_sha256 = createHash('sha256').update(changed).digest('hex');
    f.manager.saveState(state);
    await expect(f.record()).rejects.toThrow(/packet/i);
    expect(fs.existsSync(f.log)).toBe(false);
    expect(f.events('approval_approved')).toHaveLength(0);
  });

  it('requires an exact digest even with the same project, run, gate and request id', async () => {
    const f = await pending();
    await f.record();
    const state = f.manager.readState();
    const altered = Buffer.concat([f.bytes, Buffer.from('\n')]);
    fs.writeFileSync(f.packet, altered);
    state.pending_approval!.packet_sha256 = createHash('sha256').update(altered).digest('hex');
    f.manager.saveState(state);
    await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
    expect(f.events('approval_approved')).toHaveLength(0);
  });

  it('retains the test-only default skip while still checking the packet digest', async () => {
    vi.stubEnv('NULLIUS_INTEGRITY_VERIFY', undefined);
    const f = await pending();
    fs.appendFileSync(f.packet, ' ');
    await expect(f.approve()).rejects.toThrow(/packet/i);
    fs.writeFileSync(f.packet, f.bytes);
    await f.approve();
    expect(fs.existsSync(f.log)).toBe(false);
    expect(f.events('approval_approved')).toHaveLength(1);
  });
});

describe('approval deadline', () => {
  it.each(policies)('enforces persisted $action exactly once on a late local approval', async ({ action, status }) => {
    const f = await pending(project(action));
    await f.record();
    fs.writeFileSync(f.manager.policyPath, '{}');
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    await expect(f.approve()).rejects.toThrow(/timed out/);
    await expect(f.approve()).rejects.toThrow();
    assertTimeout(f, status);
  });

  it.each(policies)('rolls back a late $action crossing during approval commit', async ({ action, status }) => {
    const f = await pending(project(action));
    await f.record();
    let injected = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (!injected && event.kind === 'rename' && event.to === f.manager.statePath) {
        injected = true;
        vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
      }
    });
    try { await expect(f.approve()).rejects.toThrow(/timed out/); } finally { restore(); }
    expect(injected).toBe(true);
    assertTimeout(f, status);
  });

  it('enforces an expired request before asking for a missing receipt, consistently with checkpoint', async () => {
    const f = await pending();
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    await expect(f.approve()).rejects.toThrow(/timed out/);
    expect(f.manager.checkpoint(f.manager.readState(), { force: true })).toEqual({ action: 'approval_timeout:block' });
    assertTimeout(f, 'blocked');
  });

  it.each([-1, 0])('permits an approval at the persisted inclusive limit %i ms', async offset => {
    const f = await pending();
    await f.record();
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + offset);
    await f.approve();
    expect(f.events('approval_approved')).toHaveLength(1);
  });

  it('does not let an in-memory edit erase a durable deadline', async () => {
    const f = await pending();
    await f.record();
    const edited = f.manager.readState();
    edited.pending_approval!.timeout_at = null;
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    expect(() => f.manager.approveRun(edited, f.id)).toThrow(/pending|snapshot/);
    await expect(f.approve()).rejects.toThrow(/timed out/);
    assertTimeout(f, 'blocked');
  });

  it('accepts a request without a deadline', async () => {
    const f = await pending(project('block', 0));
    expect(f.manager.readState().pending_approval?.timeout_at).toBeNull();
    await f.record();
    await f.approve();
    expect(f.manager.readState().run_status).toBe('running');
  });
});

describe('pause while awaiting approval', () => {
  it('returns only to the original pending request without dispatch or a forced bypass', async () => {
    const f = await pending();
    const pendingBefore = f.manager.readState().pending_approval;
    await f.cli('pause');
    await expect(f.cli('resume', '--force')).rejects.toThrow(/force|pending_approval/);
    expect(fs.existsSync(f.pause)).toBe(true);
    await expect(f.approve()).rejects.toThrow();
    await f.cli('resume');
    expect(f.manager.readState()).toMatchObject({ run_status: 'awaiting_approval', pending_approval: pendingBefore });
    expect(fs.existsSync(f.pause)).toBe(false);
    expect(fs.readFileSync(f.packet)).toEqual(f.bytes);
    await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
    expect((await f.run()).status).toBe('requires_approval');
    expect(fs.existsSync(f.witness)).toBe(false);
    await f.record();
    await f.approve();
    expect(f.manager.readState().run_status).toBe('running');
    expect(fs.existsSync(f.witness)).toBe(false);
  });

  it.each(policies)('applies $action on expiry while paused', async ({ action, status }) => {
    const f = await pending(project(action));
    await f.cli('pause');
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    await expect(f.cli('resume')).rejects.toThrow(/timed out/);
    expect(fs.existsSync(f.pause)).toBe(false);
    assertTimeout(f, status);
  });

  it.each(['packet', 'pending', 'sentinel'])('preserves state and pause evidence on mismatching %s', async target => {
    const f = await pending();
    await f.cli('pause');
    if (target === 'packet') fs.appendFileSync(f.packet, ' ');
    if (target === 'pending') {
      const state = f.manager.readState();
      state.pending_approval!.timeout_at = null;
      f.manager.saveState(state);
    }
    if (target === 'sentinel') fs.writeFileSync(f.pause, 'different pause');
    const before = [f.pause, f.manager.statePath, f.manager.ledgerPath].map(p => fs.readFileSync(p));
    await expect(f.cli('resume')).rejects.toThrow(/packet|sentinel|identity/);
    expect([f.pause, f.manager.statePath, f.manager.ledgerPath].map(p => fs.readFileSync(p))).toEqual(before);
    expect(fs.existsSync(f.witness)).toBe(false);
  });
});

describe('project transport and concurrent updates', () => {
  it('refuses a new MCP run during an unapproved request and round-trips the pause across transports', async () => {
    const f = await pending();
    vi.stubEnv('NULLIUS_HARNESS_VERIFY', 'on');
    await f.record();
    const files = [f.manager.statePath, f.manager.ledgerPath, f.packet, f.log];
    const before = files.map(file => fs.readFileSync(file));
    const status = () => f.cli('status', '--json');
    await status();
    const conflict = await projectCall(f.root, 'orch_run_create', { run_id: 'other', workflow_id: 'computation' });
    expect(conflict.isError).toBe(true);
    expect(conflict.content[0]!.text).toMatch(/pending approval/);
    expect(files.map(file => fs.readFileSync(file))).toEqual(before);
    expect((await projectCall(f.root, 'orch_run_pause', {})).isError).not.toBe(true);
    expect(await f.cli('resume')).toContain('awaiting_approval');
    await f.cli('pause');
    await status();
    const resumed = await projectCall(f.root, 'orch_run_resume', {});
    expect(JSON.parse(resumed.content[0]!.text)).toMatchObject({
      run_id: f.runId, run_status: 'awaiting_approval', pending_approval: { approval_id: f.id, packet_sha256: f.sha },
    });
    expect(fs.existsSync(f.witness)).toBe(false);
    await f.approve();
    expect(f.events('approval_approved')).toHaveLength(1);
  });

  it('refuses stale approval, re-recording and stale resume before any publication', async () => {
    const f = await pending();
    await f.record();
    const stale = f.manager.readState();
    await f.cli('pause');
    const paused = f.manager.readState();
    const files = [f.manager.statePath, f.manager.ledgerPath, f.packet, f.log, f.pause];
    const before = files.map(file => fs.readFileSync(file));
    expect(() => f.manager.approveRun(stale, f.id)).toThrow(/stale state/);
    expect(() => f.manager.recordIntegrityReceipt(stale, f.id, ['M1'], 'stale', [])).toThrow(/stale state/);
    expect(files.map(file => fs.readFileSync(file))).toEqual(before);
    const live = f.manager.readState();
    live.notes = 'updated while paused';
    f.manager.saveState(live);
    expect(() => f.manager.resumeRun(paused)).toThrow(/stale state/);
    expect(fs.readFileSync(f.pause)).toEqual(before[4]);
    expect(f.manager.readState().notes).toBe(live.notes);
    expect(f.events('resumed')).toHaveLength(0);
  });

  it.each(['sentinel', 'deadline'])('checks %s again at the end of resumed state publication', async action => {
    const f = await pending();
    await f.cli('pause');
    let injected = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (!injected && event.kind === 'rename' && event.to === f.manager.statePath) {
        injected = true;
        if (action === 'sentinel') fs.writeFileSync(f.pause, 'unrelated');
        else vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
      }
    });
    try { await expect(f.cli('resume')).rejects.toThrow(/sentinel|timed out/); } finally { restore(); }
    expect(injected).toBe(true);
    expect(f.events('resumed')).toHaveLength(0);
    if (action === 'deadline') {
      assertTimeout(f, 'blocked');
      expect(fs.existsSync(f.pause)).toBe(false);
    } else {
      expect(f.manager.readState().run_status).toBe('paused');
      expect(fs.readFileSync(f.pause, 'utf8')).toBe('unrelated');
    }
  });
});

// Test the publication transaction alone. No simulated validation pass, no
// successful A5 result and no relaxation of the production readiness gate.
describe('A5 guarded publication', () => {
  async function waiting() {
    const f = project();
    const run = 'publication';
    const id = 'A5-0001';
    const runDir = path.join(f.root, 'artifacts', 'runs', run);
    const dir = path.join(runDir, 'approvals', id);
    fs.mkdirSync(dir, { recursive: true });
    const packet = JSON.stringify({ run_id: run, approval_id: id, gate_id: 'A5' });
    fs.writeFileSync(path.join(dir, 'approval_packet_v1.json'), packet);
    const second = path.join(dir, 'second.json');
    const final = path.join(dir, 'final_conclusions_v1.json');
    const state = f.manager.readState();
    state.run_id = run;
    state.workflow_id = 'computation';
    state.run_status = 'completed';
    f.manager.saveState(state);
    f.manager.requestApproval(state, 'A5', {
      allow_completed: true,
      packet_path: path.relative(f.root, path.join(dir, 'packet_short.md')),
      packet_sha256: createHash('sha256').update(packet).digest('hex'),
    });
    await f.cli('integrity-record', '--approval-id', id, '--modes', 'M3', '--notes', 'Publication test');
    const publication = prepareApprovalFiles(f.root, [
      { file: final, before: null, after: 'test final bytes' },
      { file: second, before: null, after: 'second file' },
    ]);
    // Isolate publication faults at the consumer seam. No call below can
    // successfully approve this synthetic packet.
    vi.spyOn(conclusions, 'prepareFinalConclusionsApproval').mockReturnValue({
      publication, final_conclusions_path: path.relative(f.root, final),
      final_conclusions_uri: 'orch://runs/publication/artifact/approvals/A5-0001/final_conclusions_v1.json',
      final_conclusions_sha256: createHash('sha256').update('test final bytes').digest('hex'),
    });
    const approve = () => f.manager.approveFinalConclusions(f.manager.readState(), id, state.pending_approval!.packet_sha256!);
    const deadline = Date.parse(state.pending_approval!.timeout_at!);
    return { ...f, approve, id, final, second, deadline };
  }

  it('applies expiry through the CLI before entering the final consumer', async () => {
    const f = await waiting();
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    await expect(f.cli('approve', f.id)).rejects.toThrow(/timed out/);
    expect(f.manager.readState().run_status).toBe('blocked');
    expect(f.events('approval_timeout')).toHaveLength(1);
    expect(f.events('approval_approved')).toHaveLength(0);
    expect(fs.existsSync(f.final)).toBe(false);
    expect(fs.existsSync(f.second)).toBe(false);
  });

  it.each(['final', 'second', 'state'] as const)('restores both artifacts if expiry occurs while committing %s', async target => {
    const f = await waiting();
    const file = target === 'state' ? f.manager.statePath : f[target];
    let injected = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (!injected && event.kind === 'rename' && event.to === file) {
        injected = true;
        vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
      }
    });
    try {
      await expect(f.approve()).rejects.toThrow(/timed out/);
    } finally { restore(); }
    expect(injected).toBe(true);
    expect(fs.existsSync(f.final)).toBe(false);
    expect(fs.existsSync(f.second)).toBe(false);
    expect(f.manager.readState()).toMatchObject({ run_status: 'blocked', approval_history: [], gate_satisfied: {} });
    expect(f.events('approval_timeout')).toHaveLength(1);
    expect(f.events('approval_approved')).toHaveLength(0);
    expect(fs.existsSync(path.join(f.root, '.nullius/memory-graph.sqlite'))).toBe(false);
  });

  it.each(['final', 'staged', 'ledger', 'state'])('preserves an outside state write during %s and rolls back its own side effects', async step => {
    const f = await waiting();
    const state = f.manager.readState();
    const before = fs.readFileSync(f.manager.ledgerPath);
    const replacement = JSON.stringify({ ...state, notes: 'changed outside the lock' });
    let injected = false;
    const ledgerFds = new Set<number>();
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'open' && event.path === f.manager.ledgerPath) ledgerFds.add(event.fd);
      const during = step === 'final' ? event.kind === 'rename' && event.to === f.final
        : step === 'staged' ? event.kind === 'rename' && event.to.startsWith(f.manager.statePath + '.') && event.to.endsWith('.next')
        : step === 'ledger' ? event.kind === 'write' && ledgerFds.has(event.fd)
        : event.kind === 'rename' && event.to === f.manager.statePath;
      if (!injected && during) {
        injected = true;
        fs.writeFileSync(f.manager.statePath, replacement);
      }
    });
    try {
      await expect(f.approve()).rejects.toThrow(/stale state|manual reconciliation/);
    } finally { restore(); }
    expect(injected).toBe(true);
    expect(fs.readFileSync(f.manager.statePath, 'utf8')).toBe(replacement);
    expect(fs.readFileSync(f.manager.ledgerPath)).toEqual(before);
    expect(fs.existsSync(f.final)).toBe(false);
    expect(fs.existsSync(f.second)).toBe(false);
  });

  it('preserves an existing final file on a refused publication', async () => {
    const f = await waiting();
    fs.writeFileSync(f.final, 'other writer');
    await expect(f.approve()).rejects.toThrow(/artifact changed/);
    expect(fs.readFileSync(f.final, 'utf8')).toBe('other writer');
    expect(fs.existsSync(f.second)).toBe(false);
    expect(f.manager.readState().run_status).toBe('awaiting_approval');
    expect(f.events('approval_approved')).toHaveLength(0);
  });

  it.each(['receipt', 'ledger', 'ledger before append', 'plan'])('preserves a concurrent %s change and withdraws its own publication', async target => {
    const f = await waiting();
    const state = f.manager.readState();
    state.plan = { schema_version: 1, created_at: '2026-01-01', updated_at: '2026-01-01', steps: [] };
    f.manager.saveState(state);
    const before = fs.readFileSync(f.manager.statePath);
    const file = target.startsWith('ledger') ? f.manager.ledgerPath : target === 'receipt' ? f.log : f.manager.planMdPath;
    const external = target === 'receipt'
      ? JSON.stringify({ ...readIntegrityReceipts(f.root)[0], notes: 'Later review' }) + '\n'
      : '{"event_type":"outside_change"}\n';
    const expected = fs.readFileSync(file, 'utf8') + external;
    let injected = false;
    const restore = _setAtomicWriteAuditHook(event => {
      const moment = target === 'ledger before append'
        ? event.kind === 'open' && event.path === f.manager.ledgerPath
        : event.kind === 'rename' && event.to === f.manager.statePath;
      if (!injected && moment) {
        injected = true;
        fs.appendFileSync(file, external);
      }
    });
    try { await expect(f.approve()).rejects.toThrow(/changed|manual reconciliation/); } finally { restore(); }
    expect(injected).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(expected);
    expect(fs.readFileSync(f.manager.statePath)).toEqual(before);
    expect(f.events('approval_approved')).toHaveLength(0);
    expect(fs.existsSync(f.final)).toBe(false);
    expect(fs.existsSync(f.second)).toBe(false);
  });
});

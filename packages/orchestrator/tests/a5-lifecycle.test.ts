import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { _setAtomicWriteAuditHook, integrityLogPath } from '@nullius/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleOrchRunApprove, handleOrchRunReject } from '../src/orch-tools/approval.js';
import { handleOrchRunCreate } from '../src/orch-tools/create-status-list.js';
import { deriveLedgerStatusFromOperatorEvent } from '../src/operator-read-model-summary.js';
import { StateManager } from '../src/state-manager.js';

const projects: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const project of projects.splice(0)) fs.rmSync(project, { recursive: true, force: true });
});

// Deliberately lacks scientific evidence. It can exercise lifecycle decisions,
// but even a real integrity receipt cannot make this an approvable conclusion.
function fixture(policy = 'block') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'approval-')));
  projects.push(root);
  const manager = new StateManager(root);
  manager.ensureDirs();
  fs.writeFileSync(manager.policyPath, JSON.stringify({
    timeouts: { final_conclusions: { timeout_seconds: 60, on_timeout: policy } },
  }));
  const run = 'done';
  const id = 'A5-0001';
  const directory = path.join(root, 'artifacts', 'runs', run);
  const approvals = path.join(directory, 'approvals', id);
  fs.mkdirSync(approvals, { recursive: true });
  const packet = path.join(approvals, 'approval_packet_v1.json');
  const bytes = JSON.stringify({ run_id: run, approval_id: id, gate_id: 'A5' });
  const sha = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(packet, bytes);
  const native = path.join(directory, 'native_execution_status.json');
  fs.writeFileSync(native, JSON.stringify({ run_id: run, status: 'completed', active_child: null }));
  const state = manager.readState();
  state.run_id = run;
  state.workflow_id = 'computation';
  state.run_status = 'completed';
  state.artifacts.native_execution_status = path.relative(root, native);
  manager.saveStateWithLedger(state, 'execution_completed');
  const request = {
    allow_completed: true, packet_path: path.relative(root, path.join(approvals, 'packet.md')), packet_sha256: sha,
  };
  manager.requestApproval(state, 'A5', request);
  const deadline = Date.parse(state.pending_approval!.timeout_at!);
  const pause = path.join(root, '.pause');
  const capture = () => [manager.statePath, manager.ledgerPath, pause, native, packet]
    .map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  const events = (kind: string) => fs.readFileSync(manager.ledgerPath, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(event => event.event_type === kind);
  const args = { project_root: root, approval_id: id, _confirm: true as const };
  const reject = () => handleOrchRunReject({ ...args, note: 'Limit the claim' });
  const approve = () => handleOrchRunApprove({ ...args, approval_packet_sha256: sha });
  const record = () => manager.recordIntegrityReceipt(manager.readState(), id, ['M3'], 'Checked inputs', []);
  return { root, manager, id, pause, native, packet, sha, request, deadline, capture, events, reject, approve, record };
}

describe('A5 decision boundary', () => {
  it('rejects a caller-supplied publication and keeps the pending request intact', () => {
    const f = fixture();
    f.record();
    const before = f.capture();
    const publish = vi.fn();
    expect(() => f.manager.approveRun(f.manager.readState(), f.id, '', {
      packet_sha256: f.sha, publication: { publish, check() {}, cleanup() {} }, final_status: 'completed',
    })).toThrow(/A5/);
    expect(publish).not.toHaveBeenCalled();
    expect(f.capture()).toEqual(before);
  });

  it('does not allow generic writes to consume, grant or extend a pending A5', () => {
    const f = fixture();
    const before = f.capture();
    const state = f.manager.readState();
    state.pending_approval!.timeout_at = null;
    expect(() => f.manager.saveState(state)).toThrow(/A5/);
    state.pending_approval = null;
    state.gate_satisfied.A5 = f.id;
    expect(() => f.manager.saveStateWithLedger(state, 'approval_approved')).toThrow(/A5/);
    expect(() => f.manager.appendLedger('approval_approved', { details: { category: 'A5' } })).toThrow(/A5/);
    expect(f.capture()).toEqual(before);
  });

  it('does not accept a bound grant written directly to history after rejection', async () => {
    const f = fixture();
    await f.reject();
    const state = f.manager.readState();
    const before = f.capture();
    const details = { approval_id: f.id, category: 'A5', final_conclusions_sha256: 'a'.repeat(64) };
    expect(() => f.manager.appendLedger('approval_approved', { details })).toThrow(/A5/);
    expect(() => f.manager.saveStateWithLedger(state, 'checkpoint', {
      additional_events: [{ event_type: 'approval_approved', details }],
    })).toThrow(/A5/);
    state.approval_history[0]!.decision = 'approved';
    expect(() => f.manager.saveState(state)).toThrow(/A5/);
    expect(() => f.manager.requestApproval(state, 'A5', f.request)).toThrow(/already has/);
    expect(f.capture()).toEqual(before);
  });

  it.each(['approval_rejected', 'approval_timeout'])('prevents generic writes from recording a bound %s', kind => {
    const f = fixture();
    const before = f.capture();
    const state = f.manager.readState();
    const details = { category: 'A5', approval_id: f.id, packet_sha256: f.sha };
    expect(() => f.manager.appendLedger(kind, { run_id: state.run_id, details })).toThrow(/A5/);
    expect(() => f.manager.saveStateWithLedger(state, 'checkpoint', {
      additional_events: [{ event_type: kind, details }],
    })).toThrow(/A5/);
    expect(f.capture()).toEqual(before);
  });

  it('does not apply the A5 decision guard to ordinary gates', () => {
    const f = fixture();
    const details = { category: 'A3', approval_id: 'A3-0001', packet_sha256: f.sha };
    f.manager.appendLedger('approval_timeout', { run_id: 'other', details: { ...details, policy_action: 'block' } });
    f.manager.appendLedger('approval_rejected', { run_id: 'other', details });
    f.manager.rejectRun(f.manager.readState(), f.id);
    expect(f.events('approval_rejected').map(row => row.details.category)).toEqual(['A3', 'A5']);
  });

  it('refuses ambiguous mode declarations at recording time', () => {
    const f = fixture();
    expect(() => f.manager.recordIntegrityReceipt(f.manager.readState(), f.id, ['M3'], 'review',
      [{ mode: 'M3', reason: 'inapplicable' }])).toThrow(/integrity receipt/i);
    expect(fs.existsSync(integrityLogPath(f.root))).toBe(false);
  });

  it('checks the actual ledger event after a generic pre-commit callback', async () => {
    const f = fixture();
    await f.reject();
    const before = f.capture();
    const details = {};
    expect(() => f.manager.saveStateWithLedger(f.manager.readState(), 'approval_approved', {
      details, before_commit: () => { Object.assign(details, { category: 'A5', approval_id: f.id }); },
    })).toThrow(/A5/);
    expect(f.capture()).toEqual(before);
  });

  it('checks the requested digest and confirmation before evaluating a claim', async () => {
    const f = fixture();
    f.record();
    const before = f.capture();
    await expect(f.manager.approveFinalConclusions(f.manager.readState(), f.id, '0'.repeat(64)))
      .rejects.toThrow(/sha256 mismatch/);
    await expect(handleOrchRunApprove({
      project_root: f.root, approval_id: f.id, approval_packet_sha256: f.sha,
      // @ts-expect-error Exercise a JavaScript caller bypassing the tool schema.
      _confirm: false,
    })).rejects.toThrow(/confirmation/);
    expect(f.capture()).toEqual(before);
  });

  it.each(['skip', undefined])('requires a real receipt even with verify=%s', async setting => {
    const f = fixture();
    vi.stubEnv('NULLIUS_INTEGRITY_VERIFY', setting);
    const before = f.capture();
    await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
    expect(f.capture()).toEqual(before);
  });

  it.each(['early', 'future', 'invalid', 'other packet', 'contradiction', 'blank reason', 'all skipped'])(
    'refuses an inapplicable receipt (%s) before evaluating the conclusion', async kind => {
      const f = fixture();
      const receipt = f.record();
      if (kind === 'early') receipt.timestamp_utc = new Date(0).toISOString();
      if (kind === 'future') receipt.timestamp_utc = new Date(f.deadline + 1).toISOString();
      if (kind === 'invalid') receipt.timestamp_utc = 'unrecorded';
      if (kind === 'other packet') receipt.packet_sha256 = '0'.repeat(64);
      if (kind === 'all skipped') receipt.modes_checked = [];
      if (kind === 'contradiction') receipt.modes_skipped = [{ mode: 'M3', reason: 'none' }];
      if (kind === 'blank reason') receipt.modes_skipped = [{ mode: 'M2', reason: ' ' }];
      fs.writeFileSync(integrityLogPath(f.root), JSON.stringify(receipt) + '\n');
      const before = f.capture();
      await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
      expect(f.capture()).toEqual(before);
    },
  );
});

describe('ending a final-conclusions request', () => {
  it.each(['missing', 'wrong run', 'wrong packet'])('preserves a %s request history for reconciliation', kind => {
    const f = fixture();
    const request = f.events('approval_requested')[0];
    if (kind === 'wrong run') request.run_id = 'other';
    if (kind === 'wrong packet') request.details.packet_sha256 = 'a'.repeat(64);
    if (kind === 'missing') fs.unlinkSync(f.manager.ledgerPath);
    else fs.writeFileSync(f.manager.ledgerPath, JSON.stringify(request) + '\n');
    const before = f.capture();
    const state = f.manager.readState();
    expect(() => f.manager.rejectRun(state, f.id)).toThrow(/A5/);
    expect(f.capture()).toEqual(before);
    expect(state).toEqual(f.manager.readState());
  });

  it.each(['reject', 'block', 'escalate', 'refuse'])('will not replay %s when the ledger is ahead of state', action => {
    const f = fixture(action === 'refuse' ? 'reject' : action);
    const pending = fs.readFileSync(f.manager.statePath);
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    const end = () => action === 'refuse'
      ? f.manager.rejectRun(f.manager.readState(), f.id)
      : f.manager.enforceApprovalTimeout(f.manager.readState());
    end();
    // Model interruption after the durable append but before the state rename.
    fs.writeFileSync(f.manager.statePath, pending);
    const before = f.capture();
    expect(end).toThrow(/A5/);
    expect(f.capture()).toEqual(before);
    if (action === 'block' || action === 'escalate') {
      f.manager.rejectRun(f.manager.readState(), f.id);
      expect(f.events('approval_rejected')).toHaveLength(1);
      expect(f.manager.readState().run_status).toBe('completed');
    } else {
      const conflicting = () => action === 'refuse'
        ? f.manager.enforceApprovalTimeout(f.manager.readState())
        : f.manager.rejectRun(f.manager.readState(), f.id);
      expect(conflicting).toThrow(/A5/);
      expect(f.capture()).toEqual(before);
    }
  });

  it.each(['ledger', 'gate', 'artifact', 'history', 'previous refusal'])(
    'does not contradict an existing decision in %s even when state still says pending', source => {
      const f = fixture('reject');
      const state = f.manager.readState();
      const details = { category: 'A5', approval_id: f.id, packet_sha256: f.sha };
      if (source === 'ledger') {
        const row = { run_id: state.run_id, event_type: 'approval_approved',
          details: { ...details, final_conclusions_sha256: 'a'.repeat(64) } };
        fs.appendFileSync(f.manager.ledgerPath, JSON.stringify(row) + '\n');
      } else {
        if (source === 'gate') state.gate_satisfied.A5 = f.id;
        else if (source === 'artifact') state.artifacts.final_conclusions_v1 = 'final_conclusions_v1.json';
        else state.approval_history.push({
          ...details, ts: new Date().toISOString(), note: '', decision: source === 'history' ? 'approved' : 'rejected',
        });
        fs.writeFileSync(f.manager.statePath, JSON.stringify(state));
      }
      const before = f.capture();
      vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
      expect(() => f.manager.rejectRun(f.manager.readState(), f.id)).toThrow(/A5|final decision/);
      expect(() => f.manager.enforceApprovalTimeout(f.manager.readState())).toThrow(/A5|final decision/);
      expect(f.capture()).toEqual(before);
    },
  );

  it('preserves a valid last historical event without a trailing newline', async () => {
    const f = fixture();
    const previous = fs.readFileSync(f.manager.ledgerPath, 'utf8').trimEnd();
    fs.writeFileSync(f.manager.ledgerPath, previous);
    await f.reject();
    expect(fs.readFileSync(f.manager.ledgerPath, 'utf8').startsWith(previous + '\n')).toBe(true);
    expect(f.events('approval_rejected')).toHaveLength(1);
  });

  it.each(['awaiting', 'paused', 'block', 'escalate'])('leaves the computation completed after rejecting %s', async status => {
    const f = fixture(status === 'escalate' ? status : 'block');
    const receipt = fs.readFileSync(f.native);
    if (status === 'paused') f.manager.pauseRun(f.manager.readState());
    if (status === 'block' || status === 'escalate') {
      vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
      await expect(f.approve()).rejects.toThrow(/timed out/);
      expect(f.manager.readState().run_status).toBe(status === 'block' ? 'blocked' : 'needs_recovery');
    }
    fs.appendFileSync(f.packet, ' '); // a stale packet cannot be used to approve, but can be retired
    await expect(f.reject()).resolves.toMatchObject({ rejected: true, run_status: 'completed' });
    expect(f.manager.readState()).toMatchObject({
      pending_approval: null, run_status: 'completed', gate_satisfied: {},
      approval_history: [{ approval_id: f.id, decision: 'rejected', note: 'Limit the claim', packet_sha256: f.sha }],
    });
    expect(f.manager.readState().paused_from_status).toBeUndefined();
    expect(f.events('approval_rejected')).toMatchObject([{ details: { category: 'A5', to: 'completed' } }]);
    expect(deriveLedgerStatusFromOperatorEvent('approval_rejected', f.events('approval_rejected')[0].details, status))
      .toEqual({ status: 'completed', unmappedEvent: null });
    expect(fs.existsSync(f.pause)).toBe(false);
    expect(() => f.manager.resumeRun(f.manager.readState(), { force: true })).toThrow();
    await expect(f.reject()).rejects.toThrow(/pending/i);
    await expect(handleOrchRunCreate({ project_root: f.root, run_id: 'next', workflow_id: 'computation' }))
      .resolves.toMatchObject({ run_id: 'next', run_status: 'idle' });
    expect(fs.readFileSync(f.native)).toEqual(receipt);
  });

  it('keeps the same deadline over a pause and cannot replace even an expired request', async () => {
    const f = fixture();
    const initial = f.manager.readState().pending_approval;
    const replace = () => f.manager.requestApproval(f.manager.readState(), 'A5', {
      ...f.request, replace_pending: true, force: true,
    });
    expect(replace).toThrow();
    f.manager.pauseRun(f.manager.readState());
    await expect(f.approve()).rejects.toThrow();
    expect(replace).toThrow();
    f.manager.resumeRun(f.manager.readState());
    expect(f.manager.readState().pending_approval).toEqual(initial);
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    expect(replace).toThrow();
    expect(f.manager.readState().pending_approval).toEqual(initial);
    await f.reject();
    expect(f.events('approval_requested')).toHaveLength(1);
    expect(f.events('approval_approved')).toHaveLength(0);
  });

  it('restores a failed request and issues a new id only after explicit closure', async () => {
    const f = fixture();
    await f.reject();
    const state = f.manager.readState();
    const before = f.capture();
    expect(() => f.manager.requestApproval(state, 'A5', f.request)).toThrow(/packet path/);
    expect(f.capture()).toEqual(before);
    expect(state).toEqual(f.manager.readState());
    const updated = path.join(path.dirname(f.packet), '..', 'A5-0002');
    fs.mkdirSync(updated);
    const bytes = JSON.stringify({ run_id: 'done', approval_id: 'A5-0002', gate_id: 'A5' });
    fs.writeFileSync(path.join(updated, 'approval_packet_v1.json'), bytes);
    expect(f.manager.requestApproval(state, 'A5', {
      allow_completed: true, packet_path: path.relative(f.root, path.join(updated, 'packet.md')),
      packet_sha256: createHash('sha256').update(bytes).digest('hex'),
    })).toBe('A5-0002');
    expect(f.events('approval_requested')).toHaveLength(2);
    expect(f.events('approval_approved')).toHaveLength(0);
    f.manager.rejectRun(state, 'A5-0002');
    expect(f.events('approval_rejected').map(row => row.details.approval_id)).toEqual([f.id, 'A5-0002']);
  });

  it('applies an automatic rejection only to the request, also when paused', () => {
    const f = fixture('reject');
    f.manager.pauseRun(f.manager.readState());
    vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    expect(() => f.manager.resumeRun(f.manager.readState())).toThrow(/timed out/);
    expect(f.manager.readState()).toMatchObject({
      run_status: 'completed', pending_approval: null,
      approval_history: [{ decision: 'timeout_rejected', approval_id: f.id, packet_sha256: f.sha }],
    });
    expect(f.events('approval_timeout')).toMatchObject([{ details: { policy_action: 'reject', category: 'A5', to: 'completed' } }]);
    expect(deriveLedgerStatusFromOperatorEvent('approval_timeout', f.events('approval_timeout')[0].details, 'paused'))
      .toEqual({ status: 'completed', unmappedEvent: null });
    expect(fs.existsSync(f.pause)).toBe(false);
  });

  it('never removes an unrelated pause on rejection', async () => {
    const f = fixture();
    f.manager.pauseRun(f.manager.readState());
    fs.writeFileSync(f.pause, 'other');
    const before = f.capture();
    await expect(f.reject()).rejects.toThrow(/sentinel/);
    expect(f.capture()).toEqual(before);
  });

  it('restores the pending request when pause publication fails after rename', () => {
    const f = fixture();
    const state = f.manager.readState();
    const before = f.capture();
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'rename' && event.to === f.pause) throw new Error('injected pause failure');
    });
    try { expect(() => f.manager.pauseRun(state)).toThrow(/injected/); } finally { restore(); }
    expect(f.capture()).toEqual(before);
    expect(state).toEqual(f.manager.readState());
  });

  const faults = ['refuse', 'reject', 'block', 'escalate'].flatMap(action =>
    ['state', 'ledger'].map(target => ({ action, target })));
  it.each(faults)('rolls back $action after a failed $target write', ({ action, target }) => {
    const f = fixture(action === 'refuse' ? 'block' : action);
    const state = f.manager.readState();
    const before = f.capture();
    if (action !== 'refuse') vi.spyOn(Date, 'now').mockReturnValue(f.deadline + 1);
    const end = () => action === 'refuse' ? f.manager.rejectRun(state, f.id) : f.manager.enforceApprovalTimeout(state);
    let injected = false;
    let fd: number | undefined;
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'open' && event.path === f.manager.ledgerPath) fd = event.fd;
      if (!injected && (target === 'ledger' ? event.kind === 'write' && event.fd === fd
        : event.kind === 'rename' && event.to === f.manager.statePath)) {
        injected = true;
        throw new Error('injected refusal failure');
      }
    });
    try {
      expect(end).toThrow(/injected/);
    } finally { restore(); }
    expect(injected).toBe(true);
    expect(f.capture()).toEqual(before);
    expect(state).toEqual(f.manager.readState());
    end();
    expect(f.events(action === 'refuse' ? 'approval_rejected' : 'approval_timeout')).toHaveLength(1);
    const status = action === 'block' ? 'blocked' : action === 'escalate' ? 'needs_recovery' : 'completed';
    expect(f.manager.readState().run_status).toBe(status);
  });
});

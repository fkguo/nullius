import { appendValidityEvent, buildValidityEvent } from '../src/validity-ledger.js';
import { executionHistoryView } from '../src/computation/execution-history.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _setAtomicWriteAuditHook, type ArtifactRefV1, type ComputationResultV1 } from '@nullius/shared';
import * as memory from '../src/computation/memory-graph-hookup.js';
import { stageContextArtifact } from './computeLoopWritingReviewBridgeTestSupport.js';
import { executeComputationManifest, progressDelegatedComputationFollowups } from '../src/computation/index.js';
import { createRunArtifactRef } from '../src/computation/artifact-refs.js';
import { sha256File } from '../src/computation/io.js';
import { handleOrchRunRequestFinalConclusions } from '../src/orch-tools/final-conclusions.js';
import { handleOrchRunRecordVerification } from '../src/orch-tools/verification.js';
import { buildLiveProductionBinding, resolveVerifiedRunArtifact } from '../src/orch-tools/validation-chain-binding.js';
import {
  cleanupRegisteredDirs, createManifest, createPythonStep, initRunState,
  makeTmpDir, markA3Satisfied, registerCleanup,
} from './executeManifestTestUtils.js';

afterEach(cleanupRegisteredDirs);

const checker = String.raw`import argparse, hashlib, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--nullius-request')
p.add_argument('--nullius-verdict')
a = p.parse_args()
request = Path(a.nullius_request).read_bytes()
r = json.loads(request)
target, = [item for item in r['output_targets'] if item['path'].endswith('/sum.txt')]
raw = Path(target['path']).read_bytes()
def accepts(b):
    return int(b) == sum(range(1, 11)) and ('newline' not in r['disputed_dimensions'] or b.endswith(b'\n'))
control = not accepts(b'56\n')
ok = accepts(raw) and control
print(r['quantity_id'])
v = dict(schema_version=1, request_sha256=hashlib.sha256(request).hexdigest(), check_kind=r['check_kind'],
         status='pass' if ok else 'fail', summary='Matched.' if ok else 'Mismatch.',
         quantity_id=r['quantity_id'], layer_id=r['layer_id'], disputed_dimensions=r['disputed_dimensions'],
         consumed_output_observations=[dict(**item, sha256=hashlib.sha256(Path(item['path']).read_bytes()).hexdigest()) for item in r['output_targets']],
         negative_control_results=[dict(control_id=k, status='pass' if control else 'fail') for k in r['required_negative_control_ids']])
Path(a.nullius_verdict).write_text(json.dumps(v))
raise SystemExit(0 if ok else 1)
`;

async function fixture(withReview = false, preflight?: string[]) {
  const projectRoot = fs.realpathSync.native(makeTmpDir());
  registerCleanup(projectRoot);
  const runId = 'checked';
  const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
  const manager = initRunState(projectRoot, runId);
  markA3Satisfied(manager, 'A3-0001');
  createPythonStep(runDir, 'sum.py', "from pathlib import Path\nPath('sum.txt').write_text(str(10*11//2))\n");
  const outputs = ['sum.txt'];
  if (withReview) {
    outputs.push('research_feedback.json');
    fs.appendFileSync(path.join(runDir, 'computation/sum.py'), `Path('research_feedback.json').write_text('{"feedback_signal":"success"}')\n`);
    stageContextArtifact(runDir, 'section_output', 'seed');
    stageContextArtifact(runDir, 'reviewer_report', 'review');
  }
  const manifestPath = createManifest(runDir, {
    ...(preflight ? { preflight } : {}),
    schema_version: 1, entry_point: { script: 'sum.py', tool: 'python' },
    steps: [{ id: 'sum', tool: 'python', script: 'sum.py', expected_outputs: outputs }],
    environment: { platform: 'any' }, dependencies: {},
  });
  const execution = await executeComputationManifest({ projectRoot, runId, runDir, manifestPath });
  expect(execution.status).toBe('completed');
  fs.writeFileSync(path.join(runDir, 'check.py'), checker);
  const manifest = createRunArtifactRef(runId, runDir, manifestPath, 'reference');
  const args = {
    project_root: projectRoot, run_id: runId, checker_runtime: 'python3', checker_path: 'check.py',
    evidence_paths: outputs.map(file => 'computation/' + file), summary: 'Operator note.', check_kind: 'decisive_verification',
    confidence_level: 'high', quantity_id: 'sum', layer_id: 'text', disputed_dimensions: ['value'],
    reference_provenance: [{ reference_id: 'input', uri: manifest.uri, sha256: manifest.sha256 }],
    required_negative_control_ids: ['shifted'], status: 'passed',
  } as const;
  type Input = Parameters<typeof handleOrchRunRecordVerification>[0];
  const verify = (options: Partial<Input> = {}) => handleOrchRunRecordVerification({
    ...args, ...options,
  } as Input) as Promise<{ status: string; check_run_uri: string; subject_status: string }>;
  const gate = async () => {
    const response = await handleOrchRunRequestFinalConclusions({ project_root: projectRoot, run_id: runId });
    expect(response).toMatchObject({ ready_for_final_conclusions: false, requires_approval: false });
    expect(manager.readState().pending_approval).toBeNull();
    expect(manager.readState().approval_seq.A5).toBe(0);
    expect(fs.existsSync(path.join(runDir, 'final_conclusions_v1.json'))).toBe(false);
    return response;
  };
  const index = path.join(runDir, 'artifacts/computation_result_v1.json');
  const result = () => JSON.parse(fs.readFileSync(index, 'utf8')) as ComputationResultV1;
  const refs = () => result().verification_refs!;
  const file = (ref: ArtifactRefV1) => resolveVerifiedRunArtifact(runDir, runId, ref, ref.kind ?? 'artifact').filePath;
  const read = (ref: ArtifactRefV1) => JSON.parse(fs.readFileSync(file(ref), 'utf8'));
  const verifyBytes = (saved = refs()) => {
    saved.subject_refs!.forEach(file);
    saved.coverage_refs!.forEach(file);
    saved.subject_verdict_refs!.forEach(file);
    for (const ref of saved.check_run_refs ?? []) {
      const check = read(ref);
      check.input_artifact_refs?.forEach(file);
      check.output_artifact_refs?.forEach(file);
      if (check.check_role === 'decisive') {
        const binding = read(check.validation_chain_binding_ref);
        [binding.checker_ref, binding.checker_request_ref, binding.structured_verdict_ref,
          binding.execution.stdout_ref, binding.execution.stderr_ref].forEach(file);
      }
    }
  };
  return { manager, projectRoot, runDir, runId, index, verify, gate, refs, result, file, read, verifyBytes };
}

const line = { quantity_id: 'line', disputed_dimensions: ['value', 'newline'], status: 'failed' as const };
const incomplete = { gate_decision: 'unavailable', gate_summary: expect.stringMatching(/closure.*incomplete/i) };

describe('immutable checker attempts and current coverage', () => {
  it('accepts a different root spelling while preserving script identity and the exact argument vector', async () => {
    const f = await fixture(false, ['python3', '-c', 'pass', '{entry}']);
    const parent = makeTmpDir();
    registerCleanup(parent);
    const alternateParent = path.join(parent, 'alias');
    fs.symlinkSync(path.dirname(f.projectRoot), alternateParent, 'dir');
    const alias = path.join(alternateParent, path.basename(f.projectRoot));
    const result = f.result();
    const aliasScope = { projectRoot: alias, runId: f.runId, runDir: path.join(alias, 'artifacts/runs', f.runId), computationResult: result };
    expect(() => buildLiveProductionBinding(aliasScope)).not.toThrow();
    const ref = result.produced_artifact_refs.find(item => item.kind === 'execution_status')!;
    const file = f.file(ref);
    const status = JSON.parse(fs.readFileSync(file, 'utf8'));
    const original = [...status.steps[0].command];
    fs.copyFileSync(original[1], original[1] + '.duplicate');
    for (const cmd of [[original[0], original[1] + '.duplicate'], [...original, 'another-arg']]) {
      status.steps[0].command = cmd;
      fs.writeFileSync(file, JSON.stringify(status));
      Object.assign(ref, createRunArtifactRef(f.runId, f.runDir, file, 'execution_status'));
      expect(() => buildLiveProductionBinding(aliasScope)).toThrow(/structured argv/);
    }
  });

  it('binds exactly three successful preflight logs in addition to all step receipts', async () => {
    const f = await fixture(false, ['python3', '-c', 'pass']);
    const computationResult = f.result();
    const logs = computationResult.produced_artifact_refs.filter(ref => ref.kind === 'execution_log');
    const preflight = logs.filter(ref => f.file(ref).includes('/logs/preflight/'));
    expect(logs).toHaveLength(8);
    expect(preflight.map(ref => path.basename(f.file(ref))).sort()).toEqual(['meta.json', 'stderr.txt', 'stdout.txt']);
    expect(await f.verify()).toMatchObject({ subject_status: 'verified' });
    expect(await f.gate()).toMatchObject(incomplete);
    const scope = { ...f, computationResult };
    computationResult.produced_artifact_refs.push(preflight[0]!);
    expect(() => buildLiveProductionBinding(scope)).toThrow(/execution logs/i);
    computationResult.produced_artifact_refs.pop();
    const stderr = preflight.find(ref => ref.uri.endsWith('stderr.txt'))!;
    fs.appendFileSync(f.file(stderr), 'changed');
    expect(await f.gate()).toMatchObject({ gate_decision: 'unavailable', gate_summary: expect.stringMatching(/execution logs|hash/i) });
    const metadata = preflight.find(ref => ref.uri.endsWith('meta.json'))!;
    fs.writeFileSync(f.file(metadata), JSON.stringify({ ...f.read(metadata), command: ['true'] }));
    expect(() => buildLiveProductionBinding(scope)).toThrow(/preflight/i);
  });

  it('keeps the previous receipt and all referenced bytes after a missing checker or a verdict-less exit', async () => {
    const f = await fixture();
    await f.verify();
    const initial = f.refs();
    const hash = sha256File(f.index);
    await expect(f.verify({ checker_path: 'missing.py' })).rejects.toThrow(/existing regular file/i);
    f.verifyBytes(initial);
    fs.writeFileSync(path.join(f.runDir, 'broken.py'), "print('interrupted')\nraise SystemExit(2)\n");
    await expect(f.verify({ checker_path: 'broken.py', quantity_id: 'different' })).rejects.toThrow(/did not produce/i);
    expect(sha256File(f.index)).toBe(hash);
    f.verifyBytes(initial);
    expect(await f.gate()).toMatchObject(incomplete);
    const chain = path.join(f.runDir, 'artifacts/validation-chain');
    const attempts = fs.readdirSync(chain).map(name => path.join(chain, name));
    expect(attempts).toHaveLength(2);
    expect(attempts.some(dir => fs.readFileSync(path.join(dir, 'checker_stdout.txt'), 'utf8') === 'interrupted\n')).toBe(true);
  });

  it.each(['interrupt', 'index', 'production'] as const)('rechecks publication at the final rename under %s fault', async fault => {
    const f = await fixture();
    await f.verify();
    const previous = f.refs();
    let expected = fs.readFileSync(f.index, 'utf8');
    let staged: number | undefined;
    let injected = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'open' && event.path.startsWith(f.index + '.tmp.')) staged = event.fd;
      if (event.kind !== 'fsync' || event.fd !== staged || injected) return;
      injected = true;
      if (fault === 'interrupt') throw new Error('injected interruption');
      if (fault === 'index') {
        expected += '\n'; // A concurrent writer, even if the JSON value is unchanged.
        fs.writeFileSync(f.index, expected);
      } else fs.writeFileSync(path.join(f.runDir, 'computation/sum.txt'), '61');
    });
    try {
      await expect(f.verify({ quantity_id: 'second' })).rejects.toThrow(/interruption|changed|hash|output/i);
    } finally { restore(); }
    expect(injected).toBe(true);
    expect(fs.readFileSync(f.index, 'utf8')).toBe(expected);
    if (fault === 'production') fs.writeFileSync(path.join(f.runDir, 'computation/sum.txt'), '55');
    f.verifyBytes(previous);
    expect(await f.gate()).toMatchObject(incomplete);
  });

  it.each(['line first', 'value first'])('retains every decisive dimension and blocks A5 with %s', async order => {
    const f = await fixture();
    const seed = f.refs();
    const first = await f.verify(order === 'line first' ? { ...line } : {});
    const saved = f.refs();
    const second = await f.verify(order === 'line first' ? {} : { ...line });
    expect(f.refs().check_run_refs?.map(ref => ref.uri)).toEqual([first.check_run_uri, second.check_run_uri]);
    expect(new Set(f.refs().check_run_refs?.map(ref => f.read(ref).check_run_id)).size).toBe(2);
    f.verifyBytes(seed);
    f.verifyBytes(saved);
    f.verifyBytes();
    expect(f.read(f.refs().subject_verdict_refs![0]!)).toMatchObject({ status: 'failed', check_run_refs: f.refs().check_run_refs });
    expect(f.read(f.refs().coverage_refs![0]!).summary).toMatchObject({ subjects_failed: 1, subjects_verified: 0 });
    expect(second.subject_status).toBe('failed');
    expect(f.result().workspace_feedback.events.at(-1)?.payload).toMatchObject({ verification_status: 'failed' });
    expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
    await expect(f.verify({ ...line, status: 'passed' })).rejects.toThrow(/cannot replace or upgrade/i);
    expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
  });

  it('does not turn a historical A5 into current approval after an adverse check', async () => {
    const f = await fixture();
    await f.verify(line);
    const state = f.manager.readState();
    state.gate_satisfied.A5 = 'A5-historical';
    f.manager.saveState(state);
    expect(await f.gate()).toMatchObject({ approval_id: 'A5-historical', gate_decision: 'block' });
    expect(f.manager.readState().gate_satisfied.A5).toBe('A5-historical');
  });

  it('checks active execution both before launching the checker and when publishing', async () => {
    const f = await fixture();
    const evidence = fs.readFileSync(f.index);
    const rule = (event: 'void' | 'reinstate') => appendValidityEvent(f.projectRoot,
      buildValidityEvent({ run_id: f.runId, event, reason: 'control', actor: 'test' }));
    rule('void');
    await expect(f.verify()).rejects.toThrow(/current valid.*void/);
    expect(fs.existsSync(path.join(f.runDir, 'artifacts/validation-chain'))).toBe(false);
    expect(fs.readFileSync(f.index)).toEqual(evidence);
    rule('reinstate');
    let fd: number | undefined;
    let injected = false;
    const restore = _setAtomicWriteAuditHook(entry => {
      if (entry.kind === 'open' && entry.path.startsWith(f.index + '.tmp.')) fd = entry.fd;
      if (entry.kind === 'fsync' && entry.fd === fd && !injected) {
        injected = true;
        rule('void');
      }
    });
    try { await expect(f.verify()).rejects.toThrow(/current valid/); } finally { restore(); }
    expect(injected).toBe(true);
    expect(fs.readFileSync(f.index)).toEqual(evidence);
    rule('reinstate');
    expect(await f.verify()).toMatchObject({ subject_status: 'verified' });
  });

  it('restores the last published verification when the state write fails after replacing the index', async () => {
    const f = await fixture();
    await f.verify({ ...line });
    const prior = fs.readFileSync(f.index);
    const ledger = fs.readFileSync(f.manager.ledgerPath);
    let switched = false;
    let interrupted = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'rename' && event.to === f.index) switched = true;
      if (switched && !interrupted && event.kind === 'open' && event.path.startsWith(f.manager.statePath)) {
        interrupted = true;
        throw new Error('interrupted state update');
      }
    });
    try {
      await expect(f.verify()).rejects.toThrow(/interrupted state update/);
    } finally { restore(); }
    expect(interrupted).toBe(true);
    expect(fs.readFileSync(f.index)).toEqual(prior);
    expect(fs.readFileSync(f.manager.ledgerPath)).toEqual(ledger);
    expect(executionHistoryView(f.projectRoot).included[0]).toMatchObject({ recorded_decisive_checks: 'failed' });
  });

  it('detects a byte-for-byte rollback to a previously passing aggregate', async () => {
    const f = await fixture();
    const seed = fs.readFileSync(f.index);
    await f.verify();
    const passed = fs.readFileSync(f.index);
    await f.verify({ ...line });
    const failed = fs.readFileSync(f.index);
    for (const old of [seed, passed]) {
      fs.writeFileSync(f.index, old);
      const current = executionHistoryView(f.projectRoot).included[0];
      expect(current).toMatchObject({ recorded_decisive_checks: 'unknown', verification_index_error: expect.stringMatching(/latest committed/i) });
      await expect(f.verify()).rejects.toThrow(/latest committed/i);
      expect(fs.readFileSync(f.index)).toEqual(old);
    }
    fs.writeFileSync(f.index, failed);
    expect(executionHistoryView(f.projectRoot).included[0]).toMatchObject({ recorded_decisive_checks: 'failed' });
    expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
  });

  it('keeps an unexpected decisive failure active even after a prior pass', async () => {
    const f = await fixture();
    await f.verify();
    const previous = f.refs();
    await expect(f.verify({ ...line, status: 'passed' })).rejects.toMatchObject({
      data: expect.objectContaining({ recorded: true, checker_status: 'failed', subject_status: 'failed' }),
    });
    f.verifyBytes(previous);
    expect(f.refs().check_run_refs).toHaveLength(2);
    const history = () => executionHistoryView(f.projectRoot).included[0];
    expect(history()).toMatchObject({ recorded_decisive_checks: 'failed', validation: 'unknown', verification_index_error: null });
    const bytes = fs.readFileSync(f.index);
    const omitted = JSON.parse(bytes.toString());
    omitted.verification_refs.check_run_refs.pop();
    fs.writeFileSync(f.index, JSON.stringify(omitted));
    expect(history()).toMatchObject({ recorded_decisive_checks: 'unknown', verification_index_error: expect.any(String) });
    fs.writeFileSync(f.index, bytes);
    expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
    expect((await f.verify()).subject_status).toBe('failed');
    const hash = sha256File(f.index);
    await expect(f.verify({ status: 'failed' })).rejects.toThrow(/cannot replace or upgrade/i);
    expect(sha256File(f.index)).toBe(hash);
  });

  it('allows only explicit same-surface replacement and retains the superseded bytes and reason', async () => {
    const f = await fixture();
    fs.writeFileSync(path.join(f.runDir, 'wrong.py'), checker.replace('sum(range(1, 11))', 'sum(range(1, 10))'));
    const old = await f.verify({ status: 'failed', checker_path: 'wrong.py' });
    const original = f.refs();
    const repeat = await f.verify();
    expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
    const hash = sha256File(f.index);
    const replacement = { supersedes_check_run_uri: old.check_run_uri, supersession_reason: 'Correct the off-by-one reference.' };
    for (const changed of [
      { quantity_id: 'other' }, { layer_id: 'other' }, { disputed_dimensions: ['other'] },
      { required_negative_control_ids: ['other'] }, { supersession_reason: '  ' }, { supersedes_check_run_uri: 'unknown' },
    ]) {
      await expect(f.verify({ ...replacement, ...changed })).rejects.toThrow(/supersed|supersession|replace/i);
      expect(sha256File(f.index)).toBe(hash);
    }
    const current = await f.verify(replacement);
    expect(current.subject_status).toBe('verified');
    expect(f.refs().check_run_refs!.map(ref => ref.uri)).toEqual([repeat.check_run_uri, current.check_run_uri]);
    const replacementRef = f.read(f.refs().check_run_refs![1]!).input_artifact_refs
      .find((ref: ArtifactRefV1) => ref.kind === 'verification_supersession');
    expect(f.read(replacementRef)).toMatchObject({ supersedes: original.check_run_refs![0], reason: replacement.supersession_reason });
    f.verifyBytes(original);
    expect(await f.gate()).toMatchObject(incomplete);
    await expect(f.verify(replacement)).rejects.toThrow(/supersed|supersession|replace/i);
    fs.appendFileSync(f.file(replacementRef), '\n');
    expect(await f.gate()).toMatchObject({ gate_decision: 'unavailable', gate_summary: expect.stringMatching(/hash/i) });
  });

  it('returns the committed receipt with an explicit warning if memory recording fails', async () => {
    const f = await fixture();
    const record = vi.spyOn(memory, 'recordVerificationToMemoryGraph').mockRejectedValueOnce(new Error('memory unavailable'));
    try {
      const receipt = await f.verify();
      expect(receipt).toMatchObject({
        recorded: true, status: 'passed', check_run_uri: f.refs().check_run_refs![0].uri,
        memory_graph_warning: expect.stringMatching(/memory unavailable/i),
      });
      expect(record).toHaveBeenCalledTimes(1);
      f.verifyBytes();
      expect(await f.gate()).toMatchObject(incomplete);
    } finally { record.mockRestore(); }
  });

  it.each(['during draft', 'before resumption'])('does not lose a failure recorded %s when refreshing the review handoff', async timing => {
    const f = await fixture(true);
    const stale = f.result();
    const draft = stale.workspace_feedback.tasks.find(task => task.kind === 'draft_update')!;
    const completed = { delegate_assignments: [{ task_id: draft.task_id, task_kind: 'draft_update', status: 'completed' }] };
    let failure: string | undefined;
    const completeDraft = async () => {
      stageContextArtifact(f.runDir, 'section_output', 'completed', { taskRef: { taskId: draft.task_id, taskKind: 'draft_update' } });
      failure = (await f.verify(line)).check_run_uri;
      expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
    };
    if (timing === 'before resumption') {
      await completeDraft();
      fs.writeFileSync(path.join(f.runDir, 'team-execution-state.json'), JSON.stringify(completed));
    }
    const calls: string[] = [];
    const outcome = await progressDelegatedComputationFollowups({
      ...f, computationResult: stale,
      launchTask: async ({ task }) => {
        calls.push(task.kind);
        if (task.kind === 'draft_update') await completeDraft();
        return { launchResult: { status: 'launched', task_id: task.task_id, task_kind: task.kind }, teamState: completed as never };
      },
    });
    expect(outcome).toMatchObject({ status: 'blocked_by_gate', task_kind: 'review', error: expect.stringMatching(/mismatch/i) });
    expect(calls).toEqual(timing === 'during draft' ? ['draft_update'] : []);
    expect(f.refs().check_run_refs![0].uri).toEqual(failure);
    const review = f.result().followup_bridge_refs.find(ref => ref.uri.includes('review_followup_bridge'))!;
    expect(f.read(review).verification_refs).toEqual(f.refs());
    expect(await f.gate()).toMatchObject({ gate_decision: 'block' });
  });

  it.each(['missing verdict', 'corrupt bridge', 'interrupted publication'])('protects the review handoff under %s', async fault => {
    const f = await fixture(true);
    await f.verify();
    const result = f.result();
    const original = result.followup_bridge_refs.find(ref => ref.uri.includes('review_followup_bridge'))!;
    const originalPath = f.file(original);
    const originalBytes = fs.readFileSync(originalPath);
    const draft = result.workspace_feedback.tasks.find(task => task.kind === 'draft_update')!;
    stageContextArtifact(f.runDir, 'section_output', 'reviewable', { taskRef: { taskId: draft.task_id, taskKind: 'draft_update' } });
    const completed = { delegate_assignments: [{ task_id: draft.task_id, task_kind: 'draft_update', status: 'completed' }] };
    fs.writeFileSync(path.join(f.runDir, 'team-execution-state.json'), JSON.stringify(completed));
    const launchTask = vi.fn(async ({ task, computationResult }) => {
      const live = computationResult.followup_bridge_refs.find((ref: ArtifactRefV1) => ref.uri.includes('review_followup_bridge'));
      expect(task.metadata.bridge_uri).toBe(live.uri);
      expect(f.read(live).context.draft_source_artifact_name).toContain('reviewable');
      return { launchResult: { status: 'launched' as const }, teamState: null };
    });
    const resume = () => progressDelegatedComputationFollowups({ ...f, computationResult: result, launchTask });
    if (fault === 'missing verdict') {
      const check = f.read(f.refs().check_run_refs![0]!);
      fs.unlinkSync(f.file(f.read(check.validation_chain_binding_ref).structured_verdict_ref));
      expect(await resume()).toMatchObject({ status: 'blocked_by_gate', error: expect.stringMatching(/missing/i) });
      expect(launchTask).not.toHaveBeenCalled();
    } else if (fault === 'corrupt bridge') {
      fs.appendFileSync(originalPath, '\n');
      await expect(resume()).rejects.toThrow(/hash/i);
      expect(launchTask).not.toHaveBeenCalled();
    } else {
      const hash = sha256File(f.index);
      let staged: number | undefined;
      const restore = _setAtomicWriteAuditHook(event => {
        if (event.kind === 'open' && event.path.startsWith(f.index + '.tmp.')) staged = event.fd;
        if (event.kind === 'fsync' && event.fd === staged) throw new Error('interrupted review publication');
      });
      try { await expect(resume()).rejects.toThrow(/interrupted review publication/); } finally { restore(); }
      expect(launchTask).not.toHaveBeenCalled();
      expect(sha256File(f.index)).toBe(hash);
      expect(fs.readFileSync(f.file(original))).toEqual(originalBytes);
      expect(await resume()).toMatchObject({ status: 'launched' });
      expect(launchTask).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(f.file(original))).toEqual(originalBytes);
      f.verifyBytes();
      // Same draft and bridge, newer verification. The current result alone
      // can change the gate without another bridge publication.
      await f.verify(line);
      const latest = sha256File(f.index);
      expect(await resume()).toMatchObject({ status: 'blocked_by_gate', error: expect.stringMatching(/mismatch/i) });
      expect(launchTask).toHaveBeenCalledTimes(1);
      expect(sha256File(f.index)).toBe(latest);
    }
  });

  it.each(['request', 'verdict'])('revalidates an older %s after another pass and refuses to discard broken history', async target => {
    const f = await fixture();
    await f.verify();
    const first = f.read(f.refs().check_run_refs![0]!);
    const binding = f.read(first.validation_chain_binding_ref);
    await f.verify({ quantity_id: 'second' });
    const hash = sha256File(f.index);
    if (target === 'request') fs.appendFileSync(f.file(binding.checker_request_ref), '\n');
    else fs.unlinkSync(f.file(binding.structured_verdict_ref));
    expect(await f.gate()).toMatchObject({ gate_decision: 'unavailable', gate_summary: expect.stringMatching(/missing|hash/i) });
    await expect(f.verify()).rejects.toThrow(/missing|hash/i);
    expect(sha256File(f.index)).toBe(hash);
  });
});

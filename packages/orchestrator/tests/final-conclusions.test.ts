import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  _setAtomicWriteAuditHook, createMemoryGraph, type ArtifactRefV1, type FinalConclusionsV1, type VerificationCoverageV1,
} from '@nullius/shared';
import * as packets from '../src/approval-packet.js';
import { SNAPSHOT_NAME } from '../src/export-archive.js';
import { checkSnapshot } from '../src/export-snapshot.js';
import { handleOrchRunApprovalsList } from '../src/orch-tools/approval.js';
import { handleOrchRunStatus } from '../src/orch-tools/create-status-list.js';
import { prepareFinalConclusionsApproval, readFinalConclusionsView } from '../src/orch-tools/final-conclusions.js';
import { readRunListView } from '../src/orch-tools/run-read-model.js';
import { resolveVerifiedRunArtifact, verificationDigest } from '../src/orch-tools/validation-chain-binding.js';
import { notebookCloseoutGate } from '../src/notebook-result-links.js';
import { StateManager } from '../src/state-manager.js';
import { writeJson } from './executeManifestTestUtils.js';
import {
  emptyRegistry, makeTempProjectRoot, prepareClaim, prepareCompletedRun, readJson, requirement, sha256, statement,
} from './finalConclusionsTestSupport.js';

afterEach(() => { vi.restoreAllMocks(); });

type Candidate = Awaited<ReturnType<typeof prepareClaim>>;

function expectNoRequest(manager: StateManager) {
  expect(manager.readState()).toMatchObject({
    run_status: 'completed', approval_seq: { A5: 0 }, pending_approval: null, approval_history: [],
  });
}

const unavailable = {
  status: 'unavailable', gate_decision: 'unavailable', gate_id: 'A5',
  requires_approval: false, ready_for_final_conclusions: false,
};

describe('decisive evidence before A5', () => {
  it('checks the actual output and retains the limited dependency record without inferring a claim', async () => {
    const f = await prepareClaim();
    expect(notebookCloseoutGate(f.projectRoot).decision).toBe('pass');
    const result = f.result();
    expect(result.verification_refs?.check_run_refs).toMatchObject([{ kind: 'verification_check_run', uri: f.check.check_run_uri }]);
    const load = (ref: ArtifactRefV1) => readJson(resolveVerifiedRunArtifact(f.runDir, f.runId, ref, 'verification').filePath);
    const check = load(result.verification_refs!.check_run_refs![0]!) as { validation_chain_binding_ref: ArtifactRefV1 };
    expect(load(check.validation_chain_binding_ref)).toMatchObject({
      dependency_closure_status: 'incomplete_declared_and_locked_not_syscall_traced',
      input_refs: [{ uri: 'rep://runs/M-A5-1/artifact/computation%2Fresult.json' }],
    });
    expect(load(result.verification_refs!.subject_verdict_refs![0]!)).toMatchObject({
      status: 'verified', summary: 'total check: pass', missing_decisive_checks: [],
      check_run_refs: [{ uri: f.check.check_run_uri }],
    });
    expect(load(result.verification_refs!.coverage_refs![0]!)).toMatchObject({
      summary: { subjects_total: 1, subjects_verified: 1, subjects_failed: 0, subjects_blocked: 0, subjects_not_attempted: 0 },
      missing_decisive_checks: [],
    });
    expect(result.workspace_feedback?.workspace.nodes).toContainEqual(expect.objectContaining({
      node_id: 'decision:verification:' + f.runId, kind: 'decision',
      metadata: expect.objectContaining({ boundary: 'verification', verification_status: 'passed' }),
    }));
    expect(result.workspace_feedback?.events).toContainEqual(expect.objectContaining({
      event_type: 'intervention_recorded', payload: expect.objectContaining({
        intervention_kind: 'verify', boundary: 'verification', verification_status: 'passed',
      }),
    }));
    for (const response of [await f.request(), JSON.parse(await f.cli('final-conclusions', '--run-id', f.runId))]) {
      expect(response).toMatchObject({ ...unavailable, run_id: f.runId, gate_summary: expect.stringMatching(/closure.*incomplete/i) });
    }
    expectNoRequest(f.manager);
    expect((await f.status()).pending_approval).toBeNull();
    expect(await handleOrchRunApprovalsList({ ...f.scope, gate_filter: 'all', include_history: false })).toMatchObject({ approvals: [] });
  });

  it.each(['failed', 'blocked'] as const)('keeps a %s decisive check blocking', async status => {
    const f = await prepareCompletedRun({ omitLast: status === 'failed' });
    const dimensions = status === 'blocked' ? ['value', 'endpoints', 'units'] : f.args.disputed_dimensions;
    expect(await f.verify({ status, disputed_dimensions: dimensions })).toMatchObject({ status, subject_status: status });
    expect(await f.request()).toMatchObject({ status: 'blocked', gate_decision: 'block', ready_for_final_conclusions: false });
    expectNoRequest(f.manager);
  });

  it('does not auto-validate an unchecked output or accept a missing coverage reference', async () => {
    const f = await prepareCompletedRun();
    expect(await f.request()).toMatchObject(unavailable);
    await f.verify();
    const result = f.result();
    delete result.verification_refs!.coverage_refs;
    writeJson(f.resultFile, result);
    expect(await f.request()).toMatchObject(unavailable);
    expectNoRequest(f.manager);
  });

  it('requires an explicit reason to replace a check through the CLI', async () => {
    const f = await prepareCompletedRun();
    const args = [
      'verify', '--run-id', f.runId, '--status', 'passed', '--summary', f.args.summary,
      '--evidence-path', f.args.evidence_paths[0]!, '--checker-path', f.args.checker_path,
      '--checker-runtime', f.args.checker_runtime, '--quantity-id', f.args.quantity_id, '--layer-id', f.args.layer_id,
      '--reference-provenance-json', JSON.stringify(f.args.reference_provenance[0]),
      ...f.args.disputed_dimensions.flatMap(d => ['--disputed-dimension', d]),
      '--required-negative-control-id', f.args.required_negative_control_ids[0]!, '--confidence-level', 'high',
    ];
    const first = JSON.parse(await f.cli(...args));
    expect(first).toMatchObject({ recorded: true, status: 'passed', run_id: f.runId });
    args.push('--supersedes-check-run-uri', first.check_run_uri);
    await expect(f.cli(...args)).rejects.toThrow(/supersession-reason/);
    const repeated = JSON.parse(await f.cli(...args, '--supersession-reason', 'Repeat to check stability.'));
    expect(repeated.check_run_uri).not.toBe(first.check_run_uri);
    expect(f.result().verification_refs?.check_run_refs).toMatchObject([{ uri: repeated.check_run_uri }]);
    expect(JSON.parse(await f.cli('final-conclusions', '--run-id', f.runId))).toMatchObject(unavailable);
  });
});


async function pending(f: Candidate) {
  const request = await f.submit();
  expect(request).toMatchObject({
    status: 'requires_approval', requires_approval: true, gate_decision: 'pass', gate_id: 'A5', approval_id: f.id,
  });
  expect(request.approval_packet_sha256).toBe(sha256(fs.readFileSync(f.packet)));
  expect(f.manager.readState()).toMatchObject({
    pending_approval: { approval_id: f.id, category: 'A5' }, approval_seq: { A5: 1 }, approval_history: [],
  });
  expect(fs.existsSync(f.artifact)).toBe(false);
  return request;
}

async function refused(f: Candidate, summary: RegExp) {
  expect(await f.submit()).toMatchObject({
    status: expect.stringMatching(/^(not_ready|unavailable)$/), gate_summary: expect.stringMatching(summary),
    requires_approval: false, ready_for_final_conclusions: false,
  });
  expectNoRequest(f.manager);
  expect(fs.existsSync(f.packet)).toBe(false);
}

describe('evidence required for the proposed statement', () => {
  it('accepts a complete quotation with an abbreviation and inline emphasis', async () => {
    const f = await prepareClaim();
    const quote = 'In Fig. A the sum is fourteen. Both endpoints are included.';
    fs.writeFileSync(f.notebookFile, f.text.replace(statement, quote.replace('fourteen', '**fourteen**')));
    f.review('full-quote');
    writeJson(f.claimFile, { ...f.claim, statement: quote });
    await pending(f);
  });

  it('shows an explicitly superseded failure and the reason in both review views', async () => {
    const f = await prepareClaim();
    const checker = fs.readFileSync(f.file(f.args.checker_path!), 'utf8');
    const bad = 'verification/offset.py';
    fs.writeFileSync(f.file(bad), checker.replace('answer == expected[q]', 'answer == expected[q] + 1'));
    const failure = await f.verify({ status: 'failed', checker_path: bad });
    expect(failure.status).toBe('failed');
    expect(await f.submit()).toMatchObject({ status: 'blocked', gate_decision: 'block', requires_approval: false });
    expectNoRequest(f.manager);
    const reason = 'Remove the erroneous offset in the checker.';
    await f.verify({ supersedes_check_run_uri: failure.check_run_uri, supersession_reason: reason });
    await pending(f);
    for (const name of ['packet.md', 'packet_short.md']) {
      const text = fs.readFileSync(f.file(f.approvalDir + '/' + name), 'utf8');
      expect(text).toContain('Superseded check (failed): total check: fail');
      expect(text).toContain(reason);
    }
    expect(fs.readFileSync(f.packet, 'utf8')).toContain(failure.check_run_uri);
  });

  it('requires a current registration and a unique assertion with a direct link in its own section', async () => {
    const f = await prepareClaim();
    const registry = fs.readFileSync(f.index);
    fs.writeFileSync(f.index, emptyRegistry);
    await refused(f, /register/i);
    fs.writeFileSync(f.index, registry);

    const executionSummary = f.result().summary;
    for (const [i, replacement] of [
      '', '<!-- ' + statement + ' -->\n\n', statement + ' ' + statement, 'It is false that ' + statement,
      statement + '\n\n## Unrelated evidence\n\n', executionSummary,
    ].entries()) {
      fs.writeFileSync(f.notebookFile, f.text.replace(statement, replacement));
      f.review('revision-' + i);
      if (replacement === executionSummary) writeJson(f.claimFile, { ...f.claim, statement: executionSummary });
      const gate = notebookCloseoutGate(f.projectRoot);
      expect(gate.decision, replacement + ' — ' + gate.summary).toBe('pass');
      await refused(f, /statement|link|summary|covered/i);
    }
  });

  it('refuses wrong layers, missing dimensions, unregistered results and controls without an observation', async () => {
    const f = await prepareClaim();
    const original = f.claim.requirements[0]!;
    const control = original.controls[0]!;
    for (const changes of [
      { layer_id: 'intermediate' }, { disputed_dimensions: [...original.disputed_dimensions, 'units'] },
      { result_id: 'absent' }, { controls: [{ ...control, id: 'unmeasured' }] },
      { controls: [{ ...control, artifact: control.artifact.replace('stdout', 'stderr') }] },
      { controls: [{ ...control, artifact: 'computation/result.json' }] },
    ]) {
      writeJson(f.claimFile, { ...f.claim, requirements: [{ ...original, ...changes }] });
      await refused(f, /0\/1/);
    }
    writeJson(f.claimFile, { ...f.claim, unresolved_dependencies: ['Input conversion not determined.'] });
    await refused(f, /dependenc/i);
    writeJson(f.claimFile, f.claim);
    await pending(f);
  });

  it('counts required quantities separately and binds each control to the check that ran it', async () => {
    const f = await prepareClaim();
    const total = f.claim.requirements[0]!;
    const count = { ...total, quantity_id: 'count', criterion: 'Exactly four integers.' };
    writeJson(f.claimFile, { ...f.claim, requirements: [total, count] });
    await refused(f, /1\/2.*count/i);
    const second = await f.verify({ quantity_id: 'count' });
    expect(second).toMatchObject({ status: 'passed', subject_status: 'verified' });
    // The total's control has the same name and a matching digest in its own check.
    await refused(f, /1\/2.*count/i);
    const control = requirement(second).controls[0]!;
    expect(readJson(f.file(control.artifact))).toMatchObject({ expected: 4, actual: 3, rejected: true });
    count.controls = [{ ...control, expected: 'Reject three.', observed: 'Rejected three in place of four.' }];
    writeJson(f.claimFile, { ...f.claim, requirements: [total, count] });
    expect(await pending(f)).toMatchObject({ gate_summary: expect.stringMatching(/2\/2/) });
  });

  it('does not accept the same named reference from a different run even with identical bytes', async () => {
    const f = await prepareClaim({ referenceRun: 'other' });
    const other = path.join(f.projectRoot, 'artifacts/runs/other/verification/definition.json');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.copyFileSync(f.reference, other);
    await refused(f, /reference.*current run/i);
  });

  it('rejects internally inconsistent counts even when all referenced bytes match their digests', async () => {
    const f = await prepareClaim();
    const result = f.result();
    const ref = result.verification_refs!.coverage_refs![0]!;
    const file = resolveVerifiedRunArtifact(f.runDir, f.runId, ref, 'coverage').filePath;
    const coverage = readJson<VerificationCoverageV1>(file);
    // Deliberately commit a defective aggregate in this fixture. A stale hash
    // would stop at byte integrity before testing the count against the verdict.
    coverage.summary.subjects_verified = 0;
    writeJson(file, coverage);
    const raw = fs.readFileSync(file);
    ref.sha256 = sha256(raw);
    ref.size_bytes = raw.length;
    writeJson(f.resultFile, result);
    f.manager.appendLedger('verification_recorded', {
      run_id: f.runId, details: { verification_index_sha256: verificationDigest(result), check_run_uri: f.check.check_run_uri },
    });
    await refused(f, /coverage counts/i);
  });

  it('requires the original reference bytes and a current review before requesting approval', async () => {
    const f = await prepareClaim();
    const source = fs.readFileSync(f.reference);
    fs.unlinkSync(f.reference);
    await refused(f, /reference|missing|no such file/i);
    fs.writeFileSync(f.reference, Buffer.concat([source, Buffer.from(' ')]));
    await refused(f, /reference|hash/i);
    fs.writeFileSync(f.reference, source);
    fs.appendFileSync(f.notebookFile, '\nAdditional context.\n');
    await refused(f, /review|notebook/i);
    f.review('updated');
    await pending(f);
  });
});

function pointers(f: Candidate) {
  const name = f.approvalDir + '/final_conclusions_v1.json';
  return {
    final_conclusions_path: 'artifacts/runs/' + f.runId + '/' + name,
    final_conclusions_uri: 'orch://runs/' + f.runId + '/artifact/' + encodeURIComponent(name),
  };
}

function expectPendingOnly(f: Candidate) {
  const state = f.manager.readState();
  expect(state).toMatchObject({
    run_status: 'awaiting_approval', pending_approval: { approval_id: f.id, category: 'A5' }, approval_history: [],
  });
  expect(state.gate_satisfied.A5).toBeUndefined();
  expect(state.artifacts.final_conclusions_v1).toBeUndefined();
  expect(fs.existsSync(f.artifact)).toBe(false);
}

async function approved() {
  const f = await prepareClaim();
  await pending(f);
  f.record();
  await expect(f.approve()).resolves.toMatchObject({ approved: true, ...pointers(f) });
  return f;
}

describe('approval of one reviewed conclusion', () => {
  it('publishes the exact statement once, retaining the reviewed result and the original verification events', async () => {
    const f = await prepareClaim({ linkResult: true });
    const result = fs.readFileSync(f.resultFile);
    const graph = createMemoryGraph({ dbPath: path.join(f.projectRoot, '.nullius/memory-graph.sqlite') });
    const events = await graph.getRecentEvents(20);
    expect(events.some(event => event.event_type === 'outcome')).toBe(true);

    const request = await pending(f);
    const packet = fs.readFileSync(f.packet);
    expect(JSON.parse(packet.toString())).toMatchObject({
      approval_id: f.id, run_id: f.runId, gate_id: 'A5',
      execution_binding: { content: {
        claim: f.claim, source_sha256: sha256(result),
        selected: [{ check: { uri: f.check.check_run_uri }, row: { result_id: 'inclusive-sum' } }],
        dependency_closure_status: 'incomplete_declared_and_locked_not_syscall_traced',
      } },
    });
    expect(fs.readFileSync(f.file(f.approvalDir + '/packet.md'), 'utf8')).toContain(statement);
    expect(fs.readFileSync(f.resultFile)).toEqual(result);
    const prior = f.manager.readState().pending_approval;
    fs.writeFileSync(f.file('unrelated.log'), 'More diagnostics.\n');
    expect((await pending(f)).approval_packet_sha256).toBe(request.approval_packet_sha256);
    expect(f.manager.readState().pending_approval).toEqual(prior);
    expectPendingOnly(f);
    await expect(f.approve()).rejects.toThrow(/integrity receipt/i);
    expectPendingOnly(f);
    f.record();
    await expect(f.approve()).resolves.toMatchObject({
      approved: true, category: 'A5', approval_id: f.id, run_status: 'completed', ...pointers(f),
    });
    const { final_conclusions_path: target, final_conclusions_uri: uri } = pointers(f);
    expect(f.manager.readState()).toMatchObject({
      run_status: 'completed', pending_approval: null, gate_satisfied: { A5: f.id },
      artifacts: { final_conclusions_v1: target },
      approval_history: [{ approval_id: f.id, category: 'A5', decision: 'approved', packet_sha256: sha256(packet) }],
    });
    expect(fs.readFileSync(f.resultFile)).toEqual(result);
    expect(fs.readFileSync(f.packet)).toEqual(packet);
    expect(notebookCloseoutGate(f.projectRoot).decision).toBe('pass');
    expect(await graph.getRecentEvents(20)).toEqual(events);

    const final = readJson<FinalConclusionsV1>(f.artifact);
    expect(final).toMatchObject({
      schema_version: 1, run_id: f.runId, approval_id: f.id, gate_id: 'A5', summary: statement,
      objective_title: 'Computation for ' + f.runId, source_result_summary: f.result().summary,
      produced_artifact_refs: f.result().produced_artifact_refs,
      verification_check_run_refs: [{ uri: f.check.check_run_uri }], verification_summary: { decision: 'pass' },
      source_result_ref: { sha256: sha256(result) },
      approval_packet_ref: { sha256: sha256(packet), size_bytes: packet.length },
      provenance: { orchestrator_component: '@nullius/orchestrator', approved_via: 'orch_run_approve' },
    });
    const source = resolveVerifiedRunArtifact(f.runDir, f.runId, final.source_result_ref, 'frozen computation');
    expect(source.filePath).toBe(f.file(f.approvalDir + '/computation_result_v1.json'));
    expect(source.bytes).toEqual(result);
    for (const ref of [...final.produced_artifact_refs, ...final.verification_check_run_refs]) {
      resolveVerifiedRunArtifact(f.runDir, f.runId, ref, 'approved evidence');
    }

    const view = { artifact_path: target, artifact_uri: uri, approval_id: f.id, summary: statement, current_acceptance: 'current' };
    const projection = { projection_status: 'partial', source_final_conclusions_path: target, summary: statement };
    expect(await f.status()).toMatchObject({
      run_id: f.runId, run_status: 'completed', pending_approval: null, gate_satisfied: { A5: f.id },
      final_conclusions: view, final_conclusions_error: null,
      research_outcome_projection: projection, research_outcome_projection_error: null,
      project_recent_digest: { latest_final_conclusions: { run_id: f.runId, summary: statement, artifact_uri: uri } },
    });
    expect(await f.exportRun()).toMatchObject({
      current_run_final_conclusions: view, current_run_final_conclusions_error: null,
      current_run_research_outcome_projection: projection, current_run_research_outcome_projection_error: null,
    });
    expect(await handleOrchRunApprovalsList({ ...f.scope, gate_filter: 'all', include_history: true })).toMatchObject({
      approvals: [{ approval_id: f.id, gate_id: 'A5', status: 'approved' }],
    });
    const runs = readRunListView(f.manager, { limit: 10, status_filter: 'all' }).runs;
    expect(runs.find(run => run.run_id === f.runId)).toMatchObject({ last_status: 'completed' });
    expect(await f.submit()).toMatchObject({ status: 'already_approved', ready_for_final_conclusions: true, approval_id: f.id });
    await expect(f.approve()).rejects.toThrow();
    expect(f.manager.readState().approval_history).toHaveLength(1);
  });

  it('prints the approved pointers from the CLI and reuses the same pending request through the handler', async () => {
    const f = await prepareClaim();
    const request = JSON.parse(await f.cli('final-conclusions', '--run-id', f.runId, '--claim', 'claim.json'));
    expect(request).toMatchObject({ status: 'requires_approval', approval_id: f.id });
    expect((await pending(f)).approval_packet_sha256).toBe(request.approval_packet_sha256);
    const receipt = await f.cli('integrity-record', '--approval-id', f.id, '--modes', 'M3', '--notes', 'Checked endpoint control.');
    expect(JSON.parse(receipt)).toMatchObject({ approval_id: f.id, packet_sha256: request.approval_packet_sha256 });
    const text = await f.cli('approve', f.id, '--note', 'Accept only the sum.');
    expect(text).toContain('approved: ' + f.id);
    for (const [key, value] of Object.entries(pointers(f))) expect(text).toContain(key + ': ' + value);
    expect(f.manager.readState().run_status).toBe('completed');
  });
});

describe('approval and immutable evidence', () => {
  it('restores the original state on each request file failure and permits one clean retry', async () => {
    const f = await prepareClaim();
    const originals = [f.manager.statePath, f.manager.ledgerPath, f.resultFile];
    const before = originals.map(file => fs.readFileSync(file));
    const files = ['computation_result_v1.json', 'packet_short.md', 'packet.md', 'approval_packet_v1.json']
      .map(name => f.file(f.approvalDir + '/' + name));
    for (const file of files) {
      const restore = _setAtomicWriteAuditHook(event => {
        if (event.kind === 'rename' && event.to === file) throw new Error('Interrupted request write.');
      });
      try { await expect(f.submit()).rejects.toThrow(/Interrupted request write/); } finally { restore(); }
      expectNoRequest(f.manager);
      expect(originals.map(item => fs.readFileSync(item))).toEqual(before);
      expect(files.filter(item => fs.existsSync(item))).toEqual([]);
    }
    await pending(f);
  });

  it('evaluates verified packet bytes and refuses a replaced packet or a different caller digest', async () => {
    const f = await prepareClaim();
    const request = await pending(f);
    const bytes = fs.readFileSync(f.packet);
    f.record();
    const prepare = (packetBytes: Buffer) => prepareFinalConclusionsApproval({
      approvalId: f.id, packetBytes, projectRoot: f.projectRoot, state: f.manager.readState(),
    });
    expect(() => prepare(undefined as unknown as Buffer)).toThrow(/SHA-verified approval packet bytes/i);
    writeJson(f.packet, { ...JSON.parse(bytes.toString()), gate_id: 'A4', purpose: 'Different packet.' });
    const replaced = fs.readFileSync(f.packet);
    expect(replaced.length).not.toBe(bytes.length);
    expect(() => prepare(replaced)).toThrow(/SHA-verified approval packet bytes/i);
    // Preparation must parse the original buffer. Publication rechecks the live packet.
    const writes = vi.spyOn(packets, 'prepareApprovalFiles');
    expect(prepare(bytes)).toMatchObject(pointers(f));
    const proposed = writes.mock.calls[0]![1].find(change => change.file === f.artifact)!;
    expect(JSON.parse(proposed.after)).toMatchObject({
      approval_packet_ref: { sha256: sha256(bytes), size_bytes: bytes.length },
    });
    writes.mockRestore();
    await expect(f.approve(String(request.approval_packet_sha256))).rejects.toThrow(/packet changed/);
    expectPendingOnly(f);
    expect(fs.readFileSync(f.packet)).toEqual(replaced);
    fs.writeFileSync(f.packet, bytes);
    await expect(f.approve(sha256(replaced))).rejects.toThrow(/approval_packet_sha256 mismatch/);
    expectPendingOnly(f);
    await expect(f.approve()).resolves.toMatchObject({ approved: true, ...pointers(f) });
    expect(readJson(f.artifact)).toMatchObject({
      approval_packet_ref: { sha256: sha256(bytes), size_bytes: bytes.length },
    });
  });

  it('guards the same packet digest through publication even when a replacement has the correct gate and id', async () => {
    const f = await prepareClaim();
    await pending(f);
    f.record();
    const packet = fs.readFileSync(f.packet);
    const changed = Buffer.from(JSON.stringify({ ...JSON.parse(packet.toString()), purpose: 'Other request.' }));
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'rename' && event.to === f.artifact) fs.writeFileSync(f.packet, changed);
    });
    try { await expect(f.approve()).rejects.toThrow(/packet|changed/i); } finally { restore(); }
    expect(fs.readFileSync(f.packet)).toEqual(changed);
    expectPendingOnly(f);
    fs.writeFileSync(f.packet, packet);
    await expect(f.approve()).resolves.toMatchObject({ approved: true });
    expect(readJson(f.artifact)).toMatchObject({ approval_packet_ref: { sha256: sha256(packet), size_bytes: packet.length } });
  });

  it.each(['deleted result', 'changed input', 'changed reference', 'reviewed revision', 'new passing check'])(
    'does not use the old pending approval after a %s', async change => {
      const f = await prepareClaim();
      await pending(f);
      f.record();
      const packet = fs.readFileSync(f.packet);
      if (change === 'deleted result') fs.unlinkSync(f.resultFile);
      if (change === 'changed input') writeJson(f.file('computation/bounds.json'), [2, 5]);
      if (change === 'changed reference') fs.appendFileSync(f.reference, ' ');
      if (change === 'reviewed revision') {
        fs.appendFileSync(f.notebookFile, '\nAdditional context.\n');
        f.review('new-review');
        expect(notebookCloseoutGate(f.projectRoot).decision).toBe('pass');
      }
      if (change === 'new passing check') {
        const next = await f.verify({ quantity_id: 'count' });
        expect(next).toMatchObject({ subject_status: 'verified', status: 'passed' });
        expect(next.check_run_uri).not.toBe(f.check.check_run_uri);
      }
      expect(await f.submit()).toMatchObject({ requires_approval: false, ready_for_final_conclusions: false });
      await expect(f.approve()).rejects.toThrow();
      expectPendingOnly(f);
      expect(fs.readFileSync(f.packet)).toEqual(packet);
    },
  );

  it('does not silently replace a pending statement and gives a fresh request a different approval id', async () => {
    const f = await prepareClaim();
    const request = await pending(f);
    f.record();
    const revised = 'Four consecutive integers from two to five sum to fourteen.';
    fs.writeFileSync(f.notebookFile, f.text.replace(statement, revised));
    f.review('revised');
    writeJson(f.claimFile, { ...f.claim, statement: revised });
    expect(await f.submit()).toMatchObject({ requires_approval: false, ready_for_final_conclusions: false });
    await expect(f.approve()).rejects.toThrow();
    expectPendingOnly(f);
    const result = fs.readFileSync(f.resultFile);
    expect(await f.cli('reject', f.id, '--note', 'Retire the earlier wording.')).toContain('rejected: ' + f.id);
    expect(f.manager.readState()).toMatchObject({
      run_status: 'completed', pending_approval: null,
      approval_history: [{ approval_id: f.id, decision: 'rejected', note: 'Retire the earlier wording.' }],
    });
    const replacement = await f.submit();
    expect(replacement).toMatchObject({ requires_approval: true, approval_id: 'A5-0002' });
    expect(replacement.approval_packet_sha256).not.toEqual(request.approval_packet_sha256);
    expect(sha256(fs.readFileSync(f.packet))).toBe(request.approval_packet_sha256);
    expect(fs.readFileSync(f.resultFile)).toEqual(result);
    await expect(f.manager.approveFinalConclusions(
      f.manager.readState(), 'A5-0002', String(replacement.approval_packet_sha256),
    )).rejects.toThrow(/integrity receipt/i);
  });

  it('rolls back a publication when evidence changes at the final write without undoing the concurrent edit', async () => {
    const f = await prepareClaim();
    await pending(f);
    f.record();
    const before = fs.readFileSync(f.manager.ledgerPath);
    const original = fs.readFileSync(f.reference);
    const changed = Buffer.concat([original, Buffer.from(' ')]);
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'rename' && event.to === f.artifact) fs.writeFileSync(f.reference, changed);
    });
    try { await expect(f.approve()).rejects.toThrow(); } finally { restore(); }
    expect(fs.readFileSync(f.reference)).toEqual(changed);
    expect(fs.readFileSync(f.manager.ledgerPath)).toEqual(before);
    expectPendingOnly(f);
    fs.writeFileSync(f.reference, original);
    await expect(f.approve()).resolves.toMatchObject({ approved: true });
    expect(f.manager.readState().approval_history).toHaveLength(1);
  });
});

describe('current and historical decisions', () => {
  it('retains the recorded statement without authority when local events are lost or contradictory', async () => {
    const f = await approved();
    const list = () => handleOrchRunApprovalsList({ project_root: f.projectRoot, gate_filter: 'A5', include_history: true });
    expect(await list()).toMatchObject({ approvals: [{ status: 'approved' }], errors: [] });
    const file = f.manager.ledgerPath;
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n');
    const approval = rows.find(line => line.includes('approval_approved') && line.includes(f.id))!;
    expect(approval).toBeTruthy();
    for (const damaged of [[], [...rows, '{"partial"'], rows.filter(line => !line.includes('approval_requested')),
      [...rows, approval], [...rows, approval.replace('approval_approved', 'approval_rejected')]]) {
      if (!damaged.length) fs.unlinkSync(file);
      else fs.writeFileSync(file, damaged.join('\n') + '\n');
      expect(await list()).toMatchObject({
        approvals: [{ status: 'unknown' }], errors: [{ code: 'APPROVAL_HISTORY_INVALID' }],
      });
      expect(await f.status()).toMatchObject({
        final_conclusions: { summary: statement, current_acceptance: 'historical' },
        research_outcome_projection: null,
      });
      expect(await f.submit()).toMatchObject({ ready_for_final_conclusions: false });
    }
    const otherRun = JSON.stringify({ ...JSON.parse(approval), run_id: 'unrelated' });
    fs.writeFileSync(file, [...rows, otherRun].join('\n') + '\n');
    expect(await list()).toMatchObject({ approvals: [{ status: 'approved' }], errors: [] });
    fs.appendFileSync(f.packet, ' ');
    expect(await list()).toMatchObject({ approvals: [{ status: 'unknown' }], errors: [{ code: 'APPROVAL_HISTORY_INVALID' }] });
  });

  it('distinguishes an expired open request from an actionable pending request', async () => {
    const f = await prepareClaim();
    await pending(f);
    const list = () => handleOrchRunApprovalsList({ project_root: f.projectRoot, gate_filter: 'A5', include_history: false });
    expect(await list()).toMatchObject({ approvals: [{ status: 'pending' }], errors: [] });
    const state = f.manager.readState();
    state.pending_approval!.timeout_at = '2000-01-01T00:00:00Z';
    writeJson(f.manager.statePath, state);
    expect(await list()).toMatchObject({ approvals: [{ status: 'expired' }], errors: [] });
    expect(await f.submit()).toMatchObject({ ready_for_final_conclusions: false, requires_approval: false });
  });

  it('allows an expired blocked request to be rejected but never approved', () => {
    const details = { category: 'A5', approval_id: 'A5-0001', packet_sha256: 'a'.repeat(64) };
    const event = (event_type: string) => ({ run_id: 'test', event_type, details });
    const history = [event('approval_requested'), { ...event('approval_timeout'), details: { ...details, policy_action: 'block' } }];
    expect(() => packets.conclusionHistory([...history, event('approval_approved')], 'test')).toThrow(/expired/i);
    expect(packets.conclusionHistory([...history, event('approval_rejected')], 'test').pending).toBeUndefined();
  });

  it('exports the recorded approval and receipt and rejects offline edits without a supplied digest', async () => {
    const f = await approved();
    const output = await f.cli('export', '--run-id', f.runId);
    expect(output).toContain('[ok] wrote:');
    const digest = /snapshot_sha256: ([a-f0-9]{64})/.exec(output)![1]!;
    const copy = makeTempProjectRoot();
    execFileSync('unzip', ['-q', path.join(f.projectRoot, 'exports', f.runId + '.zip'), '-d', copy]);
    expect(fs.existsSync(path.join(copy, '.nullius'))).toBe(false);
    const packetSha = sha256(fs.readFileSync(f.packet));
    const checked = checkSnapshot(copy, digest);
    expect(checked).toMatchObject({
      run_id: f.runId, consistency: 'matches_supplied_digest', scope: 'recorded_evidence_only',
      conclusion_events: [
        { event_type: 'approval_requested', details: { approval_id: f.id, packet_sha256: packetSha } },
        {
          event_type: 'approval_approved',
          details: { approval_id: f.id, packet_sha256: packetSha, final_conclusions_sha256: sha256(fs.readFileSync(f.artifact)) },
          integrity_receipt: { approval_id: f.id, run_id: f.runId, packet_sha256: packetSha, modes_checked: ['M3'] },
        },
      ],
    });
    expect(checked).not.toHaveProperty('current_acceptance');
    const snapshot = path.join(copy, SNAPSHOT_NAME);
    const data = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    data.conclusion_events[1].integrity_receipt.modes_checked = ['M4'];
    writeJson(snapshot, data);
    expect(() => checkSnapshot(copy)).toThrow(/integrity receipt mismatch/i);
    data.conclusion_events.pop();
    writeJson(snapshot, data);
    expect(() => checkSnapshot(copy)).toThrow(/missing A5 ledger evidence/i);
  });

  it('keeps the decision historical when only the frozen source has been edited', async () => {
    const f = await approved();
    const snapshot = f.file(f.approvalDir + '/computation_result_v1.json');
    expect(fs.readFileSync(snapshot)).toEqual(fs.readFileSync(f.resultFile));
    fs.appendFileSync(snapshot, ' ');
    const stale = { approval_id: f.id, current_acceptance: 'stale', current_reason: expect.stringMatching(/approved source/i) };
    expect(await f.status()).toMatchObject({ final_conclusions: stale, research_outcome_projection: null });
    expect(await f.exportRun()).toMatchObject({ current_run_final_conclusions: stale, current_run_research_outcome_projection: null });
    expect(await f.submit()).toMatchObject({ status: 'not_ready', ready_for_final_conclusions: false });
  });

  it('invalidates the current view on a subsequent adverse check while keeping the approved bytes', async () => {
    const f = await approved();
    const snapshot = f.file(f.approvalDir + '/computation_result_v1.json');
    const originals = [f.artifact, f.packet, snapshot].map(file => fs.readFileSync(file));
    const next = await f.verify({ disputed_dimensions: ['value', 'endpoints', 'units'], status: 'blocked' });
    expect(next).toMatchObject({ subject_status: 'blocked' });
    expect(fs.readFileSync(f.resultFile)).not.toEqual(originals[2]);
    const ledger = fs.readFileSync(f.manager.ledgerPath);
    const stale = { approval_id: f.id, current_acceptance: 'stale', current_reason: expect.stringMatching(/blocked/i) };
    expect(await f.request()).toMatchObject({
      status: 'not_ready', approval_id: f.id, ready_for_final_conclusions: false, gate_decision: 'block',
    });
    expect(await f.status()).toMatchObject({
      final_conclusions: stale, research_outcome_projection: null,
      project_recent_digest: { latest_final_conclusions: { run_id: f.runId, current_acceptance: 'stale' } },
    });
    expect(await f.exportRun()).toMatchObject({ current_run_final_conclusions: stale, current_run_research_outcome_projection: null });
    expect([f.artifact, f.packet, snapshot].map(file => fs.readFileSync(file))).toEqual(originals);
    expect(fs.readFileSync(f.manager.ledgerPath)).toEqual(ledger);
  });

  it('uses the recorded digest for history when state lost its pointers and refuses a contradictory pointer', async () => {
    const f = await approved();
    const state = f.manager.readState();
    delete state.artifacts.final_conclusions_v1;
    delete state.gate_satisfied.A5;
    writeJson(f.manager.statePath, state);
    const historical = { final_conclusions: { summary: statement, current_acceptance: 'historical' } };
    expect(readFinalConclusionsView(f.projectRoot, state)).toMatchObject(historical);
    expect(await f.status()).toMatchObject({ ...historical, research_outcome_projection: null });
    expect(await f.submit()).toMatchObject({ ready_for_final_conclusions: false, requires_approval: false });
    state.artifacts.final_conclusions_v1 = 'elsewhere';
    expect(readFinalConclusionsView(f.projectRoot, state).final_conclusions).toBeNull();
    delete state.artifacts.final_conclusions_v1;
    fs.appendFileSync(f.artifact, ' ');
    expect(readFinalConclusionsView(f.projectRoot, state).final_conclusions).toBeNull();
  });

  it('exposes a missing, edited, foreign or summary-only decision consistently without repairing the pointer', async () => {
    const f = await approved();
    const original = readJson<FinalConclusionsV1>(f.artifact);
    const invalid = { code: 'FINAL_CONCLUSIONS_INVALID', run_id: f.runId };
    for (const replacement of [
      null, { ...original, summary: 'Other conclusion.' }, { ...original, run_id: 'other' },
      { summary: original.summary, created_at: original.created_at },
    ]) {
      if (replacement === null) fs.unlinkSync(f.artifact);
      else writeJson(f.artifact, replacement);
      const status = await f.status();
      expect(status).toMatchObject({
        final_conclusions: null, final_conclusions_error: invalid, research_outcome_projection: null,
        project_recent_digest: { latest_final_conclusions: null },
      });
      if (!replacement) expect(status.final_conclusions_error).toMatchObject({ message: expect.stringMatching(/missing/i) });
      expect(await f.exportRun()).toMatchObject({
        current_run_final_conclusions: null, current_run_final_conclusions_error: invalid,
        current_run_research_outcome_projection: null, current_run_research_outcome_projection_error: invalid,
      });
      expect(await f.submit()).toMatchObject({ status: 'not_ready', ready_for_final_conclusions: false });
      expect(f.manager.readState().artifacts.final_conclusions_v1).toEqual(pointers(f).final_conclusions_path);
    }
  });

  it('keeps a valid decision visible when a more recent run carries only an unverified summary', async () => {
    const f = await approved();
    const bad = 'M-DIGEST-BAD';
    f.manager.appendLedger('approval_approved', { run_id: bad, details: { category: 'A5' } });
    writeJson(path.join(f.projectRoot, 'artifacts/runs', bad, 'final_conclusions_v1.json'), {
      created_at: '2025-01-01T00:00:00Z', summary: 'No underlying decision.',
    });
    expect(await f.status()).toMatchObject({
      project_recent_digest: { latest_final_conclusions: { run_id: f.runId, summary: statement }, reliable: false },
      project_recent_digest_error: {
        code: 'PROJECT_RECENT_DIGEST_PARTIAL',
        read_errors: expect.arrayContaining([expect.objectContaining({ code: 'FINAL_CONCLUSIONS_INVALID', run_id: bad })]),
      },
    });
  });

  it('reads an old unbound decision and keeps a same-numbered active request out of its history', async () => {
    const f = await prepareClaim();
    const oldId = 'old-run';
    const dir = path.join(f.projectRoot, 'artifacts/runs', oldId);
    const packet = path.join(dir, f.approvalDir, 'approval_packet_v1.json');
    const source = path.join(dir, 'artifacts/computation_result_v1.json');
    const file = path.join(dir, 'final_conclusions_v1.json');
    const time = '2025-01-01T00:00:00Z';
    writeJson(packet, { run_id: oldId, gate_id: 'A5', approval_id: f.id, requested_at: time });
    writeJson(source, { run_id: oldId, summary: 'Older result.' });
    const hash = sha256(fs.readFileSync(packet));
    writeJson(file, {
      schema_version: 1, run_id: oldId, gate_id: 'A5', approval_id: f.id, created_at: time,
      summary: 'Previous decision.', objective_title: 'Historical result', source_result_summary: 'Older result.',
      source_result_ref: {
        uri: 'rep://runs/old-run/artifact/artifacts%2Fcomputation_result_v1.json', sha256: sha256(fs.readFileSync(source)),
        kind: 'computation_result', produced_by: '@nullius/orchestrator',
      },
      approval_packet_ref: {
        uri: 'orch://runs/old-run/artifact/approvals%2FA5-0001%2Fapproval_packet_v1.json', sha256: hash,
        kind: 'approval_packet', produced_by: '@nullius/orchestrator',
      },
      produced_artifact_refs: [], verification_check_run_refs: [],
      verification_summary: { decision: 'pass', summary: 'Previous check.' },
      provenance: { orchestrator_component: '@nullius/orchestrator', trigger_surface: 'post_a5_approval_consumer', approved_via: 'orch_run_approve' },
    });
    // Restore pre-existing history directly. The current writer correctly
    // refuses to create an A5 decision for a different run.
    fs.appendFileSync(f.manager.ledgerPath, JSON.stringify({
      ts: time, event_type: 'approval_approved', run_id: oldId, workflow_id: 'computation', step_id: null,
      details: { category: 'A5', approval_id: f.id, packet_sha256: hash },
    }) + '\n');
    const original = fs.readFileSync(file);
    await pending(f);
    const history = (include_history: boolean) => handleOrchRunApprovalsList({
      project_root: f.projectRoot, run_id: oldId, gate_filter: 'all', include_history,
    });
    expect(await history(true)).toMatchObject({
      run_id: oldId, approvals: [{ approval_id: f.id, approval_packet_sha256: hash, status: 'approved' }],
    });
    expect(await history(false)).toMatchObject({ run_id: oldId, approvals: [] });
    const historical = { run_id: oldId, current_acceptance: 'historical', summary: 'Previous decision.' };
    expect(await f.status()).toMatchObject({
      pending_approval: { approval_id: f.id }, final_conclusions: null, research_outcome_projection: null,
      project_recent_digest: { latest_final_conclusions: historical },
    });
    expect(await f.exportRun()).toMatchObject({ project_recent_digest: { latest_final_conclusions: historical } });
    expect(fs.readFileSync(file)).toEqual(original);
    fs.appendFileSync(packet, ' ');
    expect(await history(true)).toMatchObject({ approvals: [{ approval_id: f.id, status: 'unknown' }] });
    expectPendingOnly(f);
  });
});

describe('project digest reliability', () => {
  it('returns a structured project_recent_digest error when the ledger is missing', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'M-DIGEST-LEDGER';
    state.workflow_id = 'computation';
    manager.saveState(state);
    fs.unlinkSync(manager.ledgerPath);

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.project_recent_digest).toBeNull();
    expect(statusView.project_recent_digest_error).toMatchObject({
      code: 'PROJECT_RECENT_DIGEST_LEDGER_MISSING',
    });
  });


  it.each([0, 1, 3])('reports the exact number of torn ledger lines (%i)', async count => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'digest';
    state.workflow_id = 'computation';
    manager.saveState(state);
    manager.appendLedger('run_init', { run_id: state.run_id });
    for (let i = 0; i < count; ++i) {
      fs.appendFileSync(manager.ledgerPath, '{ "unfinished":\n');
      manager.appendLedger('status_changed', { run_id: state.run_id });
    }
    const status = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    if (count === 0) {
      expect(status.project_recent_digest).toMatchObject({ reliable: true });
      expect(status.project_recent_digest).not.toHaveProperty('invalid_lines');
    } else {
      expect(status.project_recent_digest).toMatchObject({ reliable: false, invalid_lines: count });
      expect(status.project_recent_digest_error).toMatchObject({
        code: 'PROJECT_RECENT_DIGEST_PARTIAL',
        read_errors: expect.arrayContaining([expect.objectContaining({ code: 'LEDGER_PARSE_ERROR' })]),
      });
    }
  });
});

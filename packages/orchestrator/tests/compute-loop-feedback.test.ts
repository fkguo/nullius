import { handleOrchRunExport } from '../src/orch-tools/control.js';
import { handleOrchRunStatus } from '../src/orch-tools/create-status-list.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assumptionClaim, promoteFixture, writeReviewedMethod } from './reviewedMethodFixture.js';
import { explicitArtifactWriterMethod } from './explicitArtifactWriterMethod.js';
import { afterEach, describe, expect, it } from 'vitest';

import { parseProviderBackedMethodBundle, readReviewedMethod } from '../src/computation/reviewed-method.js';
import { maybeQueueIdeaEngineComputationFeedback, readIdeaEngineFeedbackView } from '../src/computation/idea-engine-feedback.js';
import { prepareManifest } from '../src/computation/manifest.js';
import { sha256File } from '../src/computation/io.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { compileExecutionPlan } from '../src/computation/execution-plan.js';
import { executionPlanArtifactPath, materializeExecutionPlan } from '../src/computation/materialize-execution-plan.js';
import { deriveNextIdeaLoopState } from '../src/computation/loop-feedback.js';
import { assertComputationResultValid } from '../src/computation/result-schema.js';
import { stageIdeaArtifactsIntoRunFromPath } from '../src/computation/staged-idea-artifacts.js';
import {
  cleanupRegisteredDirs,
  initRunState,
  makeTmpDir,
  markA3Satisfied,
  registerCleanup,
  writeJson,
} from './executeManifestTestUtils.js';

afterEach(() => {
  cleanupRegisteredDirs();
});

function readVerificationArtifacts(runDir: string) {
  const subjectPath = path.join(runDir, 'artifacts', 'verification_subject_computation_result_v1.json');
  const verdictPath = path.join(runDir, 'artifacts', 'verification_subject_verdict_computation_result_v1.json');
  const coveragePath = path.join(runDir, 'artifacts', 'verification_coverage_v1.json');
  return {
    subjectPath,
    verdictPath,
    coveragePath,
    subject: JSON.parse(fs.readFileSync(subjectPath, 'utf-8')) as {
      linked_identifiers?: Array<{ id_kind: string; id_value: string }>;
    },
    verdict: JSON.parse(fs.readFileSync(verdictPath, 'utf-8')) as {
      status: string;
      check_run_refs: unknown[];
      missing_decisive_checks: Array<{ check_kind: string; reason: string; priority: string }>;
    },
    coverage: JSON.parse(fs.readFileSync(coveragePath, 'utf-8')) as {
      summary: {
        subjects_total: number;
        subjects_verified: number;
        subjects_partial: number;
        subjects_failed: number;
        subjects_blocked: number;
        subjects_not_attempted: number;
      };
      missing_decisive_checks: Array<{ subject_id: string; check_kind: string; reason: string; priority: string }>;
    },
  };
}

function createBridgeRun(runId: string, projectRoot: string) {
  const runDir = path.join(projectRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const executionPlan = compileExecutionPlan(runId, {
    outline_seed_path: 'artifacts/outline_seed_v1.json',
    outline: {
      thesis: 'Execution status and declared research feedback remain separate.',
      claims: [assumptionClaim('Claim A')],
      hypotheses: ['Hypothesis A'],
      source_handoff_uri: '/tmp/idea-handoff.json',
    },
    hints: {
      minimal_compute_plan: [{ step: 'Execute the bridge task', method: 'generic execution', estimated_difficulty: 'straightforward' }],
    },
  });
  writeJson(executionPlanArtifactPath(runDir), executionPlan);
  const { manifestPath } = materializeExecutionPlan(runDir, executionPlan, { methodSpec: explicitArtifactWriterMethod(executionPlan) });
  return { runDir, manifestPath };
}

function createIdeaOriginBridgeRun(
  runId: string, projectRoot: string, mode: 'completed' | 'failed' | 'declared_negative',
) {
  const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
  const { campaignId, nodeId, handoffPath, handoffUri } = promoteFixture(projectRoot);
  fs.mkdirSync(runDir, { recursive: true });
  const staged = stageIdeaArtifactsIntoRunFromPath({ projectRoot, handoffPath, handoffUri, runDir });
  const executionPlan = compileExecutionPlan(runId, {
    outline_seed_path: 'artifacts/outline_seed_v1.json',
    outline: staged.outlineSeed,
    hints: staged.hintsSnapshot.hints,
  });
  const methodSpec = explicitArtifactWriterMethod(executionPlan, mode === 'declared_negative' ? 'failure' : undefined);
  if (mode === 'failed') {
    methodSpec.files = [{ path: 'scripts/execution_plan_runner.py', content: 'raise SystemExit(1)\n' }];
  }
  const actual = compileExecutionPlan(runId, {
    outline_seed_path: 'artifacts/outline_seed_v1.json', outline: staged.outlineSeed, hints: staged.hintsSnapshot.hints,
  }, parseProviderBackedMethodBundle(methodSpec));
  writeJson(executionPlanArtifactPath(runDir), actual);
  const handoff = staged.hintsSnapshot.hints!.handoff_sha256!;
  const review = writeReviewedMethod(projectRoot, handoff, methodSpec);
  const { manifestPath } = materializeExecutionPlan(runDir, actual,
    readReviewedMethod(projectRoot, runDir, review.method_path, review.method_sha256, handoff));
  return { campaignId, nodeId, handoffUri, handoffPath, manifestPath, runDir };
}

function writeFeedbackSignalRunner(runDir: string, feedbackSignal: 'success' | 'weak_signal' | 'failure'): void {
  fs.writeFileSync(
    path.join(runDir, 'computation', 'scripts', 'execution_plan_runner.py'),
    [
      'import argparse',
      'import json',
      'from pathlib import Path',
      '',
      "parser = argparse.ArgumentParser()",
      "parser.add_argument('--task-id', required=True)",
      "parser.add_argument('--execution-plan', required=True)",
      'args = parser.parse_args()',
      '',
      "payload = {'feedback_signal': '" + feedbackSignal + "', 'task_id': args.task_id}",
      "output_path = Path('outputs') / f\"{args.task_id}.json\"",
      'output_path.parent.mkdir(parents=True, exist_ok=True)',
      "output_path.write_text(json.dumps(payload) + '\\n', encoding='utf-8')",
      "Path('outputs/research_feedback.json').write_text(json.dumps(payload) + '\\n', encoding='utf-8')",
    ].join('\n'),
    'utf-8',
  );
  const manifestPath = path.join(runDir, 'computation', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  manifest.steps.at(-1).expected_outputs = [...new Set([...manifest.steps.at(-1).expected_outputs, 'outputs/research_feedback.json'])];
  manifest.outputs = [...new Set([...manifest.outputs, 'outputs/research_feedback.json'])];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

describe('compute-loop declared feedback boundary', () => {
  it('records execution failure without inventing a negative scientific result or handoff', async () => {
    const projectRoot = makeTmpDir();
    const runId = 'run-loop-failure';
    registerCleanup(projectRoot);

    const { runDir, manifestPath } = createBridgeRun(runId, projectRoot);
    fs.writeFileSync(
      path.join(runDir, 'computation', 'scripts', 'execution_plan_runner.py'),
      "raise SystemExit(1)\n",
      'utf-8',
    );
    const manager = initRunState(projectRoot, runId);
    markA3Satisfied(manager, 'A3-0001');

    const result = await executeComputationManifest({
      manifestPath,
      projectRoot,
      runDir,
      runId,
    });

    expect(result.status).toBe('failed');
    expect(fs.existsSync(result.artifact_paths.computation_result)).toBe(true);
    expect(result.next_actions).toEqual([]);

    const outcome = assertComputationResultValid(
      JSON.parse(fs.readFileSync(result.artifact_paths.computation_result, 'utf-8')) as unknown,
    );

    expect(outcome.execution_status).toBe('failed');
    expect(outcome.failure_reason).toContain("step 'task_001' exited with code 1");
    expect(outcome.feedback_lowering).toBeNull();
    expect(outcome.workspace_feedback.workspace.nodes.map(node => node.kind).sort()).toEqual(['compute_attempt', 'question']);
    expect(outcome.workspace_feedback.workspace.edges.map(edge => edge.kind)).toEqual(['depends_on']);
    expect(outcome.workspace_feedback.tasks).toHaveLength(1);
    expect(outcome.workspace_feedback.tasks[0]).toMatchObject({ kind: 'compute', status: 'blocked' });
    expect(outcome.workspace_feedback.tasks[0]?.metadata).not.toHaveProperty('priority_change');
    expect(outcome.workspace_feedback.handoffs).toEqual([]);
    expect(outcome.verification_refs?.subject_refs).toHaveLength(1);
    expect(outcome.verification_refs?.subject_verdict_refs).toHaveLength(1);
    expect(outcome.verification_refs?.coverage_refs).toHaveLength(1);
    expect(outcome.verification_refs).not.toHaveProperty('check_run_refs');

    const verification = readVerificationArtifacts(runDir);
    expect(fs.existsSync(verification.subjectPath)).toBe(true);
    expect(fs.existsSync(verification.verdictPath)).toBe(true);
    expect(fs.existsSync(verification.coveragePath)).toBe(true);
    expect(verification.subject.linked_identifiers).toEqual([{
      id_kind: 'computation_result_uri',
      id_value: `rep://runs/${encodeURIComponent(runId)}/artifact/${encodeURIComponent('artifacts/computation_result_v1.json')}`,
    }]);
    expect(verification.verdict.status).toBe('blocked');
    expect(verification.verdict.check_run_refs).toEqual([]);
    expect(verification.verdict.missing_decisive_checks).toEqual([{
      check_kind: 'decisive_verification_pending',
      reason: 'Decisive verification is blocked by execution failure.',
      priority: 'high',
    }]);
    expect(verification.coverage.summary).toEqual({
      subjects_total: 1,
      subjects_verified: 0,
      subjects_partial: 0,
      subjects_failed: 0,
      subjects_blocked: 1,
      subjects_not_attempted: 0,
    });
    expect(verification.coverage.missing_decisive_checks).toHaveLength(1);
    expect(verification.coverage.missing_decisive_checks[0]).toMatchObject({
      subject_id: `result:${runId}:computation_result`,
      check_kind: 'decisive_verification_pending',
      reason: 'Decisive verification is blocked by execution failure.',
      priority: 'high',
    });
  });

  it.each(['completed', 'failed', 'declared_negative'] as const)('queues idea-engine feedback only for an explicit completed declaration: %s', async (mode) => {
    const projectRoot = makeTmpDir();
    const runId = `run-loop-idea-origin-${mode}`;
    registerCleanup(projectRoot);

    const { campaignId, nodeId, handoffUri, manifestPath, runDir } = createIdeaOriginBridgeRun(runId, projectRoot, mode);
    const manager = initRunState(projectRoot, runId);
    markA3Satisfied(manager, 'A3-0001');

    const result = await executeComputationManifest({
      manifestPath,
      projectRoot,
      runDir,
      runId,
    });

    expect(result.status).toBe(mode === 'failed' ? 'failed' : 'completed');
    expect(fs.existsSync(result.artifact_paths.computation_result)).toBe(true);
    const outcome = assertComputationResultValid(JSON.parse(fs.readFileSync(result.artifact_paths.computation_result, 'utf-8')));

    const pendingPath = path.join(
      projectRoot,
      'idea-store',
      'campaigns',
      campaignId,
      'artifacts',
      'computation_feedback_pending',
      `${runId}.json`,
    );
    expect(fs.existsSync(pendingPath)).toBe(mode === 'declared_negative');
    const view = readIdeaEngineFeedbackView(projectRoot, runId, manager.readState().artifacts.native_execution_status);
    const status = await handleOrchRunStatus({ project_root: projectRoot });
    const exported = await handleOrchRunExport({ project_root: projectRoot, _confirm: true, include_state: false, include_artifacts: true });
    expect(status).toMatchObject({ learning_summary: { idea_engine_feedback: view } });
    expect(exported).toMatchObject({ current_run_learning_summary: { idea_engine_feedback: view } });
    if (mode !== 'declared_negative') {
      expect(view).toMatchObject({ status: 'undeliverable', consumer: 'none', reason: expect.stringContaining('feedback signal') });
      expect(outcome.feedback_lowering).toBeNull();
      expect(result.next_actions).toEqual([]);
      expect(outcome.workspace_feedback.handoffs).toEqual([]);
      return;
    }

    expect(outcome.feedback_lowering).toMatchObject({ signal: 'failure', decision_kind: 'downgrade_idea', priority_change: 'lower', prune_candidate: true });
    expect(outcome.workspace_feedback.tasks.find(task => task.kind === 'compute')?.status).toBe('completed');
    expect(outcome.workspace_feedback.workspace.nodes.some(node => node.kind === 'finding')).toBe(false);
    expect(outcome.workspace_feedback.workspace.edges.some(edge => edge.kind === 'supports')).toBe(false);
    const ideaTask = outcome.workspace_feedback.tasks.find(task => task.kind === 'idea')!;
    expect(ideaTask.metadata).toMatchObject({ feedback_basis: 'producer_declaration' });
    expect(ideaTask.metadata?.team_execution).toMatchObject({
      owner_role: 'lead',
      delegate_role: 'delegate',
      delegate_id: 'delegate-1',
      coordination_policy: 'supervised_delegate',
      handoff_kind: 'feedback',
      workspace_id: outcome.workspace_feedback.workspace.workspace_id,
      research_task_ref: {
        task_id: ideaTask.task_id,
        task_kind: 'idea',
        source_task_id: outcome.workspace_feedback.tasks.find(task => task.kind === 'compute')?.task_id,
      },
    });
    expect(outcome.workspace_feedback.handoffs[0]?.payload).toMatchObject({ disposition: 'downgrade_idea', feedback_signal: 'failure', priority_change: 'lower', prune_candidate: true });

    const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf-8')) as Record<string, unknown>;
    expect(view).toMatchObject({
      status: 'queued_local', consumer: 'none', event_id: pending.event_id, feedback_signal: 'failure',
      source_handoff_uri: handoffUri, pending_path: path.relative(projectRoot, pendingPath),
    });
    expect(pending.schema_version).toBe(1);
    expect(pending.campaign_id).toBe(campaignId);
    expect(pending.node_id).toBe(nodeId);
    expect(pending.source_handoff_uri).toBe(handoffUri);
    expect(handoffUri).toMatch(/^project:\/\/.+#sha256:[0-9a-f]{64}$/);
    expect(pending.feedback_signal).toBe('failure');
    expect(pending.decision_kind).toBe('downgrade_idea');
    expect(pending.computation_result_uri).toBe(`rep://runs/${encodeURIComponent(runId)}/artifact/${encodeURIComponent('artifacts/computation_result_v1.json')}`);
  });

  it('keeps one event for equivalent native and local handoffs and binds only its manual disposition', async () => {
    const projectRoot = makeTmpDir();
    registerCleanup(projectRoot);
    const runId = 'feedback-delivery';
    const { handoffUri, handoffPath, runDir, manifestPath } = createIdeaOriginBridgeRun(runId, projectRoot, 'declared_negative');
    const campaign = path.resolve(handoffPath, '../../..');
    const originals = fs.readdirSync(campaign, { recursive: true, encoding: 'utf8' })
      .map(file => path.join(campaign, file)).filter(file => fs.statSync(file).isFile());
    const before = originals.map(sha256File);
    // The same approved promotion, staged by its local file name.
    const local = stageIdeaArtifactsIntoRunFromPath({ projectRoot, runDir, handoffPath });
    expect(local.outlineSeed.source_handoff_uri).toBe(handoffUri);
    const input = { projectRoot, runId, runDir, manifestPath };
    const prepared = prepareManifest(input);
    const manager = initRunState(projectRoot, runId);
    markA3Satisfied(manager, 'A3-0001');
    const result = await executeComputationManifest(input);
    expect(result.status).toBe('completed');
    const computationResult = assertComputationResultValid(JSON.parse(fs.readFileSync(result.artifact_paths.computation_result, 'utf8')));
    const retry = () => maybeQueueIdeaEngineComputationFeedback({ projectRoot, prepared, computationResult });
    const read = () => readIdeaEngineFeedbackView(projectRoot, runId)!;
    const first = read();
    expect(first).toMatchObject({ status: 'queued_local', consumer: 'none', source_handoff_uri: handoffUri });
    const file = path.join(projectRoot, first.pending_path!);
    const disposition = path.join(projectRoot, first.disposition_path!);
    const original = fs.readFileSync(file);
    const inode = fs.statSync(file).ino;
    expect(retry()?.pendingPath).toBe(file);
    expect(fs.readdirSync(path.dirname(file))).toEqual([`${runId}.json`]);
    expect(fs.statSync(file).ino).toBe(inode);
    expect(fs.existsSync(disposition)).toBe(false);
    const receipt = {
      event_id: first.event_id, disposition: 'dismissed', reviewer: 'maintainer',
      note: 'Retain the negative result.', decided_at: new Date().toISOString(),
    };
    writeJson(disposition, { ...receipt, event_id: 'another-event' });
    expect(read()).toMatchObject({ status: 'queued_local', reason: expect.stringContaining('mismatched') });
    for (const decided_at of ['2020-01-01T00:00:00Z', '2099']) {
      writeJson(disposition, { ...receipt, decided_at });
      expect(read().status).toBe('queued_local');
    }
    writeJson(disposition, receipt);
    retry();
    expect(read()).toMatchObject({ status: 'manually_disposed', consumer: 'none', disposition: { disposition: 'dismissed' } });
    expect(fs.readFileSync(file)).toEqual(original);
    expect(fs.statSync(file).ino).toBe(inode);
    expect(originals.map(sha256File)).toEqual(before);
    expect(sha256File(manifestPath)).toBe(prepared.manifestSha256);

    const previous = JSON.parse(original.toString('utf8'));
    delete previous.event_id;
    writeJson(file, previous);
    const historical = sha256File(file);
    expect(read()).toMatchObject({ status: 'historical_read_only', consumer: 'none', pending_path: first.pending_path });
    expect(retry).toThrow(/Conflicting feedback/);
    expect(sha256File(file)).toBe(historical);
  });

  it('locates original local pending feedback in historical runs without materializing new records', () => {
    const projectRoot = makeTmpDir();
    registerCleanup(projectRoot);
    const runId = 'historical-feedback';
    const artifacts = path.join(projectRoot, 'team/runs', runId, 'artifacts');
    const campaign = path.join(projectRoot, 'store/campaigns/example/artifacts');
    const source = path.join(campaign, 'handoff/original.json');
    const pending = path.join(campaign, 'computation_feedback_pending', `${runId}.json`);
    writeJson(path.join(artifacts, 'outline_seed_v1.json'), { source_handoff_uri: source });
    writeJson(path.join(artifacts, 'idea_handoff_hints_v1.json'), { source_handoff_uri: source, hints: { campaign_id: 'example' } });
    writeJson(pending, { schema_version: 1, source_handoff_uri: source, run_id: runId, campaign_id: 'example' });
    const before = sha256File(pending);
    expect(readIdeaEngineFeedbackView(projectRoot, runId)).toMatchObject({
      status: 'historical_read_only', consumer: 'none', pending_path: path.relative(projectRoot, pending),
    });
    expect(sha256File(pending)).toBe(before);
    expect(fs.readdirSync(campaign)).toEqual(['computation_feedback_pending']);
    expect(fs.existsSync(path.join(projectRoot, 'artifacts'))).toBe(false);
  });

  it('refuses feedback with a missing or altered source and keeps the original pending evidence', async () => {
    const projectRoot = makeTmpDir();
    const otherProject = makeTmpDir();
    registerCleanup(projectRoot);
    registerCleanup(otherProject);
    const runId = 'feedback-sources';
    const { runDir, manifestPath, handoffPath } = createIdeaOriginBridgeRun(runId, projectRoot, 'declared_negative');
    const input = { projectRoot, runId, runDir, manifestPath };
    const prepared = prepareManifest(input);
    markA3Satisfied(initRunState(projectRoot, runId), 'A3-0001');
    const result = await executeComputationManifest(input);
    expect(result.status).toBe('completed');
    const computationResult = assertComputationResultValid(JSON.parse(fs.readFileSync(result.artifact_paths.computation_result, 'utf8')));
    const retry = (root = projectRoot) => maybeQueueIdeaEngineComputationFeedback({ projectRoot: root, prepared, computationResult });
    const read = () => readIdeaEngineFeedbackView(projectRoot, runId)!;
    const first = read();
    expect(first.status).toBe('queued_local');
    const pending = path.join(projectRoot, first.pending_path!);
    const original = sha256File(pending);
    expect(() => retry(otherProject)).toThrow(/within/);
    expect(fs.readdirSync(otherProject)).toEqual([]);
    const hints = path.join(runDir, 'artifacts/idea_handoff_hints_v1.json');
    const outline = path.join(runDir, 'artifacts/outline_seed_v1.json');
    const declaration = path.join(runDir, 'computation/outputs/research_feedback.json');
    function check(file: string, replacement: unknown, reason: RegExp) {
      const bytes = fs.readFileSync(file);
      if (replacement === null) fs.unlinkSync(file);
      else writeJson(file, replacement);
      expect(read()).toMatchObject({ status: 'undeliverable', consumer: 'none', reason: expect.stringMatching(reason) });
      expect(() => retry()).toThrow();
      expect(sha256File(pending)).toBe(original);
      fs.writeFileSync(file, bytes);
      expect(read()).toEqual(first);
    }
    check(hints, null, /idea_handoff_hints/);
    check(outline, null, /outline_seed/);
    const hintData = JSON.parse(fs.readFileSync(hints, 'utf8'));
    delete hintData.hints.node_id;
    check(hints, hintData, /node_id/);
    check(handoffPath, {}, /handoff|promotion/);
    check(manifestPath, {}, /digest mismatch/);
    check(declaration, { feedback_signal: 'success' }, /bytes changed/);
    const pendingBytes = fs.readFileSync(pending);
    fs.unlinkSync(pending);
    expect(read()).toMatchObject({ status: 'undeliverable', reason: expect.stringContaining('No pending') });
    expect(fs.existsSync(pending)).toBe(false);
    fs.symlinkSync(path.join(otherProject, 'pending.json'), pending);
    expect(() => retry()).toThrow(/symbolic link/);
    expect(read()).toMatchObject({ status: 'undeliverable', reason: expect.stringContaining('symbolic link') });
    expect(fs.readdirSync(otherProject)).toEqual([]);
    fs.unlinkSync(pending);
    fs.writeFileSync(pending, pendingBytes);
    expect(read()).toEqual(first);
  });

  it('re-ingests a completed weak-signal computation_result_v1 into the same provider-neutral idea-branch lowering', async () => {
    const projectRoot = makeTmpDir();
    const runId = 'run-loop-weak-signal';
    registerCleanup(projectRoot);

    const { runDir, manifestPath } = createBridgeRun(runId, projectRoot);
    writeFeedbackSignalRunner(runDir, 'weak_signal');
    const manager = initRunState(projectRoot, runId);
    markA3Satisfied(manager, 'A3-0001');

    const result = await executeComputationManifest({
      manifestPath,
      projectRoot,
      runDir,
      runId,
    });

    expect(result.status).toBe('completed');
    expect(result.next_actions[0]?.action_kind).toBe('branch_idea');
    expect(result.next_actions[0]?.task_kind).toBe('idea');
    expect(result.next_actions[0]?.handoff_kind).toBe('feedback');

    const stored = assertComputationResultValid(
      JSON.parse(fs.readFileSync(result.artifact_paths.computation_result, 'utf-8')) as unknown,
    );
    expect(stored.feedback_lowering).toMatchObject({ signal: 'weak_signal', decision_kind: 'branch_idea', priority_change: 'keep', prune_candidate: false });
    expect(stored.workspace_feedback.tasks.some(task => task.kind === 'compute' && task.status === 'completed')).toBe(true);
    expect(stored.workspace_feedback.tasks.some(task => task.kind === 'idea' && task.status === 'pending')).toBe(true);
    expect(stored.workspace_feedback.tasks.some(task => task.kind === 'finding')).toBe(false);
    expect(stored.workspace_feedback.workspace.nodes.some(node => node.node_id === `idea-branch:${runId}`)).toBe(true);
    expect(stored.workspace_feedback.workspace.edges.some(edge => edge.kind === 'branches_to' && edge.to_node_id === `idea-branch:${runId}`)).toBe(true);
    expect(stored.workspace_feedback.handoffs[0]?.payload.disposition).toBe('branch_idea');
    const branchedIdeaTask = stored.workspace_feedback.tasks.find(task => task.kind === 'idea')!;
    expect(branchedIdeaTask.metadata?.team_execution).toMatchObject({
      handoff_kind: 'feedback',
      workspace_id: stored.workspace_feedback.workspace.workspace_id,
      research_task_ref: {
        task_id: branchedIdeaTask.task_id,
        task_kind: 'idea',
      },
    });
    expect(stored.verification_refs?.subject_refs).toHaveLength(1);
    expect(stored.verification_refs?.subject_verdict_refs).toHaveLength(1);
    expect(stored.verification_refs?.coverage_refs).toHaveLength(1);
    expect(stored.verification_refs).not.toHaveProperty('check_run_refs');

    const verification = readVerificationArtifacts(runDir);
    expect(fs.existsSync(verification.subjectPath)).toBe(true);
    expect(fs.existsSync(verification.verdictPath)).toBe(true);
    expect(fs.existsSync(verification.coveragePath)).toBe(true);
    expect(verification.verdict.status).toBe('not_attempted');
    expect(verification.verdict.check_run_refs).toEqual([]);
    expect(verification.verdict.missing_decisive_checks).toEqual([{
      check_kind: 'decisive_verification_pending',
      reason: 'Decisive verification has not been attempted yet.',
      priority: 'high',
    }]);
    expect(verification.coverage.summary).toEqual({
      subjects_total: 1,
      subjects_verified: 0,
      subjects_partial: 0,
      subjects_failed: 0,
      subjects_blocked: 0,
      subjects_not_attempted: 1,
    });
    expect(verification.coverage.missing_decisive_checks).toHaveLength(1);
    expect(verification.coverage.missing_decisive_checks[0]).toMatchObject({
      subject_id: `result:${runId}:computation_result`,
      check_kind: 'decisive_verification_pending',
      reason: 'Decisive verification has not been attempted yet.',
      priority: 'high',
    });

    const replayed = deriveNextIdeaLoopState(stored);
    expect(replayed.nextActions).toEqual(stored.next_actions);
    expect(replayed.workspaceFeedback.tasks.map(task => ({ kind: task.kind, status: task.status, target: task.target_node_id }))).toEqual(
      stored.workspace_feedback.tasks.map(task => ({ kind: task.kind, status: task.status, target: task.target_node_id })),
    );
    expect(replayed.workspaceFeedback.handoffs.map(handoff => ({ kind: handoff.handoff_kind, target: handoff.target_node_id, payload: handoff.payload }))).toEqual(
      stored.workspace_feedback.handoffs.map(handoff => ({ kind: handoff.handoff_kind, target: handoff.target_node_id, payload: handoff.payload })),
    );
  });

  it('derives delegated literature follow-up authority when feedback lowering explicitly backtracks to literature', () => {
    const runId = 'run-loop-literature-followup';
    const literatureNodeId = `evidence:${runId}`;
    const base = assertComputationResultValid({
      schema_version: 1,
      run_id: runId,
      objective_title: 'Declared negative result',
      manifest_ref: {
        uri: `rep://runs/${encodeURIComponent(runId)}/artifact/${encodeURIComponent('computation/manifest.json')}`,
        sha256: 'a'.repeat(64),
        size_bytes: 1,
      },
      execution_status: 'completed',
      produced_artifact_refs: [],
      started_at: '2026-04-14T00:00:00.000Z',
      finished_at: '2026-04-14T00:01:00.000Z',
      summary: 'The producer explicitly requested a literature backtrack after a completed operation.',
      feedback_lowering: {
        signal: 'failure',
        decision_kind: 'literature_followup',
        priority_change: 'lower',
        prune_candidate: true,
        target_task_kind: 'literature',
        target_node_id: literatureNodeId,
        backtrack_to_task_kind: 'literature',
        backtrack_to_node_id: literatureNodeId,
      },
      next_actions: [{
        action_kind: 'literature_followup',
        task_kind: 'literature',
        title: 'Backtrack literature after Declared negative result',
        target_node_id: literatureNodeId,
        reason: 'The producer explicitly requested a literature backtrack after a completed operation.',
        handoff_kind: 'feedback',
      }],
      followup_bridge_refs: [],
      executor_provenance: {
        orchestrator_component: '@nullius/orchestrator',
        execution_surface: 'orch_run_execute_manifest',
        approval_gate: 'A3',
        step_tools: ['python'],
        step_ids: ['task_001'],
      },
      workspace_feedback: {
        policy_mode: 'interactive',
        workspace: {
          schema_version: 1,
          workspace_id: `workspace:${runId}`,
          primary_question_id: `question:${runId}`,
          nodes: [
            { node_id: `question:${runId}`, kind: 'question', title: 'Declared negative result' },
            { node_id: `compute:${runId}`, kind: 'compute_attempt', title: 'Completed operation' },
          ],
          edges: [],
          created_at: '2026-04-14T00:00:00.000Z',
          updated_at: '2026-04-14T00:00:00.000Z',
        },
        tasks: [],
        events: [],
        handoffs: [],
        active_task_ids: [],
      },
    });

    const derived = deriveNextIdeaLoopState(base);
    expect(derived.nextActions).toEqual([{
      action_kind: 'literature_followup',
      task_kind: 'literature',
      title: 'Backtrack literature after Declared negative result',
      target_node_id: literatureNodeId,
      reason: base.summary,
      handoff_kind: 'feedback',
    }]);
    const literatureTask = derived.workspaceFeedback.tasks.find(task => task.kind === 'literature')!;
    expect(derived.workspaceFeedback.workspace.nodes.find(node => node.node_id === literatureNodeId)).toMatchObject({ kind: 'evidence_set', metadata: { role: 'requested_work', accepted_evidence: false } });
    expect(derived.workspaceFeedback.workspace.nodes.some(node => node.kind === 'finding')).toBe(false);
    expect(derived.workspaceFeedback.workspace.edges.some(edge => edge.kind === 'supports')).toBe(false);
    expect(literatureTask.status).toBe('pending');
    expect(literatureTask.metadata?.team_execution).toMatchObject({
      handoff_kind: 'feedback',
      workspace_id: derived.workspaceFeedback.workspace.workspace_id,
      research_task_ref: {
        task_id: literatureTask.task_id,
        task_kind: 'literature',
      },
    });
    expect(derived.workspaceFeedback.handoffs).toHaveLength(1);
    expect(derived.workspaceFeedback.handoffs[0]?.handoff_kind).toBe('feedback');
    expect(derived.workspaceFeedback.handoffs[0]?.target_node_id).toBe(literatureNodeId);
    expect(derived.workspaceFeedback.handoffs[0]?.payload.disposition).toBe('literature_followup');
  });
});

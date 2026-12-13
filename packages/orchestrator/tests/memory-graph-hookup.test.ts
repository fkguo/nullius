import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { _setAtomicWriteAuditHook, createMemoryGraph, type ArtifactRefV1 } from '@nullius/shared';
import { maybeGenerateSkillProposal } from '../src/computation/skill-proposal-genesis.js';
import { executionHistoryView } from '../src/computation/execution-history.js';
import { appendValidityEvent, buildValidityEvent } from '../src/validity-ledger.js';
import { shouldSuppressProposal } from '../src/proposal-decisions.js';
import { runCli } from '../src/cli.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { handleOrchRunExport } from '../src/orch-tools/control.js';
import { handleOrchRunRequestFinalConclusions } from '../src/orch-tools/final-conclusions.js';
import { handleOrchRunRecordProposalDecision } from '../src/orch-tools/proposal-decision.js';
import { handleOrchRunStatus } from '../src/orch-tools/create-status-list.js';
import { readRunListView } from '../src/orch-tools/run-read-model.js';
import { handleOrchRunRecordVerification } from '../src/orch-tools/verification.js';
import { StateManager } from '../src/state-manager.js';
import { createTeamExecutionState } from '../src/team-execution-state.js';
import { TeamExecutionStateManager } from '../src/team-execution-storage.js';
import type { TeamPermissionMatrix } from '../src/team-execution-types.js';

function makeTempProjectRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nullius-memory-graph-'));
}

function memoryGraphDbPath(projectRoot: string): string {
  return path.join(projectRoot, '.nullius', 'memory-graph.sqlite');
}

function makeIo(cwd: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      cwd,
      stderr: (text: string) => stderr.push(text),
      stdout: (text: string) => stdout.push(text),
    },
    stdout,
    stderr,
  };
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
}

function writeJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
}

function fixtureArtifactRef(runId: string, runDir: string, filePath: string, kind: string): ArtifactRefV1 {
  const relativePath = path.relative(runDir, filePath).split(path.sep).join('/');
  return {
    uri: `rep://runs/${encodeURIComponent(runId)}/artifact/${encodeURIComponent(relativePath)}`,
    sha256: createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'),
    kind,
    size_bytes: fs.statSync(filePath).size,
    produced_by: 'test-fixture',
  };
}

async function recordValidationPass(projectRoot: string, runId: string): Promise<Record<string, unknown>> {
  const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
  const checkerPath = path.join(runDir, 'verification', 'decisive_checker.py');
  fs.mkdirSync(path.dirname(checkerPath), { recursive: true });
  fs.writeFileSync(checkerPath, [
    'import argparse, hashlib, json',
    'from pathlib import Path',
    'p = argparse.ArgumentParser()',
    "p.add_argument('--nullius-request', required=True)",
    "p.add_argument('--nullius-verdict', required=True)",
    'a = p.parse_args()',
    'request_bytes = Path(a.nullius_request).read_bytes()',
    'request = json.loads(request_bytes)',
    "observations = [{'uri': target['uri'], 'path': target['path'], 'sha256': hashlib.sha256(Path(target['path']).read_bytes()).hexdigest()} for target in request['output_targets']]",
    "verdict = {'schema_version': 1, 'request_sha256': hashlib.sha256(request_bytes).hexdigest(), 'check_kind': request['check_kind'], 'status': 'pass', 'summary': 'Decisive verification completed successfully.', 'quantity_id': request['quantity_id'], 'layer_id': request['layer_id'], 'disputed_dimensions': request['disputed_dimensions'], 'consumed_output_observations': observations, 'negative_control_results': [{'control_id': control_id, 'status': 'pass'} for control_id in request['required_negative_control_ids']]}",
    "Path(a.nullius_verdict).write_text(json.dumps(verdict, indent=2) + '\\n', encoding='utf-8')",
    'raise SystemExit(0)',
    '',
  ].join('\n'), 'utf-8');
  const manifestRef = fixtureArtifactRef(
    runId,
    runDir,
    path.join(runDir, 'computation', 'manifest.json'),
    'reference',
  );
  return handleOrchRunRecordVerification({
    project_root: projectRoot,
    run_id: runId,
    status: 'passed',
    summary: 'Decisive verification completed successfully.',
    evidence_paths: ['computation/outputs/ok.txt'],
    checker_path: checkerPath,
    checker_runtime: 'python3',
    checker_helper_paths: [],
    quantity_id: 'quantity:fixture-output',
    layer_id: 'layer:production-output',
    reference_provenance: [{ reference_id: 'reference:fixture-manifest', uri: manifestRef.uri, sha256: manifestRef.sha256 }],
    disputed_dimensions: ['normalization', 'component-composition'],
    required_negative_control_ids: ['negative-control:zero-input'],
    confidence_level: 'high',
  }) as Promise<Record<string, unknown>>;
}

function createCompletedFixture(projectRoot: string, runId: string): { runDir: string; manifestPath: string } {
  const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
  const scriptPath = path.join(runDir, 'computation', 'scripts', 'write_ok.py');
  const manifestPath = path.join(runDir, 'computation', 'manifest.json');
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(
    scriptPath,
    "from pathlib import Path\nPath('outputs').mkdir(parents=True, exist_ok=True)\nPath('outputs/ok.txt').write_text('ok\\n', encoding='utf-8')\n",
    'utf-8',
  );
  fs.writeFileSync(path.join(runDir, 'computation', 'requirements.lock'), 'sympy\nLoopTools\n', 'utf-8');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema_version: 1,
        entry_point: { script: 'scripts/write_ok.py', tool: 'python' },
        steps: [
          {
            id: 'write_ok',
            tool: 'python',
            script: 'scripts/write_ok.py',
            expected_outputs: ['outputs/ok.txt'],
          },
        ],
        environment: { python_version: '3.11', platform: 'any' },
        dependencies: {
          python_packages: ['sympy'],
          julia_packages: ['LoopTools'],
          lock_files: ['requirements.lock'],
        },
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );
  return { runDir, manifestPath };
}

function createFailedFixture(projectRoot: string, runId: string): { runDir: string; manifestPath: string } {
  const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
  const scriptPath = path.join(runDir, 'computation', 'scripts', 'fail.py');
  const manifestPath = path.join(runDir, 'computation', 'manifest.json');
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, "raise SystemExit(1)\n", 'utf-8');
  fs.writeFileSync(path.join(runDir, 'computation', 'requirements.lock'), 'sympy\n', 'utf-8');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema_version: 1,
        entry_point: { script: 'scripts/fail.py', tool: 'python' },
        steps: [
          {
            id: 'fail_step',
            tool: 'python',
            script: 'scripts/fail.py',
            expected_outputs: [],
          },
        ],
        environment: { python_version: '3.11', platform: 'any' },
        dependencies: {
          python_packages: ['sympy'],
          lock_files: ['requirements.lock'],
        },
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );
  return { runDir, manifestPath };
}

async function prepareCompletedRun(projectRoot: string, runId: string, scriptSuffix = '') {
  const manager = new StateManager(projectRoot);
  manager.ensureDirs();
  const state = manager.readState();
  state.run_id = runId;
  state.workflow_id = 'computation';
  state.run_status = 'running';
  state.gate_satisfied.A3 = 'A3-0001';
  manager.saveState(state);
  const { runDir, manifestPath } = createCompletedFixture(projectRoot, runId);
  if (scriptSuffix) fs.appendFileSync(path.join(runDir, 'computation/scripts/write_ok.py'), scriptSuffix);
  const { io, stdout } = makeIo(projectRoot);
  const code = await runCli([
    'run',
    '--workflow-id', 'computation',
    '--run-id', runId,
    '--run-dir', runDir,
    '--manifest', manifestPath,
  ], io);
  expect(code).toBe(0);
  expect(JSON.parse(stdout.join(''))).toMatchObject({ status: 'completed', run_id: runId });
  return { manager, runDir, runId, receipt: JSON.parse(stdout.join('')) };
}

const TEAM_PERMISSIONS: TeamPermissionMatrix = {
  delegation: [
    {
      from_role: 'lead',
      to_role: 'delegate',
      allowed_task_kinds: ['compute', 'review'],
      allowed_handoff_kinds: ['compute', 'review'],
    },
  ],
  interventions: [
    {
      actor_role: 'lead',
      allowed_scopes: ['task', 'team'],
      allowed_kinds: ['pause', 'resume', 'cancel', 'cascade_stop'],
    },
  ],
};

describe('memory-graph hookup', () => {
  it('records compute failure and dependency/package signals into the control-plane memory graph', async () => {
    const projectRoot = makeTempProjectRoot();
    const runId = 'run-memory-fail';
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = runId;
    state.workflow_id = 'computation';
    state.run_status = 'running';
    state.gate_satisfied.A3 = 'A3-0001';
    manager.saveState(state);

    const { runDir, manifestPath } = createFailedFixture(projectRoot, runId);
    const result = await executeComputationManifest({
      projectRoot,
      runId,
      runDir,
      manifestPath,
    });

    expect(result.status).toBe('failed');

    const graph = createMemoryGraph({ dbPath: memoryGraphDbPath(projectRoot) });
    const recent = await graph.getRecentEvents(4);
    expect(recent.some((event) => event.event_type === 'signal' && event.run_id === runId)).toBe(true);
    expect(recent.some((event) => event.event_type === 'outcome' && event.run_id === runId && (event.payload as Record<string, unknown>).gene_id === 'boundary:compute_result:failed')).toBe(true);
    const failedOutcome = recent.find((event) => event.event_type === 'outcome' && event.run_id === runId && (event.payload as Record<string, unknown>).gene_id === 'boundary:compute_result:failed')!.payload;
    expect(failedOutcome).not.toHaveProperty('validation_passed');
    expect(failedOutcome).not.toHaveProperty('quality_score');

    const topSignals = await graph.topSignals(30, 20);
    expect(topSignals).toEqual(expect.arrayContaining([
      expect.objectContaining({ signal: 'boundary:compute_result' }),
      expect.objectContaining({ signal: 'execution_status:failed' }),
      expect.objectContaining({ signal: 'package:python:sympy' }),
    ]));
    const proposalPath = path.join(projectRoot, 'artifacts', 'runs', runId, 'mutation_proposal_repair_v1.json');
    expect(fs.existsSync(proposalPath)).toBe(false);
  });

  it('records decisive verification while incomplete dependency closure keeps final conclusions unavailable', async () => {
    const projectRoot = makeTempProjectRoot();
    const runId = 'run-memory-a5';
    const { manager } = await prepareCompletedRun(projectRoot, runId);

    const verification = await recordValidationPass(projectRoot, runId);

    const request = await handleOrchRunRequestFinalConclusions({
      project_root: projectRoot,
      run_id: runId,
      note: 'ready for A5',
    }) as Record<string, unknown>;

    expect(request).toMatchObject({
      status: 'unavailable',
      requires_approval: false,
      gate_decision: 'unavailable',
    });

    expect(manager.readState().run_status).toBe('completed');

    const graph = createMemoryGraph({ dbPath: memoryGraphDbPath(projectRoot) });
    const recent = await graph.getRecentEvents(10);
    expect(recent.some((event) => event.event_type === 'outcome' && event.run_id === runId && (event.payload as Record<string, unknown>).gene_id === 'boundary:verification:passed')).toBe(true);
    const completedOutcome = recent.find((event) => event.event_type === 'outcome' && event.run_id === runId && (event.payload as Record<string, unknown>).gene_id === 'boundary:compute_result:completed');
    expect(completedOutcome).toBeDefined();
    expect(completedOutcome!.payload).not.toHaveProperty('validation_passed');
    expect(completedOutcome!.payload).not.toHaveProperty('quality_score');
    const verificationOutcome = recent.find((event) => event.event_type === 'outcome' && event.run_id === runId && (event.payload as Record<string, unknown>).gene_id === 'boundary:verification:passed')!.payload;
    expect(verificationOutcome).toHaveProperty('validation_passed', true);
    expect(verificationOutcome).not.toHaveProperty('quality_score');
    expect(recent.some((event) => event.event_type === 'outcome' && event.run_id === runId && (event.payload as Record<string, unknown>).gene_id === 'boundary:final_conclusions:A5')).toBe(false);

    const topSignals = await graph.topSignals(30, 30);
    expect(topSignals).toEqual(expect.arrayContaining([
      expect.objectContaining({ signal: 'boundary:verification' }),
      expect.objectContaining({ signal: 'verification_status:passed' }),
      expect.objectContaining({ signal: 'package:julia:looptools' }),
    ]));

    const storedResult = readJson<Record<string, unknown>>(path.join(projectRoot, 'artifacts', 'runs', runId, 'artifacts', 'computation_result_v1.json'));
    expect(storedResult.verification_refs).toMatchObject({
      check_run_refs: [expect.objectContaining({ uri: verification.check_run_uri })],
    });
    expect(manager.readState().pending_approval).toBeNull();
    expect(executionHistoryView(projectRoot)).toMatchObject({ completed_executions: 1,
      included: [{ scientific_outcome: 'unknown', validation: 'unknown', adoption: 'unknown',
        verification_records: [{ content_matches: true }] }] });
  });

  it('emits a local repair mutation proposal after the same failed signal repeats and surfaces it via status/export', async () => {
    const projectRoot = makeTempProjectRoot();
    for (const runId of ['run-memory-repeat-a', 'run-memory-repeat-b']) {
      const manager = new StateManager(projectRoot);
      manager.ensureDirs();
      const state = manager.readState();
      state.run_id = runId;
      state.workflow_id = 'computation';
      state.run_status = 'running';
      state.gate_satisfied.A3 = 'A3-0001';
      manager.saveState(state);

      const { runDir, manifestPath } = createFailedFixture(projectRoot, runId);
      const result = await executeComputationManifest({
        projectRoot,
        runId,
        runDir,
        manifestPath,
      });
      expect(result.status).toBe('failed');
    }

    const proposalPath = path.join(projectRoot, 'artifacts', 'runs', 'run-memory-repeat-b', 'mutation_proposal_repair_v1.json');
    expect(fs.existsSync(proposalPath)).toBe(true);
    const proposal = readJson<Record<string, unknown>>(proposalPath);
    expect(proposal).toMatchObject({
      mutation_type: 'repair',
      gate_level: 'A1',
      status: 'proposed',
      run_id: 'run-memory-repeat-b',
    });

    const manager = new StateManager(projectRoot);
    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.repair_mutation_proposal).toMatchObject({
      mutation_type: 'repair',
      status: 'proposed',
      run_id: 'run-memory-repeat-b',
    });
    expect(statusView.repair_mutation_proposal_error).toBeNull();

    const exportView = await handleOrchRunExport({
      project_root: projectRoot,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;
    expect(exportView.current_run_repair_mutation_proposal).toMatchObject({
      mutation_type: 'repair',
      status: 'proposed',
      run_id: 'run-memory-repeat-b',
    });
    expect(exportView.current_run_repair_mutation_proposal_error).toBeNull();
    expect(manager.readState().artifacts.mutation_proposal_repair_v1).toBe('artifacts/runs/run-memory-repeat-b/mutation_proposal_repair_v1.json');
    const file = path.join(projectRoot, '.nullius/gene_library_v1.json');
    const library = readJson<{ genes: Array<Record<string, unknown>> }>(file);
    expect(library.genes[0]).not.toHaveProperty('confidence');
    expect(JSON.stringify(library)).not.toContain('npx');
    expect(statusView.repair_mutation_proposal).toMatchObject({ evidence: {
      recorded_success_rate: null, recorded_counts: { successes: 0, trials: 0 }, benefit: 'unknown',
      evidence_refs: expect.arrayContaining([expect.stringContaining('run-memory-repeat-b')]),
    } });
    Object.assign(library.genes[0]!, { success_count: 1, total_uses: 2 });
    fs.writeFileSync(file, JSON.stringify(library));
    const current = await handleOrchRunStatus({ project_root: projectRoot });
    expect(current).toMatchObject({ repair_mutation_proposal: { evidence: {
      recorded_counts: { successes: 1, trials: 2 }, recorded_success_rate: 0.5, benefit: 'unknown',
    } } });
  });

  it.each([
    'accepted_for_later',
    'dismissed',
    'already_captured',
  ] as const)('records repair proposal decision %s and suppresses future duplicates', async (decision) => {
    const projectRoot = makeTempProjectRoot();
    for (const runId of ['run-decision-a', 'run-decision-b']) {
      const manager = new StateManager(projectRoot);
      manager.ensureDirs();
      const state = manager.readState();
      state.run_id = runId;
      state.workflow_id = 'computation';
      state.run_status = 'running';
      state.gate_satisfied.A3 = 'A3-0001';
      manager.saveState(state);
      const { runDir, manifestPath } = createFailedFixture(projectRoot, runId);
      const result = await executeComputationManifest({ projectRoot, runId, runDir, manifestPath });
      expect(result.status).toBe('failed');
    }

    const proposalPath = path.join(projectRoot, 'artifacts', 'runs', 'run-decision-b', 'mutation_proposal_repair_v1.json');
    const proposal = readJson<Record<string, unknown>>(proposalPath);
    const payload = await handleOrchRunRecordProposalDecision({
      project_root: projectRoot,
      proposal_kind: 'repair',
      proposal_id: String(proposal.proposal_id),
      decision,
      note: 'operator choice',
    }) as Record<string, unknown>;
    expect(payload).toMatchObject({
      recorded: true,
      proposal_kind: 'repair',
      proposal_id: proposal.proposal_id,
      decision,
      suppress_duplicates: true,
    });

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.repair_mutation_proposal).toMatchObject({
      decision,
      decision_note: 'operator choice',
      duplicates_suppressed: true,
    });
    expect(statusView.learning_summary).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({
          kind: 'repair',
          decision,
          duplicates_suppressed: true,
        }),
      ]),
    });

    const manager = new StateManager(projectRoot);
    const state = manager.readState();
    state.run_id = 'run-decision-c';
    state.workflow_id = 'computation';
    state.run_status = 'running';
    state.gate_satisfied.A3 = 'A3-0001';
    manager.saveState(state);
    const { runDir, manifestPath } = createFailedFixture(projectRoot, 'run-decision-c');
    const result = await executeComputationManifest({
      projectRoot,
      runId: 'run-decision-c',
      runDir,
      manifestPath,
    });
    expect(result.status).toBe('failed');
    expect(fs.existsSync(path.join(projectRoot, 'artifacts', 'runs', 'run-decision-c', 'mutation_proposal_repair_v1.json'))).toBe(false);

    const ledger = fs.readFileSync(path.join(projectRoot, '.nullius', 'ledger.jsonl'), 'utf-8');
    expect(ledger).toContain('"event_type":"proposal_suppressed"');
    expect(ledger).toContain(`"suppression_decision":"${decision}"`);
  });

  it('fails closed when proposal-decision proposal_id does not match the current proposal pointer', async () => {
    const projectRoot = makeTempProjectRoot();
    for (const runId of ['run-decision-x', 'run-decision-y']) {
      const manager = new StateManager(projectRoot);
      manager.ensureDirs();
      const state = manager.readState();
      state.run_id = runId;
      state.workflow_id = 'computation';
      state.run_status = 'running';
      state.gate_satisfied.A3 = 'A3-0001';
      manager.saveState(state);
      const { runDir, manifestPath } = createFailedFixture(projectRoot, runId);
      await executeComputationManifest({ projectRoot, runId, runDir, manifestPath });
    }
    await expect(handleOrchRunRecordProposalDecision({
      project_root: projectRoot,
      proposal_kind: 'repair',
      proposal_id: 'mp_wrong',
      decision: 'dismissed',
    })).rejects.toThrow(/proposal_id does not match/i);
  });

  it('does not display or dismiss a previous run proposal even if its pointer survives', async () => {
    const projectRoot = makeTempProjectRoot();
    await prepareCompletedRun(projectRoot, 'prior');
    const { manager, runDir } = await prepareCompletedRun(projectRoot, 'producer');
    const proposal = readJson<{ proposal_id: string }>(path.join(runDir, 'skill_proposal_v2.json'));
    const decide = () => handleOrchRunRecordProposalDecision({ project_root: projectRoot, proposal_kind: 'skill',
      proposal_id: proposal.proposal_id, decision: 'dismissed' });
    const state = manager.readState();
    state.run_id = 'other';
    manager.saveState(state);
    const decisions = path.join(projectRoot, '.nullius/proposal_decisions_v1.json');
    const original = [decisions, manager.ledgerPath].map(file => fs.readFileSync(file));
    const view = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(view.skill_proposal).toBeNull();
    await expect(decide()).rejects.toThrow(/current|owner|run/i);
    expect([decisions, manager.ledgerPath].map(file => fs.readFileSync(file))).toEqual(original);
    state.run_id = 'producer';
    manager.saveState(state);
    expect(await decide()).toMatchObject({ run_id: 'producer', recorded: true });
  });

  it.each(['state', 'artifact'])('rechecks %s at proposal decision commit', async changed => {
    const projectRoot = makeTempProjectRoot();
    await prepareCompletedRun(projectRoot, 'prior');
    const { manager, runDir } = await prepareCompletedRun(projectRoot, 'producer');
    const file = path.join(runDir, 'skill_proposal_v2.json');
    const proposal = readJson<{ proposal_id: string }>(file);
    const decisions = path.join(projectRoot, '.nullius/proposal_decisions_v1.json');
    const before = [decisions, manager.ledgerPath].map(f => fs.readFileSync(f));
    let fd: number | undefined;
    let injected = false;
    const restore = _setAtomicWriteAuditHook(event => {
      if (event.kind === 'open' && path.basename(event.path).startsWith(path.basename(decisions) + '.tmp.')) fd = event.fd;
      if (event.kind !== 'fsync' || event.fd !== fd || injected) return;
      injected = true;
      fs.appendFileSync(changed === 'state' ? manager.statePath : file, ' ');
    });
    try {
      await expect(handleOrchRunRecordProposalDecision({ project_root: projectRoot, proposal_kind: 'skill',
        proposal_id: proposal.proposal_id, decision: 'dismissed' })).rejects.toThrow(/stale state|proposal changed/i);
    } finally { restore(); }
    expect(injected).toBe(true);
    expect([decisions, manager.ledgerPath].map(f => fs.readFileSync(f))).toEqual(before);
  });

  it('keeps damaged decision records intact and idempotently appends after recovery', async () => {
    const projectRoot = makeTempProjectRoot();
    await prepareCompletedRun(projectRoot, 'first');
    const { runDir } = await prepareCompletedRun(projectRoot, 'second');
    const proposal = readJson<{ proposal_id: string }>(path.join(runDir, 'skill_proposal_v2.json'));
    const file = path.join(projectRoot, '.nullius', 'proposal_decisions_v1.json');
    const decide = (note: string) => handleOrchRunRecordProposalDecision({
      project_root: projectRoot, proposal_kind: 'skill', proposal_id: proposal.proposal_id,
      decision: 'dismissed', note,
    });
    await decide('initial');
    const before = fs.readFileSync(file);
    const saved = JSON.parse(before.toString());
    const suppress = () => shouldSuppressProposal({
      projectRoot, proposalKind: 'skill', proposalFingerprint: saved.decisions[0].proposal_fingerprint,
    });
    expect(suppress().suppressed).toBe(true);
    const invalidUtf8 = Buffer.from(before);
    invalidUtf8[before.indexOf('initial')] = 0xff;
    for (const broken of [invalidUtf8, before.subarray(0, 25), Buffer.from('{"schema_version":1,"decisions":[{}]}')]) {
      fs.writeFileSync(file, broken);
      await expect(decide('another')).rejects.toThrow(/proposal_decisions_v1.*restore/i);
      expect(suppress).toThrow(/proposal_decisions_v1/);
      expect(fs.readFileSync(file)).toEqual(broken);
    }
    expect(await handleOrchRunStatus({ project_root: projectRoot })).toMatchObject({
      project_recent_digest: { reliable: false }, project_recent_digest_error: { code: 'PROJECT_RECENT_DIGEST_PARTIAL' },
    });
    fs.unlinkSync(file);
    expect(suppress).toThrow(/previously recorded decisions/);
    expect(fs.existsSync(file)).toBe(false);
    fs.symlinkSync(file + '.absent', file);
    await expect(decide('another')).rejects.toThrow(/proposal_decisions_v1/);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    fs.unlinkSync(file);
    fs.writeFileSync(file, before);
    await decide('another');
    const once = fs.readFileSync(file);
    await decide('another');
    expect(fs.readFileSync(file)).toEqual(once);
    expect(JSON.parse(once.toString()).decisions).toEqual([...saved.decisions, expect.objectContaining({ note: 'another' })]);
    const ledger = vi.spyOn(StateManager.prototype, 'appendLedger').mockImplementationOnce(() => {
      throw new Error('ledger unavailable');
    });
    try {
      expect(await decide('final')).toMatchObject({ recorded: true, ledger_warning: expect.stringContaining('ledger unavailable') });
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).decisions).toHaveLength(3);
    } finally { ledger.mockRestore(); }
  });

  it.each(['computation/manifest.json', 'artifacts/computation_result_v1.json'])(
    'keeps the committed receipt when historical %s is truncated', async relative => {
      const projectRoot = makeTempProjectRoot();
      const first = await prepareCompletedRun(projectRoot, 'prior');
      expect(first.receipt.derivation_warnings).toBeUndefined();
      const file = path.join(first.runDir, relative);
      const before = fs.readFileSync(file);
      fs.writeFileSync(file, '{');
      const { manager, runDir, runId, receipt } = await prepareCompletedRun(projectRoot, 'current');
      expect(manager.readState().run_status).toBe('completed');
      expect(receipt.derivation_warnings).toContainEqual(expect.objectContaining({
        stage: 'skill', reason: expect.stringContaining(relative), result_committed: true,
      }));
      expect(fs.readFileSync(file, 'utf8')).toBe('{');
      expect(fs.existsSync(path.join(runDir, 'skill_proposal_v2.json'))).toBe(false);
      const result = path.join(runDir, 'artifacts/computation_result_v1.json');
      const bytes = fs.readFileSync(result);
      fs.writeFileSync(file, before);
      const proposal = maybeGenerateSkillProposal({
        projectRoot, runId, manifest: readJson(path.join(runDir, 'computation/manifest.json')),
        computationResult: readJson(result),
      });
      expect(proposal).toMatchObject({ proposalPath: path.join(runDir, 'skill_proposal_v2.json') });
      expect(fs.readFileSync(result)).toEqual(bytes);
    },
  );

  it('emits a local skill proposal after repeated successful package-usage workflows and surfaces it via status/export', async () => {
    const projectRoot = makeTempProjectRoot();
    for (const runId of ['run-skill-a', 'run-skill-b']) {
      await prepareCompletedRun(projectRoot, runId);
    }

    const proposalPath = path.join(projectRoot, 'artifacts', 'runs', 'run-skill-b', 'skill_proposal_v2.json');
    expect(fs.existsSync(proposalPath)).toBe(true);
    const proposal = readJson<Record<string, unknown>>(proposalPath);
    expect(proposal).toMatchObject({
      proposal_type: 'new_skill',
      origin: 'agent_trace',
      gate_level: 'A1',
      status: 'pending_review',
      trigger: expect.objectContaining({
        pattern_kind: 'package_usage_pattern',
        package_names: ['julia:LoopTools', 'python:sympy'],
      }),
      action: expect.objectContaining({
        type: 'package_playbook',
      }),
    });
    expect((proposal.evidence_traces as unknown[]).length).toBeGreaterThanOrEqual(3);
    // Every emitted evidence path must exist on disk: a proposal whose
    // traces point at a layout no writer uses is unauditable evidence.
    for (const trace of proposal.evidence_traces as Array<{ file_path: string }>) {
      expect(fs.existsSync(path.join(projectRoot, trace.file_path)), trace.file_path).toBe(true);
    }

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.skill_proposal).toMatchObject({
      proposal_type: 'new_skill',
      origin: 'agent_trace',
      gate_level: 'A1',
      status: 'pending_review',
      action: expect.objectContaining({ type: 'package_playbook' }),
    });
    expect(statusView.skill_proposal_error).toBeNull();

    const exportView = await handleOrchRunExport({
      project_root: projectRoot,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;
    expect(exportView.current_run_skill_proposal).toMatchObject({
      proposal_type: 'new_skill',
      origin: 'agent_trace',
      gate_level: 'A1',
      status: 'pending_review',
    });
    expect(exportView.current_run_skill_proposal_error).toBeNull();
    expect(exportView.current_run_learning_summary).toMatchObject({
      proposal_count: 1,
      entries: [
        expect.objectContaining({
          kind: 'skill',
          summary: expect.stringContaining('package/workflow pattern'),
          pattern_kind: 'package_usage_pattern',
        }),
      ],
    });
  });

  it('emits local optimize/innovate mutation proposals after repeated successful workflows and surfaces them via status/export', async () => {
    const projectRoot = makeTempProjectRoot();
    for (const runId of ['run-opportunity-a', 'run-opportunity-b', 'run-opportunity-c', 'run-opportunity-d']) {
      await prepareCompletedRun(projectRoot, runId);
    }

    const optimizePath = path.join(projectRoot, 'artifacts', 'runs', 'run-opportunity-d', 'mutation_proposal_optimize_v1.json');
    const innovatePath = path.join(projectRoot, 'artifacts', 'runs', 'run-opportunity-d', 'mutation_proposal_innovate_v1.json');
    expect(fs.existsSync(optimizePath)).toBe(true);
    expect(fs.existsSync(innovatePath)).toBe(true);

    const optimize = readJson<Record<string, unknown>>(optimizePath);
    const innovate = readJson<Record<string, unknown>>(innovatePath);
    expect(optimize).toMatchObject({
      mutation_type: 'optimize',
      gate_level: 'A0',
      status: 'proposed',
      run_id: 'run-opportunity-d',
    });
    expect(innovate).toMatchObject({
      mutation_type: 'innovate',
      gate_level: 'A2',
      status: 'proposed',
      run_id: 'run-opportunity-d',
    });

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.optimize_mutation_proposal).toMatchObject({
      mutation_type: 'optimize',
      gate_level: 'A0',
      status: 'proposed',
    });
    expect(statusView.innovate_mutation_proposal).toMatchObject({
      mutation_type: 'innovate',
      gate_level: 'A2',
      status: 'proposed',
    });
    expect(statusView.optimize_mutation_proposal_error).toBeNull();
    expect(statusView.innovate_mutation_proposal_error).toBeNull();

    const exportView = await handleOrchRunExport({
      project_root: projectRoot,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;
    expect(exportView.current_run_optimize_mutation_proposal).toMatchObject({
      mutation_type: 'optimize',
      gate_level: 'A0',
      status: 'proposed',
    });
    expect(exportView.current_run_innovate_mutation_proposal).toMatchObject({
      mutation_type: 'innovate',
      gate_level: 'A2',
      status: 'proposed',
    });
    expect(exportView.current_run_learning_summary).toMatchObject({
      proposal_count: 3,
      entries: expect.arrayContaining([
        expect.objectContaining({
          kind: 'skill',
          summary: expect.stringContaining('package/workflow pattern'),
        }),
        expect.objectContaining({
          kind: 'optimize',
          summary: expect.stringContaining('optimization opportunity'),
        }),
        expect.objectContaining({
          kind: 'innovate',
          summary: expect.stringContaining('innovation opportunity'),
        }),
      ]),
    });
  });

  it('distinguishes repeated outputs from copies, mutated evidence and inactive runs', async () => {
    const root = makeTempProjectRoot();
    const first = await prepareCompletedRun(root, 'sample-a');
    const copies = ['duplicate', '.hidden'].map(id => path.join(root, 'artifacts/runs', id));
    for (const dir of copies) fs.cpSync(first.runDir, dir, { recursive: true });
    const second = await prepareCompletedRun(root, 'sample-b');
    const view = () => executionHistoryView(root);
    expect(view()).toMatchObject({ completed_executions: 2, failed_executions: 0 });
    expect(view().excluded.map(r => r.run_id)).toEqual(['.hidden', 'duplicate']);
    expect(fs.existsSync(path.join(second.runDir, 'mutation_proposal_optimize_v1.json'))).toBe(false);
    const status = await handleOrchRunStatus({ project_root: root });
    expect(status).toMatchObject({ skill_proposal: { reference_count: 3, referenced_runs: ['sample-a', 'sample-b'] },
      learning_summary: { execution_history: view() } });
    const dual = path.join(root, 'team/runs/sample-a');
    fs.mkdirSync(dual, { recursive: true });
    expect(view().completed_executions).toBe(1);
    fs.rmdirSync(dual);
    for (const relative of ['computation/manifest.json', 'computation/outputs/ok.txt',
      'computation/execution_status.json', 'artifacts/computation_result_v1.json']) {
      const file = path.join(first.runDir, relative);
      const original = fs.readFileSync(file);
      if (relative.includes('computation_result')) {
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString()), summary: 'altered' }));
      } else fs.appendFileSync(file, ' ');
      expect(view().completed_executions, relative).toBe(1);
      fs.writeFileSync(file, original);
    }
    for (const event of ['void', 'reinstate'] as const) {
      appendValidityEvent(root, buildValidityEvent({ run_id: first.runId, event, reason: 'control', actor: 'test' }));
      expect(view().completed_executions).toBe(event === 'void' ? 1 : 2);
    }
    const file = first.manager.ledgerPath;
    const commit = fs.readFileSync(file, 'utf8').split('\n').find(row => row.includes('sample-a') && row.includes('execution_completed'));
    expect(commit).toBeDefined();
    fs.appendFileSync(file, commit + '\n');
    expect(view().completed_executions).toBe(1);
  }, 30000);

  it('withdraws unsupported suggestions from all current views and rejects changed content under the same ID', async () => {
    const root = makeTempProjectRoot();
    await prepareCompletedRun(root, 'first');
    const { runDir } = await prepareCompletedRun(root, 'candidate');
    const file = path.join(runDir, 'skill_proposal_v2.json');
    const original = fs.readFileSync(file);
    const proposal = JSON.parse(original.toString());
    const decide = () => handleOrchRunRecordProposalDecision({ project_root: root, proposal_kind: 'skill',
      proposal_id: proposal.proposal_id, decision: 'dismissed' });
    const inactive = async () => {
      expect(await handleOrchRunStatus({ project_root: root })).toMatchObject({
        skill_proposal: null, learning_summary: { entries: [] },
        project_recent_digest: { reliable: false, latest_proposals: { skill: null } },
      });
      expect(await handleOrchRunExport({ project_root: root, include_artifacts: true, include_state: false, _confirm: true }))
        .toMatchObject({ current_run_skill_proposal: null, current_run_learning_summary: { entries: [] } });
      await expect(decide()).rejects.toThrow(/proposal.*changed|binding/i);
    };
    appendValidityEvent(root, buildValidityEvent({ run_id: 'first', event: 'void', reason: 'control', actor: 'test' }));
    await inactive();
    appendValidityEvent(root, buildValidityEvent({ run_id: 'first', event: 'reinstate', reason: 'control', actor: 'test' }));
    expect(await decide()).toMatchObject({ recorded: true, suppress_duplicates: true });
    fs.writeFileSync(file, JSON.stringify({ ...proposal, gate_level: 'A2' }));
    await inactive();
    fs.writeFileSync(file, original);
    expect(await handleOrchRunStatus({ project_root: root })).toMatchObject({
      skill_proposal: { decision: 'dismissed', observation_count: 2, reference_count: 3 },
    });
    await prepareCompletedRun(root, 'repeat');
    expect(await handleOrchRunStatus({ project_root: root })).toMatchObject({ skill_proposal: null,
      learning_summary: { suppressed_proposals: [expect.objectContaining({ prior_proposal_id: proposal.proposal_id, status: 'duplicate' })] } });
    appendValidityEvent(root, buildValidityEvent({ run_id: 'candidate', event: 'void', reason: 'control', actor: 'test' }));
    expect(await handleOrchRunStatus({ project_root: root })).toMatchObject({ skill_proposal: null,
      learning_summary: { suppressed_proposals: [expect.objectContaining({ prior_run_id: 'candidate', status: 'manual_review_required' })] } });
    for (const suffix of ['a', 'b']) await prepareCompletedRun(root, 'other-' + suffix, "assert Path('outputs/ok.txt').is_file()\n");
    expect(await handleOrchRunStatus({ project_root: root })).toMatchObject({
      skill_proposal: { decision: null, observation_count: 2, referenced_runs: ['other-a', 'other-b'] },
    });
  }, 25000);

  it('checks each failed step before treating a continued run as a matching failure', async () => {
    const root = makeTempProjectRoot();
    const manager = new StateManager(root);
    manager.ensureDirs();
    for (const [id, code] of [['first', 2], ['other', 7], ['repeat', 2]] as const) {
      const state = manager.readState();
      state.run_id = id;
      state.workflow_id = 'computation';
      state.run_status = 'running';
      state.gate_satisfied.A3 = 'A3-0001';
      manager.saveState(state);
      const { runDir, manifestPath } = createFailedFixture(root, id);
      const workspace = path.dirname(manifestPath);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.on_failure = 'continue';
      manifest.dependencies.data_files = ['input.txt'];
      manifest.steps.push({ ...manifest.steps[0], id: 'other', script: 'scripts/other.py' });
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      fs.writeFileSync(path.join(workspace, 'input.txt'), String(code));
      fs.writeFileSync(path.join(workspace, 'scripts/other.py'), "raise SystemExit(int(open('input.txt').read()))\n");
      const result = await executeComputationManifest({ projectRoot: root, runId: id, runDir, manifestPath });
      expect(result.status).toBe('failed');
      expect(fs.existsSync(path.join(runDir, 'mutation_proposal_repair_v1.json'))).toBe(id === 'repeat');
    }
    const view = () => executionHistoryView(root);
    expect(view().failed_executions).toBe(3);
    const directory = path.join(root, 'artifacts/runs/first/computation/logs/other');
    for (const file of ['meta.json', 'pre_snapshot_v1.json']) {
      const source = path.join(directory, file);
      const original = fs.readFileSync(source);
      fs.appendFileSync(source, ' ');
      expect(view().failed_executions).toBe(2);
      fs.writeFileSync(source, original);
      expect(view().failed_executions).toBe(3);
    }
  }, 20000);

  it('keeps an opportunity decision stable as the observed count rises', async () => {
    const root = makeTempProjectRoot();
    for (let index = 1; index <= 5; index++) {
      const { runDir } = await prepareCompletedRun(root, 'repeat-' + index);
      for (const [kind, threshold] of [['optimize', 3], ['innovate', 4]] as const) {
        const file = path.join(runDir, `mutation_proposal_${kind}_v1.json`);
        expect(fs.existsSync(file)).toBe(index === threshold);
        if (index !== threshold) continue;
        const proposal = readJson<{ proposal_id: string; signals: string[] }>(file);
        expect(proposal.signals).toContain('completed_executions:' + threshold);
        await handleOrchRunRecordProposalDecision({ project_root: root, proposal_kind: kind,
          proposal_id: proposal.proposal_id, decision: 'dismissed' });
      }
    }
    expect(executionHistoryView(root).completed_executions).toBe(5);
    const ledger = fs.readFileSync(new StateManager(root).ledgerPath, 'utf8').split('\n');
    expect(ledger.filter(line => line.includes('proposal_suppressed') && line.includes('repeat-5'))).toHaveLength(2);
  }, 30000);

  it('adds a compact team summary when team state exists for the current run', async () => {
    const projectRoot = makeTempProjectRoot();
    const runId = 'run-team-summary';
    const { manager } = await prepareCompletedRun(projectRoot, runId);
    const teamState = createTeamExecutionState({
      workspace_id: `ws-${runId}`,
      coordination_policy: 'supervised_delegate',
      assignment: {
        owner_role: 'lead',
        delegate_role: 'delegate',
        delegate_id: 'delegate-1',
        task_id: 'task-1',
        task_kind: 'compute',
        handoff_kind: 'compute',
      },
      permissions: TEAM_PERMISSIONS,
    }, runId);
    teamState.delegate_assignments[0]!.status = 'running';
    teamState.checkpoints.push({
      checkpoint_id: 'cp-1',
      assignment_id: teamState.delegate_assignments[0]!.assignment_id,
      task_id: 'task-1',
      handoff_id: null,
      last_completed_step: null,
      resume_from: null,
      updated_at: new Date().toISOString(),
    });
    new TeamExecutionStateManager(projectRoot).save(teamState);

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.team_summary).toMatchObject({
      workspace_id: `ws-${runId}`,
      coordination_policy: 'supervised_delegate',
      active_assignment_count: 1,
      checkpoint_count: 1,
      active_assignments: [
        expect.objectContaining({
          task_id: 'task-1',
          task_kind: 'compute',
          status: 'running',
          delegate_id: 'delegate-1',
        }),
      ],
    });
    expect(statusView.team_summary_error).toBeNull();
  });

  it('returns a structured team summary error when delegated-team trace exists but team state is missing', async () => {
    const projectRoot = makeTempProjectRoot();
    const runId = 'run-team-missing';
    const { runDir } = await prepareCompletedRun(projectRoot, runId);
    const resultPath = path.join(runDir, 'artifacts', 'computation_result_v1.json');
    const result = readJson<Record<string, unknown>>(resultPath);
    const workspaceFeedback = result.workspace_feedback as Record<string, unknown>;
    const tasks = workspaceFeedback.tasks as Array<Record<string, unknown>>;
    tasks[0] = {
      ...tasks[0],
      metadata: {
        ...((tasks[0]?.metadata as Record<string, unknown> | undefined) ?? {}),
        team_execution: {
          assignment_id: 'assign-1',
          delegate_id: 'delegate-1',
          handoff_kind: 'compute',
        },
      },
    };
    result.workspace_feedback = workspaceFeedback;
    writeJson(resultPath, result);

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.team_summary).toBeNull();
    expect(statusView.team_summary_error).toMatchObject({
      code: 'TEAM_SUMMARY_MISSING',
    });
  });

  it('builds a project recent digest on status/export without widening run_list', async () => {
    const projectRoot = makeTempProjectRoot();

    const { manager: a5Manager } = await prepareCompletedRun(projectRoot, 'run-digest-a5');
    await recordValidationPass(projectRoot, 'run-digest-a5');
    const request = await handleOrchRunRequestFinalConclusions({
      project_root: projectRoot,
      run_id: 'run-digest-a5',
      note: 'ready for digest',
    }) as Record<string, unknown>;
    expect(request).toMatchObject({ status: 'unavailable', gate_decision: 'unavailable' });

    for (const runId of ['run-digest-s1', 'run-digest-s2', 'run-digest-s3', 'run-digest-s4']) {
      await prepareCompletedRun(projectRoot, runId);
    }

    for (const runId of ['run-digest-r1', 'run-digest-r2']) {
      const manager = new StateManager(projectRoot);
      manager.ensureDirs();
      const state = manager.readState();
      state.run_id = runId;
      state.workflow_id = 'computation';
      state.run_status = 'running';
      state.gate_satisfied.A3 = 'A3-0001';
      manager.saveState(state);
      const { runDir, manifestPath } = createFailedFixture(projectRoot, runId);
      const result = await executeComputationManifest({ projectRoot, runId, runDir, manifestPath });
      expect(result.status).toBe('failed');
    }

    const activeRunId = 'run-digest-team';
    const activeManager = new StateManager(projectRoot);
    activeManager.ensureDirs();
    const activeState = activeManager.readState();
    activeState.run_id = activeRunId;
    activeState.workflow_id = 'computation';
    activeState.run_status = 'running';
    activeState.gate_satisfied.A3 = 'A3-0001';
    activeManager.saveState(activeState);
    activeManager.appendLedger('run_started', {
      run_id: activeRunId,
      workflow_id: 'computation',
      details: { source: 'project_recent_digest_test' },
    });
    const teamState = createTeamExecutionState({
      workspace_id: `ws-${activeRunId}`,
      coordination_policy: 'supervised_delegate',
      assignment: {
        owner_role: 'lead',
        delegate_role: 'delegate',
        delegate_id: 'delegate-1',
        task_id: 'task-team',
        task_kind: 'compute',
        handoff_kind: 'compute',
      },
      permissions: TEAM_PERMISSIONS,
    }, activeRunId);
    teamState.delegate_assignments[0]!.status = 'running';
    new TeamExecutionStateManager(projectRoot).save(teamState);

    const statusView = await handleOrchRunStatus({ project_root: projectRoot }) as Record<string, unknown>;
    expect(statusView.project_recent_digest).toMatchObject({
      latest_final_conclusions: null,
      latest_proposals: expect.objectContaining({
        repair: expect.objectContaining({
          run_id: 'run-digest-r2',
          summary: expect.stringContaining('repair-worthy pattern'),
        }),
        skill: expect.objectContaining({
          summary: expect.stringContaining('package/workflow pattern'),
        }),
        optimize: expect.objectContaining({
          summary: expect.stringContaining('optimization opportunity'),
        }),
        innovate: expect.objectContaining({
          summary: expect.stringContaining('innovation opportunity'),
        }),
      }),
      active_team_run: expect.objectContaining({
        run_id: activeRunId,
        run_status: 'running',
        active_assignment_count: 1,
        pending_approval_count: 0,
      }),
    });
    expect((statusView.project_recent_digest as Record<string, unknown>).recent_runs).toHaveLength(5);
    expect(statusView.project_recent_digest_error).toBeNull();

    const exportView = await handleOrchRunExport({
      project_root: projectRoot,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;
    expect(exportView.project_recent_digest).toMatchObject({
      latest_final_conclusions: null,
      active_team_run: expect.objectContaining({
        run_id: activeRunId,
      }),
    });
    expect(exportView.project_recent_digest_error).toBeNull();

    const listView = readRunListView(a5Manager, { limit: 20, status_filter: 'all' });
    expect(listView.runs[0]).not.toHaveProperty('latest_final_conclusions');
    expect(listView.runs[0]).not.toHaveProperty('latest_proposals');
    // This test executes seven full runs (verification, final conclusions,
    // approval, computation manifests) before asserting the digest; its wall
    // time sits at 4-5s on an unloaded machine, i.e. at the 5s default budget.
  }, 20000);
});

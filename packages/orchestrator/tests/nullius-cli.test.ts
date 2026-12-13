// CONTRACT-EXEMPT: CODE-01.1 sunset:2026-10-31 Pre-existing CLI integration suite; this change adds only literature contract coverage.
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ArtifactRefV1 } from '@nullius/shared';
import {
  NULLIUS_PUBLIC_COMMANDS,
  NULLIUS_PUBLIC_COMMAND_INVENTORY,
} from '../src/cli-command-inventory.js';
import { StateManager } from '../src/state-manager.js';
import { createTeamExecutionState } from '../src/team-execution-state.js';
import { TeamExecutionStateManager } from '../src/team-execution-storage.js';
import type { TeamPermissionMatrix } from '../src/team-execution-types.js';
import type { RunState } from '../src/types.js';
import { runCli } from '../src/cli.js';
import { parseCliArgs } from '../src/cli-args.js';
import { renderHelp } from '../src/cli-help.js';
import { executeComputationManifest } from '../src/computation/index.js';
import { handleOrchRunApprove } from '../src/orch-tools/approval.js';
import { readClaim } from '../src/orch-tools/conclusion-evidence.js';
import { handleOrchRunExport } from '../src/orch-tools/control.js';
import { getFrontDoorAuthoritySurface } from '../../../scripts/lib/front-door-authority-map.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeTempProjectRoot(): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nullius-cli-')));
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
    stderr,
    stdout,
  };
}

function extractTopLevelCommands(helpText: string): string[] {
  return helpText
    .split('\n')
    .map(line => line.match(/^\s+nullius\s+([a-z-]+)\b/)?.[1] ?? null)
    .filter((value): value is string => value !== null);
}

function createComputationFixture(projectRoot: string, runId: string): { runDir: string; manifestPath: string } {
  const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
  const scriptPath = path.join(runDir, 'computation', 'scripts', 'write_ok.py');
  const manifestPath = path.join(runDir, 'computation', 'manifest.json');
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(
    scriptPath,
    "from pathlib import Path\nPath('outputs').mkdir(parents=True, exist_ok=True)\nPath('outputs/ok.txt').write_text('ok\\n', encoding='utf-8')\n",
    'utf-8',
  );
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
        dependencies: {},
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );
  return { runDir, manifestPath };
}

const EXISTING_EVIDENCE_PATH = 'computation/outputs/ok.txt';

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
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

function writeValidationChecker(projectRoot: string, runId: string): string {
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
  return checkerPath;
}

function verificationSemanticCliArgs(runId: string, runDir: string, manifestPath: string): string[] {
  const reference = fixtureArtifactRef(runId, runDir, manifestPath, 'reference');
  return [
    '--quantity-id', 'quantity:fixture-output',
    '--layer-id', 'layer:production-output',
    '--reference-provenance-json', JSON.stringify({
      reference_id: 'reference:fixture-manifest',
      uri: reference.uri,
      sha256: reference.sha256,
    }),
    '--disputed-dimension', 'normalization',
    '--disputed-dimension', 'component-composition',
    '--required-negative-control-id', 'negative-control:zero-input',
  ];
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

function makeAwaitingApprovalState(): { projectRoot: string; approvalId: string } {
  const projectRoot = makeTempProjectRoot();
  const manager = new StateManager(projectRoot);
  manager.ensureDirs();
  const approvalId = 'A1-0001';
  const packetDir = path.join(projectRoot, 'artifacts', 'runs', 'M1', 'approvals', approvalId);
  fs.mkdirSync(packetDir, { recursive: true });
  const packet = JSON.stringify({ approval_id: approvalId, run_id: 'M1', gate_id: 'A1' }, null, 2);
  fs.writeFileSync(path.join(packetDir, 'approval_packet_v1.json'), packet);
  const state = manager.readState() as RunState;
  state.run_id = 'M1';
  state.workflow_id = 'ingest';
  state.run_status = 'awaiting_approval';
  state.pending_approval = {
    approval_id: approvalId,
    category: 'A1',
    plan_step_ids: [],
    requested_at: '2026-03-23T00:00:00Z',
    timeout_at: null,
    on_timeout: 'block',
    packet_sha256: createHash('sha256').update(packet).digest('hex'),
    packet_path: path.join('artifacts', 'runs', 'M1', 'approvals', approvalId, 'packet.md'),
  };
  manager.saveState(state);
  return { approvalId, projectRoot };
}

function writeProjectSurfaceGuidanceFiles(
  projectRoot: string,
  options: {
    includeOptionalHostMentions?: boolean;
    includeResearchContractResidue?: boolean;
  } = {},
): void {
  const optionalHostText = options.includeOptionalHostMentions
    ? 'Use prompts/ and team/ only after wiring research_team_config.json for the host layer.'
    : 'Host-local support layers are optional and do not replace the project read order.';
  const researchContractHeader = options.includeResearchContractResidue
    ? '# research_contract.md (Template)'
    : '# research_contract.md';
  const researchContractLegacyText = options.includeResearchContractResidue
    ? [
        '- If research-team host surfaces exist, run `run_team_cycle.sh --preflight-only` once to catch missing gates early.',
        '> If doubled backslashes appear inside math, fix them with `python3 ~/.codex/skills/research-team/scripts/bin/fix_markdown_double_backslash_math.py --notes research_contract.md --in-place`.',
        'This section is checked by the knowledge layers gate when `knowledge_layers_gate=true` (via [research_team_config.json](research_team_config.json)).',
      ].join('\n')
    : 'Host-local automation may add extra support layers, but this contract and `.nullius/` state remain the durable restart truth.';

  fs.writeFileSync(
    path.join(projectRoot, 'AGENTS.md'),
    [
      '# AGENTS.md',
      '',
      '## Reconnect discipline',
      '',
      '- If `.nullius/` exists, run `nullius status --json` before continuing.',
      `- ${optionalHostText}`,
      '',
    ].join('\n'),
    'utf-8',
  );
  fs.writeFileSync(
    path.join(projectRoot, 'project_index.md'),
    [
      '# project_index.md',
      '',
      '## Optional expansions',
      '',
      options.includeOptionalHostMentions
        ? '- prompts/, team/, and research_team_config.json are host-local support surfaces.'
        : '- Host-local team or automation surfaces are opt-in support layers.',
      '',
    ].join('\n'),
    'utf-8',
  );
  fs.writeFileSync(
    path.join(projectRoot, 'research_plan.md'),
    [
      '# research_plan.md',
      '',
      '## Restart checklist',
      '',
      '- Read `AGENTS.md`, then `project_charter.md`, then this file.',
      '- Keep `research_plan.md` and `.nullius/state.json` current enough for the next reconnect.',
      '',
    ].join('\n'),
    'utf-8',
  );
  fs.writeFileSync(
    path.join(projectRoot, 'research_contract.md'),
    [
      researchContractHeader,
      '',
      '<!-- RESEARCH_NOTEBOOK_SYNC_START -->',
      '- Source notebook: [research_notebook.md](research_notebook.md)',
      '- Notebook sha256: `(refresh to populate)`',
      '<!-- RESEARCH_NOTEBOOK_SYNC_END -->',
      '',
      researchContractLegacyText,
      '',
    ].join('\n'),
    'utf-8',
  );
}

describe('nullius CLI', () => {
  it.each([0, 2])('retains generic run directory counts in JSON and text status for %i directories', async (count) => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState() as RunState);
    for (let i = 0; i < count; i++) {
      fs.mkdirSync(path.join(projectRoot, 'artifacts', 'runs', `plain-${i}`), { recursive: true });
    }
    const jsonIo = makeIo(projectRoot);
    expect(await runCli(['status', '--json'], jsonIo.io)).toBe(0);
    const runs = JSON.parse(jsonIo.stdout.join('')).traceability.runs;
    expect(runs).toMatchObject({
      total_directories: count,
      counts: { active: 0, superseded: 0, void: 0, unclassified: count },
      stamped: 0,
    });
    const textIo = makeIo(projectRoot);
    expect(await runCli(['status'], textIo.io)).toBe(0);
    expect(textIo.stdout.join('')).toContain(
      `${count} run directories: 0 active, 0 superseded, 0 void, ${count} unclassified legacy; 0 carry origin stamps.`,
    );
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it('renders top-level help with the canonical lifecycle scope', async () => {
    const { io, stdout } = makeIo(process.cwd());
    const code = await runCli(['--help'], io);
    const helpText = stdout.join('');
    const requiredSnippets = [
      'Canonical generic lifecycle and workflow-plan entrypoint',
      'nullius run --workflow-id <id> [options]',
      'nullius workflow-plan --recipe <recipe_id> [options]',
      '`run` remains the only execution front door',
      'Pipeline A parser support commands `doctor`, `bridge`, and `literature-gap` are deleted.',
      'Retired-public maintainer helpers `method-design` and `run-card` are deleted; only `branch` remains on the provider-local internal parser.',
    ] as const;
    const forbiddenSnippets = [
      'Provider-local `doctor`/`bridge` remain on the transitional Pipeline A surface',
      'provider-local literature-gap shell remains',
      'internal parser support commands remain the recommended entrypoint',
    ] as const;

    expect(code).toBe(0);
    for (const snippet of requiredSnippets) {
      expect(helpText).toContain(snippet);
    }
    for (const snippet of forbiddenSnippets) {
      expect(helpText).not.toContain(snippet);
    }
    const topLevelCommands = extractTopLevelCommands(helpText);
    expect(topLevelCommands).toEqual([...NULLIUS_PUBLIC_COMMANDS]);
    expect(topLevelCommands).not.toContain('doctor');
    expect(topLevelCommands).not.toContain('bridge');
    expect(topLevelCommands).not.toContain('literature-gap');
    expect(topLevelCommands).not.toContain('method-design');
    expect(topLevelCommands).not.toContain('run-card');
    expect(topLevelCommands).not.toContain('branch');
  });

  it('front-door authority map keeps the canonical nullius inventory exact', () => {
    const surface = getFrontDoorAuthoritySurface('nullius_cli');

    expect(surface.classification).toBe('canonical_public');
    expect(surface.surface_kind).toBe('cli_command_inventory');
    expect(surface.exact_inventory_source).toBe('packages/orchestrator/src/cli-command-inventory.ts');
    expect(surface.commands).toEqual([...NULLIUS_PUBLIC_COMMAND_INVENTORY]);
  });

  it('records decisive verification through the canonical public CLI inventory', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const runId = 'M-VERIFY-1';
    const state = manager.readState();
    state.run_id = runId;
    state.workflow_id = 'computation';
    state.run_status = 'running';
    state.gate_satisfied.A3 = 'A3-0001';
    manager.saveState(state);
    const { runDir, manifestPath } = createComputationFixture(projectRoot, runId);

    await expect(runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], makeIo(projectRoot).io)).resolves.toBe(0);
    const checkerPath = writeValidationChecker(projectRoot, runId);
    const checkerHelperPath = path.join(path.dirname(checkerPath), 'checker_helper.py');
    fs.writeFileSync(checkerHelperPath, 'SENTINEL = True\n', 'utf-8');

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'verify',
      '--run-id', runId,
      '--status', 'passed',
      '--summary', 'Decisive verification completed successfully.',
      '--evidence-path', EXISTING_EVIDENCE_PATH,
      '--checker-path', checkerPath,
      '--checker-runtime', 'python3',
      '--checker-helper-path', checkerHelperPath,
      ...verificationSemanticCliArgs(runId, runDir, manifestPath),
      '--confidence-level', 'high',
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      recorded: true,
      run_id: runId,
      status: 'passed',
    });
  });

  it('fails closed when any required verify semantic field is absent', () => {
    const complete = [
      'verify',
      '--run-id', 'M-VERIFY-MISSING',
      '--status', 'passed',
      '--summary', 'summary',
      '--evidence-path', 'output.json',
      '--checker-path', 'checker.py',
      '--checker-runtime', 'python3',
      '--quantity-id', 'quantity:q',
      '--layer-id', 'layer:l',
      '--reference-provenance-json', JSON.stringify({
        reference_id: 'reference:r',
        uri: 'rep://runs/example/artifact/reference.json',
        sha256: '0'.repeat(64),
      }),
      '--disputed-dimension', 'normalization',
      '--required-negative-control-id', 'negative-control:n',
    ];
    for (const requiredFlag of [
      '--quantity-id',
      '--layer-id',
      '--reference-provenance-json',
      '--disputed-dimension',
      '--required-negative-control-id',
    ]) {
      const index = complete.indexOf(requiredFlag);
      const missing = complete.filter((_, itemIndex) => itemIndex !== index && itemIndex !== index + 1);
      expect(() => parseCliArgs(missing)).toThrow(/verify requires/iu);
    }
  });

  it('distinguishes checker reports, A5 requests and local approval in CLI help', () => {
    const verifyHelp = renderHelp('verify');
    expect(verifyHelp).toContain('Required operator expectation; must exactly match the checker verdict');
    expect(verifyHelp).toContain('Required non-authoritative operator note');
    expect(verifyHelp).toContain('A recorded pass does not prove that the checker actually opened those paths');
    expect(verifyHelp).toContain('A5 requires a supported claim and local human approval');
    const finalHelp = renderHelp('final-conclusions');
    expect(finalHelp).toContain('exactly one canonical subject');
    expect(finalHelp).toContain('--claim <path>');
    expect(finalHelp).toContain('Project-relative JSON');
    expect(finalHelp).toContain('incomplete dependency/import closure');
    expect(finalHelp).toContain('nullius reject <approval_id>');
    expect(renderHelp('approve')).toContain('nullius integrity-record');
    expect(renderHelp('reject')).toContain('preserves the completed computation');
    expect(parseCliArgs(['final-conclusions', '--run-id', 'sample', '--claim', 'claim.json']))
      .toMatchObject({ command: 'final-conclusions', runId: 'sample', claim: 'claim.json' });
    expect(parseCliArgs(['reject', 'A5-0001', '--note', 'Check the scope.']))
      .toMatchObject({ command: 'reject', approvalId: 'A5-0001', note: 'Check the scope.' });
  });

  it('keeps public verification examples aligned with the A5 claim format and evidence limits', () => {
    const read = (relativePath: string) => fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
    const storage = read('docs/RUN_STORAGE.md');
    const example = storage.split('## Requesting A5 review')[1]?.match(/```json\n([\s\S]*?)\n```/u)?.[1];
    expect(example).toBeTruthy();
    const root = makeTempProjectRoot();
    fs.writeFileSync(path.join(root, 'claim.json'), example!);
    const claim = readClaim(root, 'claim.json');
    const required = claim.requirements[0]!;
    expect(storage).toContain('nullius result set-current ' + required.result_id);
    expect(storage).toContain('nullius final-conclusions --run-id sample --claim claim.json');
    expect(storage).toContain('nullius integrity-record --approval-id');
    expect(storage).toContain('nullius reject <id>');
    expect(required.controls[0]!.artifact).toMatch(/^artifacts\/validation-chain\/<attempt>\/checker_std(out|err)\.txt$/u);
    const requiredFlags = [
      '--quantity-id ' + required.quantity_id,
      '--layer-id ' + required.layer_id,
      '--reference-provenance-json "$reference"',
      ...required.disputed_dimensions.map(dimension => '--disputed-dimension ' + dimension),
      ...required.controls.map(control => '--required-negative-control-id ' + control.id),
    ];
    for (const relativePath of ['README.md', 'docs/README_zh.md']) {
      const text = read(relativePath);
      for (const flag of requiredFlags) expect(text, relativePath).toContain(flag);
      expect(text, relativePath).toContain('createHash("sha256")');
      expect(text, relativePath).not.toContain('0'.repeat(64));
      expect(text, relativePath).toContain('--claim claim.json');
      expect(text, relativePath).toContain('requires_approval');
    }
    const status = read('docs/PROJECT_STATUS.md');
    const packageReadme = read('packages/orchestrator/README.md');
    const bindingSchema = read('meta/schemas/validation_chain_binding_v1.schema.json');
    const spec = read('meta/docs/orchestrator-mcp-tools-spec.md');
    const truthTable = [
      ['README.md', read('README.md'), ['checker self-reports observations', 'coverage remains incomplete', 'local human review']],
      ['docs/README_zh.md', read('docs/README_zh.md'), ['程序自报', '不完整', '本地人工审批']],
      ['docs/PROJECT_STATUS.md', status, ['checker self-reports', 'incomplete_declared_and_locked_not_syscall_traced', 'final_conclusions.current_acceptance']],
      ['packages/orchestrator/README.md', packageReadme, ['checker self-reported', 'literally incomplete', 'local A5 review']],
      ['packages/project-mcp/README.md', read('packages/project-mcp/README.md'), ['project-relative', 'Only a local operator can resolve it']],
      ['meta/docs/orchestrator-mcp-tools-spec.md', spec, ['self-reported matching observations', 'closure remains incomplete', '`requires_approval`']],
      ['meta/schemas/validation_chain_binding_v1.schema.json', bindingSchema, ['checker self-reported matching observations', 'literal incomplete', 'does not prove actual output reads']],
    ] as const;
    for (const [label, text, snippets] of truthTable) {
      for (const snippet of snippets) expect(text, label).toContain(snippet);
    }
    for (const forbidden of [
      'exact executed steps and outputs',
      'independently captured process evidence',
      'can unlock A5 pass',
      'revalidated and aggregated at A5',
      'A5 currently returns `unavailable`',
      'A5 remains unavailable',
      '不会创建或解锁 A5',
    ]) {
      expect(truthTable.map(([, text]) => text).join('\n'))
        .not.toContain(forbidden);
    }
  });

  it('separates project recovery without Git from read-only A5 archive checks', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/RUN_STORAGE.md'), 'utf8');
    for (const flag of ['--no-git', '--runtime-only']) {
      expect(renderHelp('init')).toContain(flag);
      expect(doc).toContain(flag);
    }
    for (const token of ['--check-snapshot', '--snapshot-sha256', 'run-evidence.json', 'EXPORT_PARTIAL']) {
      expect(renderHelp('export')).toContain(token);
      expect(doc).toContain(token);
    }
    const offline = doc.split('## Export and offline checks')[1]!;
    expect(offline).toContain('`conclusion_events`');
    expect(offline).toContain('`integrity_receipt`');
    expect(offline).toMatch(/cannot establish\s+current acceptance/u);
  });

  it('records a proposal decision through the canonical public CLI inventory', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();

    for (const runId of ['occupied-1', 'occupied-2', 'M-PROP-1', 'M-PROP-2']) {
      const dispatched = runId.startsWith('M-PROP-');
      const state = manager.readState();
      state.run_id = runId;
      state.workflow_id = 'computation';
      state.run_status = 'running';
      state.gate_satisfied.A3 = 'A3-0001';
      manager.saveState(state);
      const runDir = path.join(projectRoot, 'artifacts', 'runs', runId);
      const scriptPath = path.join(runDir, 'computation', 'scripts', 'fail.py');
      const manifestPath = path.join(runDir, 'computation', 'manifest.json');
      fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
      fs.writeFileSync(path.join(runDir, 'computation', 'requirements.lock'), 'sympy\n');
      const output = path.join(runDir, 'computation', 'result.txt');
      if (!dispatched) fs.writeFileSync(output, 'prior');
      fs.writeFileSync(scriptPath, "from pathlib import Path\nPath('result.txt').write_text('started')\nraise SystemExit(1)\n");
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
                expected_outputs: ['result.txt'],
              },
            ],
            environment: { python_version: '3.11', platform: 'any' },
            dependencies: { python_packages: ['sympy'], lock_files: ['requirements.lock'] },
          },
          null,
          2,
        ) + '\n',
        'utf-8',
      );
      const call = makeIo(projectRoot);
      await expect(runCli([
        'run',
        '--workflow-id', 'computation',
        '--run-id', runId,
        '--run-dir', runDir,
        '--manifest', manifestPath,
      ], call.io)).resolves.toBe(1);
      const receiptPath = path.join(runDir, 'artifacts/computation_result_v1.json');
      const outcome = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      expect(outcome).toMatchObject({
        execution_status: 'failed',
        failure_reason: dispatched ? expect.stringMatching(/exited with code 1/) : expect.stringMatching(/expected output existed before spawn/),
      });
      expect(fs.readFileSync(output, 'utf8')).toBe(dispatched ? 'started' : 'prior');
      expect(fs.existsSync(path.join(runDir, 'mutation_proposal_repair_v1.json'))).toBe(runId === 'M-PROP-2');
    }
    const current = manager.readState();
    expect(current).toMatchObject({ run_id: 'M-PROP-2', workflow_id: 'computation', run_status: 'failed' });
    const proposalPath = path.join(projectRoot, 'artifacts', 'runs', 'M-PROP-2', 'mutation_proposal_repair_v1.json');
    const proposal = JSON.parse(fs.readFileSync(proposalPath, 'utf-8')) as { proposal_id: string };
    expect(current.artifacts.mutation_proposal_repair_v1).toBe('artifacts/runs/M-PROP-2/mutation_proposal_repair_v1.json');

    const read = makeIo(projectRoot);
    await expect(runCli(['status', '--json'], read.io)).resolves.toBe(0);
    const summary = JSON.parse(read.stdout.join('')).learning_summary;
    expect(summary.execution_history.failed_executions).toBe(2);
    expect(summary.execution_history.excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({ run_id: 'occupied-1', reason: 'no dispatched failure' }),
      expect.objectContaining({ run_id: 'occupied-2', reason: 'no dispatched failure' }),
    ]));
    expect(summary.entries).toMatchObject([{
      kind: 'repair', observation_count: 2,
      evidence: { evidence_refs: ['M-PROP-1', 'M-PROP-2'].flatMap(id => [
        `rep://runs/${id}/artifact/computation%2Fmanifest.json`,
        `rep://runs/${id}/artifact/artifacts%2Fcomputation_result_v1.json`,
      ]) },
    }]);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'proposal-decision',
      '--proposal-kind', 'repair',
      '--proposal-id', proposal.proposal_id,
      '--decision', 'dismissed',
      '--note', 'too noisy',
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      recorded: true,
      proposal_kind: 'repair',
      proposal_id: proposal.proposal_id,
      decision: 'dismissed',
      suppress_duplicates: true,
    });
  });

  it('resolves public stateful workflow plans through the canonical nullius front door', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'workflow-plan',
      '--recipe', 'literature_landscape',
      '--phase', 'prework',
      '--run-id', 'M-LIT-1',
      '--query', 'bootstrap amplitudes',
      '--topic', 'bootstrap amplitudes',
      '--seed-recid', '1234',
      '--preferred-provider', 'openalex',
      '--available-tool', 'openalex_search',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_trace_original_source',
    ], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join('')) as {
      recipe_id: string;
      phase?: string;
      entry_tool: string;
      resolved_steps: Array<Record<string, unknown>>;
    };
    expect(payload).toMatchObject({
      recipe_id: 'literature_landscape',
      phase: 'prework',
      entry_tool: 'literature_workflows.resolve',
    });
    expect(payload.resolved_steps[0]).toMatchObject({
      id: 'seed_search',
      provider: 'openalex',
      tool: 'openalex_search',
      consumer_hints: {
        search_depth_contract: {
          mode: 'deep',
          pagination_required: true,
          cursor_or_page_tracking_required: true,
          continuation_required: true,
          returned_count_required: true,
          stop_reason_required: true,
          coverage_incomplete_status: 'coverage_incomplete',
          candidate_pool_artifact: 'seed_search_candidates',
          selection_rationale_required: true,
          query_expansion_expected: true,
          citation_expansion_expected: true,
        },
        reading_handoff_contract: {
          mode: 'source_first',
          source_preference: [
            'arxiv_latex_source',
            'full_text_pdf',
            'available_full_text',
            'metadata_only_not_evidence_ready',
          ],
          note_upgrade_required: true,
          locators_required: true,
          key_equations_required: true,
          limitations_required: true,
        },
        literature_saturation_contract: {
          candidate_disposition_ledger_required: true,
          bibliography_reconciliation_required: true,
          stable_identity_resolution_required: true,
          unresolved_candidates_are_coverage_debt: true,
          method_family_audit_required: true,
          method_description_evidence_required: true,
          bounded_bibliography_traversal_required: true,
        },
      },
    });
    const persistedState = manager.readState();
    expect(persistedState).toMatchObject({
      run_id: 'M-LIT-1',
      workflow_id: 'literature_landscape',
      run_status: 'idle',
      plan_md_path: '.nullius/plan.md',
      plan: {
        plan_id: 'M-LIT-1:literature_landscape',
      },
    });
    const persistedSteps = ((persistedState.plan as Record<string, unknown>).steps ?? []) as Record<string, unknown>[];
    expect(persistedSteps[0]).toMatchObject({
      step_id: 'seed_search',
      task: {
        task_id: 'seed_search',
        task_kind: 'literature',
        task_intent: 'discover.seed_search',
        title: 'Seed Search',
        description: 'Run a broad keyword search to seed the landscape',
        depends_on_task_ids: [],
        required_capabilities: ['supports_keyword_search'],
        expected_artifacts: ['seed_search'],
        preconditions: [],
      },
      recovery_notes: '',
      execution: {
        action: 'discover.seed_search',
        tool: 'openalex_search',
        provider: 'openalex',
        depends_on: [],
        required_capabilities: ['supports_keyword_search'],
        degrade_mode: 'fail_closed',
        consumer_hints: {
          search_depth_contract: {
            cursor_or_page_tracking_required: true,
            continuation_required: true,
            coverage_incomplete_status: 'coverage_incomplete',
            returned_count_required: true,
            stop_reason_required: true,
            candidate_pool_artifact: 'seed_search_candidates',
            selection_rationale_required: true,
          },
          reading_handoff_contract: {
            mode: 'source_first',
            source_preference: [
              'arxiv_latex_source',
              'full_text_pdf',
              'available_full_text',
              'metadata_only_not_evidence_ready',
            ],
            note_upgrade_required: true,
            locators_required: true,
            key_equations_required: true,
            limitations_required: true,
          },
        },
      },
    });
    const statusIo = makeIo(projectRoot);
    const statusCode = await runCli(['status', '--json'], statusIo.io);
    expect(statusCode).toBe(0);
    const statusPayload = JSON.parse(statusIo.stdout.join('')) as Record<string, unknown>;
    expect(statusPayload).toMatchObject({
      resume_context: {
        workflow_handoff_contracts: {
          seed_search: {
            step_id: 'seed_search',
            artifact_key: 'seed_search',
            search_depth_contract: {
              mode: 'deep',
              candidate_pool_artifact: 'seed_search_candidates',
              continuation_required: true,
            },
            reading_handoff_contract: {
              mode: 'source_first',
              expected_artifact: 'source_first_reading_notes',
              note_upgrade_required: true,
              locators_required: true,
              key_equations_required: true,
              limitations_required: true,
            },
          },
        },
      },
    });
    const planMd = fs.readFileSync(path.join(projectRoot, '.nullius', 'plan.md'), 'utf-8');
    expect(planMd).toContain('SSOT: `.nullius/state.json#/plan`');
    expect(planMd).toContain('seed_search');
    expect(planMd).toContain('execution_tool: openalex_search');

    const badSearchContractPlan = JSON.parse(JSON.stringify(persistedState.plan)) as Record<string, unknown>;
    const badSearchStep = ((badSearchContractPlan.steps as Record<string, unknown>[])[0]);
    const badSearchExecution = badSearchStep.execution as Record<string, unknown>;
    const badSearchHints = badSearchExecution.consumer_hints as Record<string, unknown>;
    const badSearchContract = badSearchHints.search_depth_contract as Record<string, unknown>;
    badSearchContract.continuation_required = false;
    expect(() => manager.validatePlan(badSearchContractPlan)).toThrow(/schema validation failed/);

    const badReadingContractPlan = JSON.parse(JSON.stringify(persistedState.plan)) as Record<string, unknown>;
    const badReadingStep = ((badReadingContractPlan.steps as Record<string, unknown>[])[0]);
    const badReadingExecution = badReadingStep.execution as Record<string, unknown>;
    const badReadingHints = badReadingExecution.consumer_hints as Record<string, unknown>;
    const badReadingContract = badReadingHints.reading_handoff_contract as Record<string, unknown>;
    badReadingContract.key_equations_required = false;
    expect(() => manager.validatePlan(badReadingContractPlan)).toThrow(/schema validation failed/);

    const truncatedSourcePreferencePlan = JSON.parse(JSON.stringify(persistedState.plan)) as Record<string, unknown>;
    const truncatedSourcePreferenceStep = ((truncatedSourcePreferencePlan.steps as Record<string, unknown>[])[0]);
    const truncatedSourcePreferenceExecution = truncatedSourcePreferenceStep.execution as Record<string, unknown>;
    const truncatedSourcePreferenceHints = truncatedSourcePreferenceExecution.consumer_hints as Record<string, unknown>;
    const truncatedSourcePreferenceContract = truncatedSourcePreferenceHints.reading_handoff_contract as Record<string, unknown>;
    truncatedSourcePreferenceContract.source_preference = ['arxiv_latex_source'];
    expect(() => manager.validatePlan(truncatedSourcePreferencePlan)).toThrow(/schema validation failed/);

    const badSaturationContractPlan = JSON.parse(JSON.stringify(persistedState.plan)) as Record<string, unknown>;
    const badSaturationStep = ((badSaturationContractPlan.steps as Record<string, unknown>[])[0]);
    const badSaturationExecution = badSaturationStep.execution as Record<string, unknown>;
    const badSaturationHints = badSaturationExecution.consumer_hints as Record<string, unknown>;
    const badSaturationContract = badSaturationHints.literature_saturation_contract as Record<string, unknown>;
    badSaturationContract.saturated_required_for_completion = false;
    expect(() => manager.validatePlan(badSaturationContractPlan)).toThrow(/schema validation failed/);
  });

  it('rejects persisted workflow-plan states that weaken deep literature contracts', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());

    await runCli([
      'workflow-plan',
      '--recipe', 'literature_landscape',
      '--phase', 'prework',
      '--run-id', 'M-LIT-CONTRACT-1',
      '--query', 'bootstrap amplitudes',
      '--topic', 'bootstrap amplitudes',
      '--seed-recid', '1234',
      '--preferred-provider', 'openalex',
      '--available-tool', 'openalex_search',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_trace_original_source',
    ], makeIo(projectRoot).io);

    const readFreshState = (): RunState => manager.readState();
    const firstExecution = (state: RunState): Record<string, unknown> =>
      ((((state.plan as Record<string, unknown>).steps as Record<string, unknown>[])[0]?.execution ?? {}) as Record<string, unknown>);

    const invalidSearchState = readFreshState();
    const invalidSearchExecution = firstExecution(invalidSearchState);
    const invalidSearchHints = (invalidSearchExecution.consumer_hints ?? {}) as Record<string, unknown>;
    invalidSearchExecution.consumer_hints = {
      ...invalidSearchHints,
      search_depth_contract: {
        ...(invalidSearchHints.search_depth_contract as Record<string, unknown>),
        pagination_required: false,
      },
    };
    expect(() => manager.saveState(invalidSearchState)).toThrow(/schema validation failed/);

    const invalidReadingState = readFreshState();
    const invalidReadingExecution = firstExecution(invalidReadingState);
    const invalidReadingHints = (invalidReadingExecution.consumer_hints ?? {}) as Record<string, unknown>;
    invalidReadingExecution.consumer_hints = {
      ...invalidReadingHints,
      reading_handoff_contract: {
        ...(invalidReadingHints.reading_handoff_contract as Record<string, unknown>),
        note_upgrade_required: false,
      },
    };
    expect(() => manager.saveState(invalidReadingState)).toThrow(/schema validation failed/);

    const truncatedPreferenceState = readFreshState();
    const truncatedPreferenceExecution = firstExecution(truncatedPreferenceState);
    const truncatedPreferenceHints = (truncatedPreferenceExecution.consumer_hints ?? {}) as Record<string, unknown>;
    truncatedPreferenceExecution.consumer_hints = {
      ...truncatedPreferenceHints,
      reading_handoff_contract: {
        ...(truncatedPreferenceHints.reading_handoff_contract as Record<string, unknown>),
        source_preference: ['arxiv_latex_source'],
      },
    };
    expect(() => manager.saveState(truncatedPreferenceState)).toThrow(/schema validation failed/);

    const invalidSaturationState = readFreshState();
    const invalidSaturationExecution = firstExecution(invalidSaturationState);
    const invalidSaturationHints = (invalidSaturationExecution.consumer_hints ?? {}) as Record<string, unknown>;
    invalidSaturationExecution.consumer_hints = {
      ...invalidSaturationHints,
      literature_saturation_contract: {
        ...(invalidSaturationHints.literature_saturation_contract as Record<string, unknown>),
        page_size_not_completion_threshold: false,
      },
    };
    expect(() => manager.saveState(invalidSaturationState)).toThrow(/schema validation failed/);
  });

  it('persists research brainstorm durable harness plans through workflow-plan', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'workflow-plan',
      '--recipe', 'research_brainstorm',
      '--run-id', 'RB-CLI-1',
      '--topic', 'cold atom response functions',
    ], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join('')) as {
      recipe_id: string;
      entry_tool: string;
      resolved_steps: Array<Record<string, unknown>>;
    };
    expect(payload).toMatchObject({
      recipe_id: 'research_brainstorm',
      entry_tool: 'literature_workflows.resolve',
    });
    expect(payload.resolved_steps.map(step => step.id)).toEqual([
      'open_brainstorm_context',
      'capture_candidate_angles',
      'screen_and_rank_angles',
      'converge_single_recommendation',
      'emit_next_contract',
    ]);
    expect(payload.resolved_steps.map(step => step.consumer_hints)).toMatchObject([
      { artifact: 'brainstorm_context' },
      { artifact: 'candidate_angles' },
      { artifact: 'screening_matrix' },
      { artifact: 'single_recommendation' },
      { artifact: 'next_contract' },
    ]);

    const persistedState = manager.readState();
    expect(persistedState).toMatchObject({
      run_id: 'RB-CLI-1',
      workflow_id: 'research_brainstorm',
      run_status: 'idle',
      plan_md_path: '.nullius/plan.md',
      plan: {
        plan_id: 'RB-CLI-1:research_brainstorm',
        workflow_id: 'research_brainstorm',
        current_step_id: 'open_brainstorm_context',
      },
    });
    const persistedSteps = ((persistedState.plan as Record<string, unknown>).steps ?? []) as Record<string, unknown>[];
    expect(persistedSteps).toHaveLength(5);
    expect(persistedSteps[0]).toMatchObject({
      step_id: 'open_brainstorm_context',
      expected_outputs: ['brainstorm_context'],
      task: {
        task_id: 'open_brainstorm_context',
        task_kind: 'finding',
        task_intent: 'workflow_step.open_brainstorm_context',
        expected_artifacts: ['brainstorm_context'],
      },
      execution: {
        action: null,
        tool: 'research_brainstorm.open_context',
        provider: null,
        params: {
          topic: 'cold atom response functions',
          run_id: 'RB-CLI-1',
          execution_contract: {
            mode: 'planning_only',
            built_in_runtime: false,
          },
        },
      },
    });
    expect(persistedSteps[4]).toMatchObject({
      step_id: 'emit_next_contract',
      expected_outputs: ['next_contract'],
      task: {
        task_kind: 'draft_update',
        expected_artifacts: ['next_contract'],
        depends_on_task_ids: ['converge_single_recommendation'],
      },
      execution: {
        tool: 'research_brainstorm.emit_next_contract',
        depends_on: ['converge_single_recommendation'],
        params: {
          execution_contract: {
            mode: 'planning_only',
            built_in_runtime: false,
          },
          artifact_contract: {
            artifact: 'next_contract',
            suggested_next_recipe: [
              'literature_landscape',
              'literature_gap_analysis',
            ],
            recommended_lane: 'operator_approved_followup',
            lane_type: 'workflow_recipe_handoff',
            research_question: 'cold atom response functions',
            approval_required: true,
          },
        },
      },
    });

    const planMd = fs.readFileSync(path.join(projectRoot, '.nullius', 'plan.md'), 'utf-8');
    expect(planMd).toContain('SSOT: `.nullius/state.json#/plan`');
    expect(planMd).toContain('open_brainstorm_context');
    expect(planMd).toContain('emit_next_contract');
    expect(planMd).toContain('execution_tool: research_brainstorm.emit_next_contract');
    expect(planMd).toContain('task_expected_artifacts:');
    expect(planMd).toContain('next_contract');

    const statusIo = makeIo(projectRoot);
    const statusCode = await runCli(['status', '--json'], statusIo.io);

    expect(statusCode).toBe(0);
    expect(JSON.parse(statusIo.stdout.join(''))).toMatchObject({
      run_id: 'RB-CLI-1',
      workflow_id: 'research_brainstorm',
      plan_view: {
        plan_current_step_id: 'open_brainstorm_context',
        step_count: 5,
      },
      recovery_context: {
        plan_focus: {
          step_id: 'open_brainstorm_context',
          status: 'pending',
          source: 'state.plan',
        },
      },
    });
  });

  it('persists literature gap analysis plans through the canonical nullius front door', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'workflow-plan',
      '--recipe', 'literature_gap_analysis',
      '--phase', 'analyze',
      '--run-id', 'M-LIT-GAP-1',
      '--topic', 'bootstrap amplitudes',
      '--analysis-seed', '1234',
      '--recid', '1234',
      '--recid', '5678',
      '--available-tool', 'inspire_search',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_find_connections',
    ], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join('')) as {
      recipe_id: string;
      phase?: string;
      entry_tool: string;
      resolved_steps: Array<Record<string, unknown>>;
    };
    expect(payload).toMatchObject({
      recipe_id: 'literature_gap_analysis',
      phase: 'analyze',
      entry_tool: 'literature_workflows.resolve',
    });
    expect(payload.resolved_steps).toHaveLength(3);
    expect(payload.resolved_steps[0]).toMatchObject({
      id: 'topic_scan',
      provider: 'inspire',
      tool: 'inspire_topic_analysis',
    });
    expect(payload.resolved_steps[2]).toMatchObject({
      id: 'connection_scan',
      provider: 'inspire',
      tool: 'inspire_find_connections',
    });
    const persistedState = manager.readState();
    expect(persistedState).toMatchObject({
      run_id: 'M-LIT-GAP-1',
      workflow_id: 'literature_gap_analysis',
      run_status: 'idle',
      plan_md_path: '.nullius/plan.md',
      plan: {
        plan_id: 'M-LIT-GAP-1:literature_gap_analysis',
      },
    });
    const persistedSteps = ((persistedState.plan as Record<string, unknown>).steps ?? []) as Record<string, unknown>[];
    expect(persistedSteps[0]).toMatchObject({
      step_id: 'topic_scan',
      task: {
        task_id: 'topic_scan',
        task_kind: 'literature',
        task_intent: 'analyze.topic_evolution',
        title: 'Topic Scan',
        description: 'Collect topic chronology and records for the host to interpret',
        depends_on_task_ids: [],
        required_capabilities: ['analysis.topic_evolution'],
        expected_artifacts: ['topic_analysis'],
        preconditions: [],
      },
      execution: {
        action: 'analyze.topic_evolution',
        tool: 'inspire_topic_analysis',
        provider: 'inspire',
      },
    });
    expect(persistedSteps[1]).toMatchObject({
      step_id: 'citation_network',
      task: {
        task_kind: 'finding',
        depends_on_task_ids: ['topic_scan'],
      },
      execution: {
        provider: 'inspire',
        tool: 'inspire_network_analysis',
        depends_on: ['topic_scan'],
      },
    });
    expect(persistedSteps[2]).toMatchObject({
      step_id: 'connection_scan',
      task: {
        task_kind: 'finding',
      },
    });
    const planMd = fs.readFileSync(path.join(projectRoot, '.nullius', 'plan.md'), 'utf-8');
    expect(planMd).toContain('topic_scan');
    expect(planMd).toContain('connection_scan');
    expect(planMd).toContain('execution_tool: inspire_topic_analysis');
  });

  it('persists literature gap analysis plans even when connection_scan starts from an empty recid set', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'workflow-plan',
      '--recipe', 'literature_gap_analysis',
      '--phase', 'analyze',
      '--run-id', 'M-LIT-GAP-EMPTY-1',
      '--topic', 'bootstrap amplitudes',
      '--analysis-seed', '1234',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_find_connections',
    ], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join('')) as {
      recipe_id: string;
      phase?: string;
      resolved_steps: Array<Record<string, unknown>>;
    };
    expect(payload).toMatchObject({
      recipe_id: 'literature_gap_analysis',
      phase: 'analyze',
    });
    expect(payload.resolved_steps[2]).toMatchObject({
      id: 'connection_scan',
      params: {
        recids: [],
      },
    });

    const persistedSteps = (((manager.readState().plan as Record<string, unknown>).steps) ?? []) as Record<string, unknown>[];
    expect(persistedSteps[2]).toMatchObject({
      step_id: 'connection_scan',
      execution: {
        tool: 'inspire_find_connections',
        params: {
          recids: [],
        },
      },
    });
  });

  it('keeps task_intent provider-neutral when a recipe step has no explicit action', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'workflow-plan',
      '--recipe', 'research_brainstorm',
      '--run-id', 'M-BRAIN-2',
      '--topic', 'cold atom response functions',
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      recipe_id: 'research_brainstorm',
    });
    const persistedSteps = (((manager.readState().plan as Record<string, unknown>).steps) ?? []) as Record<string, unknown>[];
    expect(persistedSteps[0]).toMatchObject({
      step_id: 'open_brainstorm_context',
      task: {
        task_id: 'open_brainstorm_context',
        task_kind: 'finding',
        task_intent: 'workflow_step.open_brainstorm_context',
        preconditions: [],
      },
      execution: {
        action: null,
        tool: 'research_brainstorm.open_context',
      },
    });
    expect(persistedSteps[2]).toMatchObject({
      step_id: 'screen_and_rank_angles',
      task: {
        task_kind: 'review',
      },
    });
  });

  it('keeps landscape provenance and network task kinds sourced from recipe authority', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'workflow-plan',
      '--recipe', 'literature_landscape',
      '--phase', 'prework',
      '--run-id', 'M-LIT-2',
      '--query', 'bootstrap amplitudes',
      '--topic', 'bootstrap amplitudes',
      '--seed-recid', '1234',
      '--preferred-provider', 'openalex',
      '--available-tool', 'openalex_search',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_trace_original_source',
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      recipe_id: 'literature_landscape',
      phase: 'prework',
    });
    const persistedSteps = (((manager.readState().plan as Record<string, unknown>).steps) ?? []) as Record<string, unknown>[];
    expect(persistedSteps[2]).toMatchObject({
      step_id: 'citation_network',
      task: {
        task_kind: 'finding',
      },
    });
    expect(persistedSteps[3]).toMatchObject({
      step_id: 'source_trace',
      task: {
        task_kind: 'evidence_search',
      },
    });
  });

  it('fails closed when workflow-plan targets an uninitialized project root', async () => {
    const projectRoot = makeTempProjectRoot();
    const { io } = makeIo(projectRoot);

    await expect(runCli([
      'workflow-plan',
      '--recipe', 'literature_landscape',
      '--query', 'bootstrap amplitudes',
    ], io)).rejects.toThrow(`project root is not initialized: ${projectRoot}; run nullius init first`);
  });

  it('rejects workflow-plan replacement while a run is active', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'M-ACTIVE-1';
    state.workflow_id = 'ingest';
    state.run_status = 'running';
    manager.saveState(state);
    const { io } = makeIo(projectRoot);

    await expect(runCli([
      'workflow-plan',
      '--recipe', 'literature_landscape',
      '--query', 'bootstrap amplitudes',
    ], io)).rejects.toThrow('cannot replace workflow plan while run_status=running; finish or reset the current run first');
  });

  it('derives a stable planning-placeholder run_id when --run-id is omitted', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'workflow-plan',
      '--recipe', 'literature_landscape',
      '--phase', 'prework',
      '--query', 'bootstrap amplitudes',
      '--topic', 'bootstrap amplitudes',
      '--seed-recid', '1234',
      '--preferred-provider', 'openalex',
      '--available-tool', 'openalex_search',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_trace_original_source',
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      recipe_id: 'literature_landscape',
      phase: 'prework',
    });
    expect(manager.readState()).toMatchObject({
      run_id: 'literature_landscape-prework',
      plan: {
        plan_id: 'literature_landscape-prework:literature_landscape',
      },
    });
  });

  it('rejects unsafe workflow-plan run_id values before persistence', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const { io } = makeIo(projectRoot);

    await expect(runCli([
      'workflow-plan',
      '--recipe', 'research_brainstorm',
      '--run-id', '../bad',
      '--topic', 'bootstrap amplitudes',
    ], io)).rejects.toThrow('workflow-plan run_id must be a simple identifier, got: ../bad');
  });

  it('shows JSON status for the nearest project root', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M1';
    state.workflow_id = 'ingest';
    manager.saveState(state);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      run_id: 'M1',
      run_status: 'idle',
      workflow_id: 'ingest',
    });
  });

  it('rebuilds plan view from state when derived plan.md is missing without faking current_step', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-PLAN-1';
    state.workflow_id = 'review_cycle';
    state.run_status = 'idle';
    state.current_step = null;
    state.plan = {
      schema_version: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      plan_id: 'M-PLAN-1:review_cycle',
      run_id: 'M-PLAN-1',
      workflow_id: 'review_cycle',
      current_step_id: 'export_project',
      steps: [
        {
          step_id: 'citation_network',
          description: 'Citation network',
          status: 'completed',
          expected_approvals: [],
          expected_outputs: ['network_analysis'],
          recovery_notes: '',
        },
        {
          step_id: 'export_project',
          description: 'Export project',
          status: 'pending',
          expected_approvals: [],
          expected_outputs: ['research_pack'],
          recovery_notes: '',
        },
      ],
    };
    manager.saveState(state);
    fs.unlinkSync(path.join(projectRoot, '.nullius', 'plan.md'));

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join(''));
    expect(payload).toMatchObject({
      run_id: 'M-PLAN-1',
      current_step: null,
      resume_context: {
        status_command: 'nullius status --json',
        current_run_id: 'M-PLAN-1',
        run_status: 'idle',
        human_status_entry: 'research_plan.md#Current Status',
        recommended_files: [],
      },
      plan_view: {
        plan_current_step_id: 'export_project',
        step_count: 2,
      },
      plan_view_warning: {
        code: 'PLAN_VIEW_REBUILT_FROM_STATE',
      },
      recovery_context: {
        status_commands: {
          canonical: 'nullius status --json',
          project_local_fallback: null,
        },
        human_status_entry: 'research_plan.md#Current Status',
        current_run: {
          run_id: 'M-PLAN-1',
          run_status: 'idle',
          source: 'state',
        },
        plan_focus: {
          step_id: 'export_project',
          status: 'pending',
          source: 'state.plan',
        },
      },
    });
    expect(payload.recovery_context.recommended_files).not.toContain('research_notebook.md');
    expect(payload.resume_context.recommended_files).not.toContain('research_notebook.md');
  });

  it('reconstructs recovery_context from legacy state, plan.md, and ledger.jsonl without changing resume_context', async () => {
    const projectRoot = makeTempProjectRoot();
    fs.mkdirSync(path.join(projectRoot, '.nullius'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.nullius', 'state.json'),
      JSON.stringify({
        schema_version: 1,
        run_id: 'M-LEGACY-1',
        workflow_id: 'legacy_review',
        current_step: null,
        notes: 'legacy reconnect note',
      }, null, 2) + '\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectRoot, '.nullius', 'plan.md'),
      [
        '# Plan (derived view)',
        '',
        '- Run: M-LEGACY-1',
        '- Workflow: legacy_review',
        '',
        'SSOT: `.nullius/state.json#/plan`',
        '',
        '## Steps',
        '',
        '1. [completed] gather_sources — Gather sources',
        '   - expected_approvals: -',
        '2. [pending] export_project — Export project',
        '   - expected_approvals: -',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectRoot, '.nullius', 'ledger.jsonl'),
      [
        JSON.stringify({
          ts: '2026-04-15T00:00:00Z',
          event_type: 'initialized',
          run_id: 'M-LEGACY-1',
          workflow_id: 'legacy_review',
          details: {},
        }),
        JSON.stringify({
          ts: '2026-04-15T00:05:00Z',
          event_type: 'run_started',
          run_id: 'M-LEGACY-1',
          workflow_id: 'legacy_review',
          details: {},
        }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join(''));
    expect(payload.resume_context).toMatchObject({
      status_command: 'nullius status --json',
      current_run_id: 'M-LEGACY-1',
    });
    expect(payload.recovery_context).toMatchObject({
      status_commands: {
        canonical: 'nullius status --json',
        project_local_fallback: null,
      },
      control_files: {
        state_json: { path: '.nullius/state.json', exists: true },
        plan_md: { path: '.nullius/plan.md', exists: true },
        ledger_jsonl: { path: '.nullius/ledger.jsonl', exists: true },
        project_local_launcher: { path: '.nullius/bin/nullius', exists: false },
      },
      current_run: {
        run_id: 'M-LEGACY-1',
        workflow_id: 'legacy_review',
        run_status: 'running',
        notes: 'legacy reconnect note',
        source: 'state+ledger',
      },
      plan_focus: {
        step_id: 'export_project',
        status: 'pending',
        description: 'Export project',
        source: 'plan.md',
      },
      latest_ledger_event: {
        event_type: 'run_started',
        timestamp_utc: '2026-04-15T00:05:00Z',
        derived_run_status: 'running',
        run_id: 'M-LEGACY-1',
      },
    });
    expect(payload.recovery_context.derivation_warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'RECOVERY_RUN_STATUS_FROM_LEDGER' }),
      expect.objectContaining({ code: 'RECOVERY_PLAN_FOCUS_FROM_PLAN_MD' }),
    ]));
  });

  it('shows current_run_workflow_outputs in JSON status when bounded workflow results already exist', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-OUT-1';
    state.workflow_id = 'literature_gap_analysis';
    state.run_status = 'completed';
    state.workflow_outputs = {
      topic_analysis: {
        run_id: state.run_id, workflow_id: state.workflow_id,
        step_id: 'topic_scan',
        tool: 'inspire_topic_analysis',
        runtime_status: 'completed',
        artifact_uri: 'provider://records/M-OUT-1/artifact/topic_analysis.json',
        additional_artifact_uris: [],
        summary_text: 'Topic timeline completed successfully.',
        reason_code: null,
        recoverable: false,
        payload: { topic: 'bootstrap amplitudes' },
        payload_truncated: false,
      },
      connection_scan: {
        run_id: state.run_id, workflow_id: state.workflow_id,
        step_id: 'connection_scan',
        tool: 'inspire_find_connections',
        runtime_status: 'skipped' as never,
        artifact_uri: 'orch://runs/M-OUT-1/artifact/workflow_steps/connection_scan.json',
        additional_artifact_uris: [],
        summary_text: 'skipped because no_input_recids',
        reason_code: 'no_input_recids',
        recoverable: true,
        payload: { status: 'skipped', reason: 'no_input_recids' },
        payload_truncated: false,
      },
    } as any;
    manager.saveState(state);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      current_run_workflow_outputs: {
        topic_analysis: {
          status: 'completed',
          artifact_uri: 'provider://records/M-OUT-1/artifact/topic_analysis.json',
          summary: 'Topic timeline completed successfully.',
        },
        connection_scan: {
          status: 'skipped',
          artifact_uri: 'orch://runs/M-OUT-1/artifact/workflow_steps/connection_scan.json',
          summary: 'skipped because no_input_recids',
          reason_code: 'no_input_recids',
          recoverable: true,
        },
      },
      current_run_workflow_outputs_source: 'state',
      resume_context: {
        status_command: 'nullius status --json',
        current_run_id: 'M-OUT-1',
        run_status: 'completed',
        curated_workflow_output_keys: ['topic_analysis', 'network_analysis', 'connection_scan'],
        workflow_output_keys: expect.arrayContaining(['topic_analysis', 'connection_scan']),
      },
      recovery_context: {
        current_run: {
          run_id: 'M-OUT-1',
          run_status: 'completed',
          source: 'state',
        },
      },
    });
  });

  it('rebuilds current_run_workflow_outputs from legacy workflow projection when durable state is empty', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-LEGACY-1';
    state.workflow_id = 'literature_gap_analysis';
    state.run_status = 'completed';
    state.plan = {
      schema_version: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      plan_id: 'M-LEGACY-1:literature_gap_analysis',
      run_id: 'M-LEGACY-1',
      workflow_id: 'literature_gap_analysis',
      steps: [
        {
          step_id: 'topic_scan',
          description: 'Topic analysis',
          status: 'completed',
          expected_approvals: [],
          expected_outputs: ['topic_analysis'],
          recovery_notes: '',
          execution: {
            tool: 'inspire_topic_analysis',
            depends_on: [],
            params: {},
            required_capabilities: [],
            consumer_hints: { artifact: 'topic_analysis' },
          },
        },
        {
          step_id: 'connection_scan',
          description: 'Connection scan',
          status: 'skipped',
          expected_approvals: [],
          expected_outputs: ['connection_scan'],
          recovery_notes: '',
          execution: {
            tool: 'inspire_find_connections',
            depends_on: [],
            params: {},
            required_capabilities: [],
            consumer_hints: { artifact: 'connection_scan' },
          },
        },
        {
          step_id: 'emit_next_contract',
          description: 'Emit next research contract',
          status: 'completed',
          expected_approvals: [],
          expected_outputs: ['next_contract'],
          recovery_notes: '',
          execution: {
            tool: 'research_brainstorm.emit_next_contract',
            depends_on: [],
            params: {},
            required_capabilities: [],
            consumer_hints: { artifact: 'next_contract' },
          },
        },
      ],
      notes: '',
    } as Record<string, unknown>;
    state.workflow_outputs = {};
    manager.saveState(state);

    manager.appendLedger('workflow_step_completed', {
      run_id: 'M-LEGACY-1',
      workflow_id: 'literature_gap_analysis',
      step_id: 'topic_scan',
      details: {
        artifact_key: 'topic_analysis',
        artifact_uri: 'orch://runs/M-LEGACY-1/artifact/topic_analysis.json',
        runtime_status: 'completed',
        next_step_id: null,
      },
    });
    manager.appendLedger('workflow_step_skipped', {
      run_id: 'M-LEGACY-1',
      workflow_id: 'literature_gap_analysis',
      step_id: 'connection_scan',
      details: {
        artifact_key: 'connection_scan',
        artifact_uri: 'orch://runs/M-LEGACY-1/artifact/workflow_steps/connection_scan.json',
        error: 'skipped because no_input_recids',
        reason_code: 'no_input_recids',
        recoverable: true,
        next_step_id: null,
      },
    });
    manager.appendLedger('workflow_step_completed', {
      run_id: 'M-LEGACY-1',
      workflow_id: 'literature_gap_analysis',
      step_id: 'emit_next_contract',
      details: {
        artifact_key: 'next_contract',
        artifact_uri: 'orch://runs/M-LEGACY-1/artifact/workflow_steps/emit_next_contract.json',
        runtime_status: 'completed',
        next_step_id: null,
      },
    });

    fs.mkdirSync(path.join(projectRoot, 'artifacts', 'runs', 'M-LEGACY-1', 'workflow_steps'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, 'artifacts', 'runs', 'M-LEGACY-1', 'workflow_steps', 'connection_scan.json'),
      JSON.stringify({
        status: 'skipped',
        reason: 'no_input_recids',
        summary: 'No recids were available, so connection analysis was skipped.',
      }, null, 2),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projectRoot, 'artifacts', 'runs', 'M-LEGACY-1', 'workflow_steps', 'emit_next_contract.json'),
      JSON.stringify({
        status: 'completed',
        summary: 'Recommended next lane emitted for source-first reading.',
        payload: {
          recommended_lane: 'source_first_reading_notes',
          approval_required: true,
        },
      }, null, 2),
      'utf-8',
    );

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    const statusPayload = JSON.parse(stdout.join('')) as Record<string, unknown>;
    expect(Object.keys(statusPayload.current_run_workflow_outputs as Record<string, unknown>)).toEqual([
      'topic_analysis',
      'connection_scan',
      'next_contract',
    ]);
    expect(statusPayload).toMatchObject({
      current_run_workflow_outputs_source: 'legacy_workflow_projection',
      current_run_workflow_outputs: {
        topic_analysis: {
          status: 'completed',
        },
        connection_scan: {
          status: 'skipped',
          artifact_uri: 'orch://runs/M-LEGACY-1/artifact/workflow_steps/connection_scan.json',
          reason_code: 'no_input_recids',
          recoverable: true,
        },
        next_contract: {
          status: 'completed',
          artifact_uri: 'orch://runs/M-LEGACY-1/artifact/workflow_steps/emit_next_contract.json',
          summary: 'Recommended next lane emitted for source-first reading.',
        },
      },
      legacy_workflow_projection: {
        run_id: 'M-LEGACY-1',
        outputs: {
          connection_scan: {
            reason_code: 'no_input_recids',
            recoverable: true,
          },
          next_contract: {
            artifact_uri: 'orch://runs/M-LEGACY-1/artifact/workflow_steps/emit_next_contract.json',
          },
        },
      },
      resume_context: {
        workflow_output_keys: expect.arrayContaining(['topic_analysis', 'connection_scan', 'next_contract']),
      },
    });

    const exportView = await handleOrchRunExport({
      project_root: projectRoot,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;
    expect(exportView).toMatchObject({
      exported: true,
      current_run_workflow_outputs_source: 'legacy_workflow_projection',
      current_run_workflow_outputs: {
        connection_scan: {
          reason_code: 'no_input_recids',
          recoverable: true,
        },
        next_contract: {
          artifact_uri: 'orch://runs/M-LEGACY-1/artifact/workflow_steps/emit_next_contract.json',
        },
      },
      legacy_workflow_projection: {
        run_id: 'M-LEGACY-1',
      },
    });
  });

  it('fails closed when summary export has no substantive payload', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-EMPTY-EXPORT';
    state.workflow_id = 'review_cycle';
    state.run_status = 'idle';
    manager.saveState(state);

    const exportView = await handleOrchRunExport({
      project_root: projectRoot,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;

    expect(exportView).toMatchObject({
      exported: false,
      error: {
        code: 'EXPORT_PAYLOAD_UNAVAILABLE',
      },
    });
  });

  it('reports structured legacy workflow projection errors when a fallback artifact is malformed', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-LEGACY-BAD';
    state.workflow_id = 'literature_gap_analysis';
    state.run_status = 'completed';
    state.workflow_outputs = {};
    manager.saveState(state);

    manager.appendLedger('workflow_step_skipped', {
      run_id: 'M-LEGACY-BAD',
      workflow_id: 'literature_gap_analysis',
      step_id: 'connection_scan',
      details: {
        artifact_key: 'connection_scan',
        artifact_uri: 'orch://runs/M-LEGACY-BAD/artifact/workflow_steps/connection_scan.json',
        error: 'skipped because no_input_recids',
      },
    });

    fs.mkdirSync(path.join(projectRoot, 'artifacts', 'runs', 'M-LEGACY-BAD', 'workflow_steps'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, 'artifacts', 'runs', 'M-LEGACY-BAD', 'workflow_steps', 'connection_scan.json'),
      '{not-json',
      'utf-8',
    );

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      current_run_workflow_outputs: {
        connection_scan: {
          status: 'skipped',
        },
      },
      current_run_workflow_outputs_error: {
        code: 'LEGACY_WORKFLOW_PROJECTION_PARTIAL',
        output_errors: [
          {
            code: 'LEGACY_WORKFLOW_ARTIFACT_INVALID',
          },
        ],
      },
    });
  });

  it('includes research_notebook.md in recommended_files only when the notebook has substantive content', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-NOTE-1';
    state.run_status = 'idle';
    manager.saveState(state);

    fs.writeFileSync(
      path.join(projectRoot, 'research_notebook.md'),
      [
        '# research_notebook.md',
        '',
        'Project: Demo',
        'Last updated: 2026-04-16',
        '',
        '## Problem Statement',
        '',
        '- Why it matters:',
        '',
        '## Claims and Results',
        '',
        '- The bootstrap scan already falsified the small-coupling prior.',
        '',
      ].join('\n'),
      'utf-8',
    );

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join(''));
    expect(payload.resume_context.recommended_files).toContain('research_notebook.md');
    expect(payload.recovery_context.recommended_files).toContain('research_notebook.md');
  });

  it('keeps research_notebook.md out of recommended_files when only the scaffold notebook skeleton exists', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-NOTE-0';
    state.run_status = 'idle';
    manager.saveState(state);

    // Render the CURRENT scaffold template (the same file `nullius init`
    // consumes) instead of hardcoding a skeleton copy: a hardcoded fixture
    // silently keeps passing against a retired template while freshly
    // scaffolded projects misclassify.
    const templatePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../project-contracts/src/project_contracts/scaffold_templates/research_notebook.md',
    );
    const skeleton = fs.readFileSync(templatePath, 'utf-8')
      .replace('<PROJECT_NAME>', 'Demo')
      .replace('<YYYY-MM-DD>', '2026-04-16');
    fs.writeFileSync(path.join(projectRoot, 'research_notebook.md'), skeleton, 'utf-8');

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    const payload = JSON.parse(stdout.join(''));
    expect(payload.resume_context.recommended_files).not.toContain('research_notebook.md');
    expect(payload.recovery_context.recommended_files).not.toContain('research_notebook.md');
  });

  it('reports a clean project_surface_drift block for a canonical root without stale optional surfaces', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-CLEAN';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'clean',
        warning_count: 0,
        issues: [],
      },
      project_surface_drift_error: null,
    });
  });

  it('warns when a legacy .mcp.template.json exists without an active .mcp.json', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-MCP';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot);
    fs.writeFileSync(path.join(projectRoot, '.mcp.template.json'), '{\"mcpServers\":{}}\n', 'utf-8');

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'warning_only',
        warning_count: 1,
        issues: [
          {
            code: 'LEGACY_MCP_TEMPLATE_NO_ACTIVE_CONFIG',
            path: '.mcp.template.json',
          },
        ],
      },
    });
  });

  it('warns when a legacy root plan schema appears in a canonical project root', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-SCHEMA';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot);
    fs.mkdirSync(path.join(projectRoot, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'specs', 'plan.schema.json'), '{}\n', 'utf-8');

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'warning_only',
        warning_count: 1,
        issues: [
          {
            code: 'LEGACY_PLAN_SCHEMA_IN_CANONICAL_ROOT',
            path: 'specs/plan.schema.json',
          },
        ],
      },
    });
  });

  it('warns on missing optional host surfaces only while guidance still mentions them', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-HOST';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot, { includeOptionalHostMentions: true });

    const first = makeIo(projectRoot);
    const firstCode = await runCli(['status', '--json'], first.io);
    expect(firstCode).toBe(0);
    expect(JSON.parse(first.stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'warning_only',
        warning_count: 1,
        issues: [
          {
            code: 'OPTIONAL_HOST_SURFACE_MENTION_MISSING',
            evidence: {
              missing_paths: ['prompts/', 'team/', 'research_team_config.json'],
            },
          },
        ],
      },
    });

    fs.mkdirSync(path.join(projectRoot, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, 'team'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'research_team_config.json'), '{}\n', 'utf-8');

    const second = makeIo(projectRoot);
    const secondCode = await runCli(['status', '--json'], second.io);
    expect(secondCode).toBe(0);
    expect(JSON.parse(second.stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'clean',
        warning_count: 0,
        issues: [],
      },
    });
  });

  it('reports research_contract template residue as warning-only drift', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-CONTRACT';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot, { includeResearchContractResidue: true });
    fs.mkdirSync(path.join(projectRoot, 'team'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'research_team_config.json'), '{}\n', 'utf-8');

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'warning_only',
        warning_count: 1,
        issues: [
          {
            code: 'RESEARCH_CONTRACT_TEMPLATE_RESIDUE',
            path: 'research_contract.md',
          },
        ],
      },
    });
  });

  it('warns when research_plan Last updated predates dated progress evidence', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-PLAN-DATE';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot);
    fs.writeFileSync(
      path.join(projectRoot, 'research_plan.md'),
      [
        '# research_plan.md',
        '',
        'Last updated: 2026-06-04',
        '',
        '## Current Status',
        '',
        '| Field | Current value |',
        '|---|---|',
        '| Current phase | M1 |',
        '',
        '## Progress log',
        '',
        '- 2026-06-05: Completed the first checked refit.',
        '',
      ].join('\n'),
      'utf-8',
    );

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'warning_only',
        warning_count: 1,
        issues: [
          {
            code: 'RESEARCH_PLAN_LAST_UPDATED_STALE',
            path: 'research_plan.md',
            evidence: {
              last_updated: '2026-06-04',
              latest_observed_date: '2026-06-05',
              latest_progress_log_date: '2026-06-05',
            },
          },
        ],
      },
    });
  });

  it('warns when artifact run directories have outputs but no recovery manifest', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-DRIFT-RUN-MANIFEST';
    state.run_status = 'idle';
    manager.saveState(state);
    writeProjectSurfaceGuidanceFiles(projectRoot);
    const missingManifestDir = path.join(projectRoot, 'artifacts', 'runs', '20260605-m3-refit-fixed-r1');
    const healthyDir = path.join(projectRoot, 'artifacts', 'runs', '20260606-m4-verified-r1');
    fs.mkdirSync(missingManifestDir, { recursive: true });
    fs.mkdirSync(healthyDir, { recursive: true });
    fs.writeFileSync(path.join(missingManifestDir, 'final_table.txt'), 'chi2/dof = 2.19\n', 'utf-8');
    fs.writeFileSync(path.join(healthyDir, 'summary.json'), '{}\n', 'utf-8');

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      project_surface_drift: {
        status: 'warning_only',
        warning_count: 1,
        issues: [
          {
            code: 'ARTIFACT_RUNS_MISSING_RECOVERY_MANIFEST',
            path: 'artifacts/runs',
            evidence: {
              missing_count: 1,
              sample_run_ids: ['20260605-m3-refit-fixed-r1'],
            },
          },
        ],
      },
    });
  });

  it('reports current_run_workflow_outputs_error when a curated workflow output is malformed', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-BAD-1';
    state.run_status = 'running';
    state.workflow_outputs = {
      topic_analysis: {
        step_id: 'topic_scan',
        tool: 'inspire_topic_analysis',
        artifact_uri: 'provider://records/M-BAD-1/artifact/topic_analysis.json',
        summary_text: 'missing runtime status',
      },
    } as any;
    manager.saveState(state);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      current_run_workflow_outputs: null,
      current_run_workflow_outputs_error: {
        code: 'CURRENT_RUN_WORKFLOW_OUTPUTS_PARTIAL',
        curated_output_keys: ['topic_analysis', 'network_analysis', 'connection_scan'],
        output_errors: [
          {
            code: 'WORKFLOW_OUTPUT_INVALID',
            output_key: 'topic_analysis',
          },
        ],
      },
    });
  });

  it('falls back to legacy workflow projection when curated durable outputs are malformed but legacy evidence exists', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-BAD-LEGACY-1';
    state.workflow_id = 'literature_gap_analysis';
    state.run_status = 'completed';
    state.workflow_outputs = {
      connection_scan: {
        step_id: 'connection_scan',
        tool: 'inspire_find_connections',
        artifact_uri: 'orch://runs/M-BAD-LEGACY-1/artifact/workflow_steps/connection_scan.json',
        summary_text: 'missing runtime status',
      },
    } as any;
    manager.saveState(state);

    manager.appendLedger('workflow_step_skipped', {
      run_id: 'M-BAD-LEGACY-1',
      workflow_id: 'literature_gap_analysis',
      step_id: 'connection_scan',
      details: {
        artifact_key: 'connection_scan',
        artifact_uri: 'orch://runs/M-BAD-LEGACY-1/artifact/workflow_steps/connection_scan.json',
        error: 'skipped because no_input_recids',
        reason_code: 'no_input_recids',
        recoverable: true,
      },
    });

    fs.mkdirSync(path.join(projectRoot, 'artifacts', 'runs', 'M-BAD-LEGACY-1', 'workflow_steps'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, 'artifacts', 'runs', 'M-BAD-LEGACY-1', 'workflow_steps', 'connection_scan.json'),
      JSON.stringify({
        status: 'skipped',
        reason: 'no_input_recids',
        summary: 'No recids were available, so connection analysis was skipped.',
      }, null, 2),
      'utf-8',
    );

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status', '--json'], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      current_run_workflow_outputs_source: 'legacy_workflow_projection',
      current_run_workflow_outputs: {
        connection_scan: {
          status: 'skipped',
          reason_code: 'no_input_recids',
          recoverable: true,
        },
      },
      current_run_workflow_outputs_error: {
        code: 'CURRENT_RUN_WORKFLOW_OUTPUTS_PARTIAL',
        fallback_source: 'legacy_workflow_projection',
        output_errors: [
          {
            code: 'WORKFLOW_OUTPUT_INVALID',
            output_key: 'connection_scan',
          },
        ],
      },
    });
  });

  it('reports an unbound summary as invalid while retaining the rest of the compact status digest', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState() as RunState;
    state.run_id = 'M-CURRENT';
    state.workflow_id = 'computation';
    state.run_status = 'running';
    manager.saveState(state);

    manager.appendLedger('approval_approved', {
      run_id: 'M-FINAL',
      details: { category: 'A5' },
    });
    fs.mkdirSync(path.join(projectRoot, 'artifacts', 'runs', 'M-FINAL'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, 'artifacts', 'runs', 'M-FINAL', 'final_conclusions_v1.json'),
      JSON.stringify({
        approval_id: 'A5-0001',
        summary: 'A5 final conclusions were approved for M-FINAL',
        created_at: '2026-04-15T00:00:00Z',
      }, null, 2) + '\n',
      'utf-8',
    );

    manager.appendLedger('status_failed', {
      run_id: 'M-REPAIR',
      details: {},
    });
    fs.mkdirSync(path.join(projectRoot, 'artifacts', 'runs', 'M-REPAIR'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, 'artifacts', 'runs', 'M-REPAIR', 'mutation_proposal_repair_v1.json'),
      JSON.stringify({
        schema_version: 1,
        proposal_id: 'mp-repair-1',
        mutation_type: 'repair',
        gene_id: 'gene:repair:test',
        gate_level: 'A1',
        status: 'proposed',
        run_id: 'M-REPAIR',
        signals: ['boundary:compute_result', 'execution_status:failed'],
        created_at: '2026-04-15T00:00:01Z',
      }, null, 2) + '\n',
      'utf-8',
    );

    manager.appendLedger('run_started', {
      run_id: 'M-TEAM',
      workflow_id: 'computation',
      details: { source: 'status-text-test' },
    });
    const teamState = createTeamExecutionState({
      workspace_id: 'ws-M-TEAM',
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
    }, 'M-TEAM');
    teamState.delegate_assignments[0]!.status = 'running';
    new TeamExecutionStateManager(projectRoot).save(teamState);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli(['status'], io);

    expect(code).toBe(0);
    const text = stdout.join('');
    expect(text).toContain('recent_digest:');
    expect(text).toContain('PROJECT_RECENT_DIGEST_PARTIAL');
    expect(text).toContain('FINAL_CONCLUSIONS_INVALID');
    expect(text).not.toContain('latest_final_conclusions:');
    expect(text).not.toContain('A5 final conclusions were approved for M-FINAL');
    expect(text).toContain('latest_repair_proposal: M-REPAIR');
    expect(text).toContain('active_team_run: M-TEAM status=running');
  });

  it('approves a pending gate without requiring the operator to pass a SHA', async () => {
    const { approvalId, projectRoot } = makeAwaitingApprovalState();
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli(['approve', approvalId, '--note', 'ship it'], io);

    expect(code).toBe(0);
    expect(stdout.join('')).toContain(`approved: ${approvalId}`);
    const state = new StateManager(projectRoot).readState();
    expect(state.run_status).toBe('running');
    expect(state.pending_approval).toBeNull();
    expect(state.approval_history).toHaveLength(1);
  });

  it('integrity-record writes a receipt and approve then succeeds with verify=on (P3-A followup-4)', async () => {
    // Default NODE_ENV=test skips integrity verify so the existing approval
    // suite stays green; this regression test forces verify=on to exercise
    // the new fail-closed code path.
    const prior = process.env.NULLIUS_INTEGRITY_VERIFY;
    process.env.NULLIUS_INTEGRITY_VERIFY = 'on';
    try {
      const { approvalId, projectRoot } = makeAwaitingApprovalState();

      // Step 1: without a receipt, approve must fail closed with the new
      // INTEGRITY_RECEIPT_REQUIRED code (surfaced as a thrown error from the
      // shared handler since the CLI lifecycle re-throws).
      const noReceiptIo = makeIo(projectRoot);
      await expect(
        runCli(['approve', approvalId, '--note', 'ship it'], noReceiptIo.io),
      ).rejects.toThrow(/integrity receipt/i);

      // Step 2: record the receipt via the new CLI verb. The CLI lives in
      // the same orchestrator package and writes via the shared primitive,
      // so this exercises the full end-to-end path the agent would take.
      const recordIo = makeIo(projectRoot);
      const recordCode = await runCli([
        'integrity-record',
        '--approval-id', approvalId,
        '--modes', 'M2,M4',
        '--notes', 'A1 lit pool: openalex_search + arxiv_search cross-verified; inspire_literature graph traced',
        '--skip', 'M1:no code change,M5:no compute run,M6:no methodology change',
      ], recordIo.io);
      expect(recordCode).toBe(0);
      const recordOut = JSON.parse(recordIo.stdout.join(''));
      expect(recordOut.recorded).toBe(true);
      expect(recordOut.approval_id).toBe(approvalId);
      expect(recordOut.modes_checked).toEqual(['M2', 'M4']);
      expect(recordOut.modes_skipped).toEqual([
        { mode: 'M1', reason: 'no code change' },
        { mode: 'M5', reason: 'no compute run' },
        { mode: 'M6', reason: 'no methodology change' },
      ]);

      // Step 3: approve now succeeds because the receipt exists for this
      // approval_id.
      const approveIo = makeIo(projectRoot);
      const approveCode = await runCli(['approve', approvalId, '--note', 'ship it'], approveIo.io);
      expect(approveCode).toBe(0);
      expect(approveIo.stdout.join('')).toContain(`approved: ${approvalId}`);
      const state = new StateManager(projectRoot).readState();
      expect(state.run_status).toBe('running');
      expect(state.pending_approval).toBeNull();
      expect(state.approval_history).toHaveLength(1);
    } finally {
      if (prior === undefined) delete process.env.NULLIUS_INTEGRITY_VERIFY;
      else process.env.NULLIUS_INTEGRITY_VERIFY = prior;
    }
  });

  it('preserves pause/resume state-manager semantics on the canonical lifecycle surface', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'M-PAUSE-1';
    state.workflow_id = 'ingest';
    state.run_status = 'completed';
    manager.saveState(state);

    const pausedIo = makeIo(projectRoot);
    await expect(runCli(['pause', '--note', 'hold'], pausedIo.io)).resolves.toBe(0);
    const paused = manager.readState();
    expect(paused.run_status).toBe('paused');
    expect(paused.paused_from_status).toBe('completed');
    expect(fs.existsSync(path.join(projectRoot, '.pause'))).toBe(true);

    const resumeIo = makeIo(projectRoot);
    await expect(runCli(['resume', '--note', 'go'], resumeIo.io)).resolves.toBe(0);
    const resumed = manager.readState();
    expect(resumed.run_status).toBe('completed');
    expect(resumed.paused_from_status).toBeUndefined();
    expect(resumed.notes).toBe('go');
    expect(fs.existsSync(path.join(projectRoot, '.pause'))).toBe(false);
  });

  it('supports resume --force on terminal states', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'M-RESUME-FORCE';
    state.workflow_id = 'ingest';
    state.run_status = 'completed';
    manager.saveState(state);

    const { io } = makeIo(projectRoot);
    await expect(runCli(['resume'], io)).rejects.toThrow('cannot resume from status=completed');
    await expect(runCli(['resume', '--force', '--note', 'force resume'], io)).resolves.toBe(0);

    const resumed = manager.readState();
    expect(resumed.run_status).toBe('running');
    expect(resumed.notes).toBe('force resume');
  });

  it('fails closed when run workflow_id conflicts with the persisted workflow plan', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'M-RUN-1';
    state.workflow_id = 'literature_landscape';
    state.plan = {
      schema_version: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      plan_id: 'M-RUN-1:literature_landscape',
      run_id: 'M-RUN-1',
      workflow_id: 'literature_landscape',
      current_step_id: 'seed_search',
      steps: [],
      notes: '',
    };
    manager.saveState(state);
    const { io } = makeIo(projectRoot);
    await expect(
      runCli(['run', '--workflow-id', 'review_cycle', '--run-id', 'M-RUN-1'], io),
    ).rejects.toThrow('run workflow_id mismatch: state.workflow_id=literature_landscape but got review_cycle');
  });

  it('fails closed when run targets an uninitialized project root', async () => {
    const projectRoot = makeTempProjectRoot();
    const { io } = makeIo(projectRoot);
    await expect(
      runCli(['run', '--workflow-id', 'computation', '--run-id', 'M-RUN-UNINIT'], io),
    ).rejects.toThrow(`project root is not initialized: ${projectRoot}; run nullius init first`);
  });

  it('dry-runs the next persisted workflow-plan step through the canonical run front door', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    await runCli([
      'workflow-plan',
      '--recipe', 'literature_gap_analysis',
      '--run-id', 'M-REVIEW-DRY',
      '--query', 'bootstrap amplitudes',
      '--topic', 'bootstrap amplitudes',
      '--analysis-seed', '1234',
      '--recid', '1234',
      '--recid', '5678',
      '--available-tool', 'inspire_search',
      '--available-tool', 'inspire_topic_analysis',
      '--available-tool', 'inspire_network_analysis',
      '--available-tool', 'inspire_find_connections',
    ], makeIo(projectRoot).io);

    const { io, stdout } = makeIo(projectRoot);
    const code = await runCli([
      'run',
      '--workflow-id', 'literature_gap_analysis',
      '--run-id', 'M-REVIEW-DRY',
      '--dry-run',
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      status: 'dry_run',
      dry_run: true,
      workflow_id: 'literature_gap_analysis',
      next_step_id: 'seed_search',
      step: {
        step_id: 'seed_search',
        execution: {
          tool: 'inspire_search',
        },
      },
    });
  });

  it('requests A3 approval when computation run is unsatisfied', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const runId = 'M-RUN-A3';
    fs.writeFileSync(manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }) + '\n', 'utf-8'); // A3 is opt-in; enable it to exercise the gate
    const { runDir, manifestPath } = createComputationFixture(projectRoot, runId);
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      status: 'requires_approval',
      gate_id: 'A3',
      run_id: runId,
    });
    const state = manager.readState();
    expect(state.run_status).toBe('awaiting_approval');
    expect(state.pending_approval?.category).toBe('A3');
    expect(state.workflow_id).toBe('computation');
    expect(state.run_id).toBe(runId);
  });

  it('replays the same pending A3 approval when rerunning the active computation request', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const runId = 'M-RUN-A3-REPLAY';
    fs.writeFileSync(manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }) + '\n', 'utf-8'); // A3 is opt-in; enable it to exercise the gate
    const { runDir, manifestPath } = createComputationFixture(projectRoot, runId);
    const first = makeIo(projectRoot);

    const firstCode = await runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], first.io);

    expect(firstCode).toBe(0);
    const firstResult = JSON.parse(first.stdout.join(''));
    expect(firstResult).toMatchObject({
      status: 'requires_approval',
      gate_id: 'A3',
      run_id: runId,
    });

    const second = makeIo(projectRoot);
    const secondCode = await runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], second.io);

    expect(secondCode).toBe(0);
    const secondResult = JSON.parse(second.stdout.join(''));
    expect(secondResult).toMatchObject({
      status: 'requires_approval',
      gate_id: 'A3',
      run_id: runId,
      approval_id: firstResult.approval_id,
      packet_path: firstResult.packet_path,
      packet_json_path: firstResult.packet_json_path,
    });
    const state = manager.readState();
    expect(state.run_status).toBe('awaiting_approval');
    expect(state.pending_approval?.approval_id).toBe(firstResult.approval_id);
    expect(state.approval_seq.A3).toBe(1);
  });

  it('clears stale gate satisfaction before starting a fresh computation run', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    const stale = manager.readState();
    stale.run_id = 'M-OLD';
    stale.workflow_id = 'computation';
    stale.run_status = 'completed';
    stale.gate_satisfied.A3 = 'A3-OLD';
    stale.approval_history.push({
      ts: '2026-01-01T00:00:00Z',
      approval_id: 'A3-OLD',
      category: 'A3',
      decision: 'approved',
      note: 'stale',
    });
    manager.saveState(stale);
    const runId = 'M-RUN-RESET-A3';
    fs.writeFileSync(manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }) + '\n', 'utf-8'); // A3 is opt-in; enable it to exercise the gate
    const { runDir, manifestPath } = createComputationFixture(projectRoot, runId);
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      status: 'requires_approval',
      gate_id: 'A3',
      run_id: runId,
    });
    const state = manager.readState();
    expect(state.run_status).toBe('awaiting_approval');
    expect(state.gate_satisfied.A3).toBeUndefined();
    expect(state.approval_history).toHaveLength(0);
  });

  it('runs computation without approval when A3 (compute_runs) is opt-out by default', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    manager.saveState(manager.readState());
    const runId = 'M-RUN-A3-OFF';
    // No approval_policy.json -> compute_runs defaults off -> no A3 gate; compute proceeds.
    const { runDir, manifestPath } = createComputationFixture(projectRoot, runId);
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      status: 'completed',
      ok: true,
      run_id: runId,
    });
    const state2 = manager.readState();
    expect(state2.pending_approval).toBeNull();
    expect(state2.run_status).toBe('completed');
  });

  it('executes computation manifests only when A3 is satisfied for the active run', async () => {
    const projectRoot = makeTempProjectRoot();
    const manager = new StateManager(projectRoot);
    manager.ensureDirs();
    fs.writeFileSync(manager.policyPath, JSON.stringify({ require_approval_for: { compute_runs: true } }) + '\n', 'utf-8'); // A3 is opt-in; enable it to exercise the gate
    const runId = 'M-RUN-OK';
    const state = manager.readState();
    state.run_id = runId;
    state.workflow_id = 'computation';
    state.run_status = 'running';
    manager.saveState(state);
    const { runDir, manifestPath } = createComputationFixture(projectRoot, runId);
    const request = await executeComputationManifest({projectRoot,runId,runDir,manifestPath});
    if (request.status !== 'requires_approval') throw new Error('expected bound A3 request');
    await handleOrchRunApprove({project_root:projectRoot,approval_id:request.approval_id,approval_packet_sha256:request.approval_packet_sha256});
    const { io, stdout } = makeIo(projectRoot);

    const code = await runCli([
      'run',
      '--workflow-id', 'computation',
      '--run-id', runId,
      '--run-dir', runDir,
      '--manifest', manifestPath,
    ], io);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      status: 'completed',
      ok: true,
      run_id: runId,
    });
    expect(fs.existsSync(path.join(runDir, 'computation', 'outputs', 'ok.txt'))).toBe(true);
    expect(manager.readState()).toMatchObject({
      run_id: runId,
      workflow_id: 'computation',
      run_status: 'completed',
    });
  });
});

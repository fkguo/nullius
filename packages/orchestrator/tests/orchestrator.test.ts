import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  APPROVAL_GATE_IDS,
  APPROVAL_GATE_TO_POLICY_KEY,
  APPROVAL_REQUIRED_DEFAULTS,
} from '@nullius/shared';
import { StateManager } from '../src/index.js';
import type { RunState } from '../src/index.js';
import { handleOrchPolicyQuery, handleOrchRunExport } from '../src/orch-tools/control.js';
import { handleOrchRunCreate } from '../src/orch-tools/create-status-list.js';
import { buildRunStatusView, readApprovalsView, readRunListView } from '../src/orch-tools/run-read-model.js';
import { OrchRunApprovalsListSchema } from '../src/orch-tools/schemas.js';

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orch-test-'));
}

function writeState(repoRoot: string, state: RunState): void {
  const dir = path.join(repoRoot, '.nullius');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2));
}

function writePolicy(repoRoot: string, policy: Record<string, unknown>): void {
  const dir = path.join(repoRoot, '.nullius');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'approval_policy.json'), JSON.stringify(policy));
}

/** Minimal valid RunState for tests (Python SSOT shape). */
function approvalSequenceTemplate(): Record<string, number> {
  return Object.fromEntries(
    APPROVAL_GATE_IDS.map((gateId) => [gateId, 0] as const),
  ) as Record<string, number>;
}

function baseState(overrides?: Partial<RunState>): RunState {
  return {
    schema_version: 1,
    run_id: null,
    workflow_id: null,
    run_status: 'idle',
    current_step: null,
    plan: null,
    plan_md_path: null,
    checkpoints: { last_checkpoint_at: null, checkpoint_interval_seconds: 900 },
    pending_approval: null,
    approval_seq: approvalSequenceTemplate(),
    gate_satisfied: {},
    approval_history: [],
    artifacts: {},
    workflow_outputs: {},
    notes: '',
    ...overrides,
  };
}

function pinPendingPacket(root: string, state: RunState): void {
  const pending = state.pending_approval!;
  const dir = path.join('artifacts', 'runs', state.run_id!, 'approvals', pending.approval_id);
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  const bytes = JSON.stringify({ approval_id: pending.approval_id, run_id: state.run_id, gate_id: pending.category });
  fs.writeFileSync(path.join(root, dir, 'approval_packet_v1.json'), bytes);
  pending.packet_path = path.join(dir, 'packet.md');
  pending.packet_sha256 = createHash('sha256').update(bytes).digest('hex');
  if (state.run_status === 'awaiting_approval') new StateManager(root).saveState(state);
}

function writeProjectSurfaceFiles(
  repoRoot: string,
  options: {
    includeOptionalHostMentions?: boolean;
    includeResearchContractResidue?: boolean;
  } = {},
): void {
  const optionalHostText = options.includeOptionalHostMentions
    ? 'Use prompts/ and team/ only after wiring research_team_config.json for the host layer.'
    : 'Host-local support layers are optional and do not replace the project read order.';
  const contractText = options.includeResearchContractResidue
    ? [
        '# research_contract.md (Template)',
        '',
        'Use `run_team_cycle.sh --preflight-only` before the next milestone.',
        'This section is checked via [research_team_config.json](research_team_config.json).',
      ].join('\n')
    : [
        '# research_contract.md',
        '',
        'Keep machine-facing checkpoints here and treat `.nullius/` state as durable restart truth.',
      ].join('\n');

  fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), ['# AGENTS.md', '', optionalHostText, ''].join('\n'), 'utf-8');
  fs.writeFileSync(path.join(repoRoot, 'research_plan.md'), '# research_plan.md\n\n- Keep the task board current.\n', 'utf-8');
  fs.writeFileSync(path.join(repoRoot, 'research_contract.md'), `${contractText}\n`, 'utf-8');
}

describe('StateManager', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns default state when no file exists', () => {
    const sm = new StateManager(tmpDir);
    const state = sm.readState();
    expect(state.schema_version).toBe(1);
    expect(state.run_status).toBe('idle');
    expect(state.run_id).toBeNull();
  });

  it('reads state from file (Python-shaped)', () => {
    const state = baseState({
      run_id: 'test-run-1',
      workflow_id: 'computation',
      run_status: 'running',
      current_step: { step_id: 'phase_1', title: 'Phase 1', started_at: '2026-02-24T00:00:00Z' },
    });
    writeState(tmpDir, state);

    const sm = new StateManager(tmpDir);
    const read = sm.readState();
    expect(read.run_id).toBe('test-run-1');
    expect(read.run_status).toBe('running');
    expect(read.current_step?.step_id).toBe('phase_1');
    expect(read.current_step?.started_at).toBe('2026-02-24T00:00:00Z');
  });

  it('rebuilds a plan view from state when derived plan.md is missing without inventing current_step', () => {
    const state = baseState({
      run_id: 'test-run-1',
      workflow_id: 'review_cycle',
      run_status: 'idle',
      current_step: null,
      plan: {
        schema_version: 1,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        plan_id: 'test-run-1:review_cycle',
        run_id: 'test-run-1',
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
      },
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    fs.unlinkSync(path.join(tmpDir, '.nullius', 'plan.md'));

    const view = buildRunStatusView(tmpDir, sm.readState());
    expect(view.current_step).toBeNull();
    expect(view.plan_view).toMatchObject({
      plan_current_step_id: 'export_project',
      step_count: 2,
    });
    expect(view.plan_view_warning).toMatchObject({
      code: 'PLAN_VIEW_REBUILT_FROM_STATE',
    });
    expect(view.recovery_context).toMatchObject({
      current_run: {
        run_id: 'test-run-1',
        run_status: 'idle',
        source: 'state',
      },
      plan_focus: {
        step_id: 'export_project',
        status: 'pending',
        source: 'state.plan',
      },
      status_commands: {
        canonical: 'nullius status --json',
        project_local_fallback: null,
      },
    });
  });

  it('derives recovery_context from legacy plan.md and ledger.jsonl when state is sparse', () => {
    fs.mkdirSync(path.join(tmpDir, '.nullius'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.nullius', 'state.json'),
      JSON.stringify({
        schema_version: 1,
        run_id: 'legacy-run-1',
        workflow_id: 'legacy_review',
        notes: 'legacy notes',
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.nullius', 'plan.md'),
      [
        '# Plan (derived view)',
        '',
        '- Run: legacy-run-1',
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
      path.join(tmpDir, '.nullius', 'ledger.jsonl'),
      [
        JSON.stringify({
          ts: '2026-04-15T00:00:00Z',
          event_type: 'initialized',
          run_id: 'legacy-run-1',
          workflow_id: 'legacy_review',
          details: {},
        }),
        'not-json',
        JSON.stringify({
          ts: '2026-04-15T00:02:00Z',
          event_type: 'run_started',
          run_id: 'legacy-run-1',
          workflow_id: 'legacy_review',
          details: {},
        }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const sm = new StateManager(tmpDir);
    const view = buildRunStatusView(tmpDir, sm.readState());
    expect(view.recovery_context).toMatchObject({
      control_files: {
        state_json: { exists: true },
        plan_md: { exists: true },
        ledger_jsonl: { exists: true },
        project_local_launcher: { exists: false },
      },
      current_run: {
        run_id: 'legacy-run-1',
        workflow_id: 'legacy_review',
        run_status: 'running',
        notes: 'legacy notes',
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
        timestamp_utc: '2026-04-15T00:02:00Z',
        derived_run_status: 'running',
      },
    });
    const derivationWarnings = (view.recovery_context as Record<string, unknown>).derivation_warnings as Array<Record<string, unknown>>;
    expect(derivationWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'RECOVERY_LEDGER_PARSE_ERROR' }),
      expect.objectContaining({ code: 'RECOVERY_RUN_STATUS_FROM_LEDGER' }),
      expect.objectContaining({ code: 'RECOVERY_PLAN_FOCUS_FROM_PLAN_MD' }),
      expect.objectContaining({ code: 'RECOVERY_GUIDANCE_FILES_UNAVAILABLE' }),
    ]));
    // The surface is advisory by contract: every entry carries the
    // machine-readable severity marker, so a delegated agent never has to
    // infer from prose whether a warning is a stop condition (it is not).
    for (const warning of derivationWarnings) {
      expect(warning.severity).toBe('advisory');
    }
  });

  it('scopes recovery_context ledger fallback to the active state.run_id instead of the newest project-wide event', () => {
    fs.mkdirSync(path.join(tmpDir, '.nullius'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.nullius', 'state.json'),
      JSON.stringify({
        schema_version: 1,
        run_id: 'legacy-run-1',
        workflow_id: 'legacy_review',
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.nullius', 'ledger.jsonl'),
      [
        JSON.stringify({
          ts: '2026-04-15T00:00:00Z',
          event_type: 'run_started',
          run_id: 'legacy-run-1',
          workflow_id: 'legacy_review',
          details: {},
        }),
        JSON.stringify({
          ts: '2026-04-15T00:05:00Z',
          event_type: 'approval_approved',
          run_id: 'other-run-2',
          workflow_id: 'other_review',
          details: { category: 'A5' },
        }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const sm = new StateManager(tmpDir);
    const view = buildRunStatusView(tmpDir, sm.readState());
    expect(view.recovery_context).toMatchObject({
      current_run: {
        run_id: 'legacy-run-1',
        workflow_id: 'legacy_review',
        run_status: 'running',
        source: 'state+ledger',
      },
      latest_ledger_event: {
        event_type: 'run_started',
        run_id: 'legacy-run-1',
        workflow_id: 'legacy_review',
        derived_run_status: 'running',
      },
    });
  });

  it('warns on stale optional support files even when old scaffold residue files are present', () => {
    const state = baseState({
      run_id: 'test-run-stale-support',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    writeProjectSurfaceFiles(tmpDir);
    fs.writeFileSync(path.join(tmpDir, 'research_preflight.md'), '# research_preflight.md\n', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'project_brief.md'), '# project_brief.md\n', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'idea_log.md'), '# idea_log.md\n', 'utf-8');
    fs.writeFileSync(path.join(tmpDir, '.mcp.template.json'), '{"mcpServers":{}}\n', 'utf-8');
    fs.mkdirSync(path.join(tmpDir, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'specs', 'plan.schema.json'), '{}\n', 'utf-8');

    const view = buildRunStatusView(tmpDir, sm.readState());
    expect(view.project_surface_drift).toMatchObject({
      status: 'warning_only',
      warning_count: 2,
      issues: [
        {
          code: 'LEGACY_MCP_TEMPLATE_NO_ACTIVE_CONFIG',
          path: '.mcp.template.json',
          severity: 'advisory',
        },
        {
          code: 'LEGACY_PLAN_SCHEMA_IN_CANONICAL_ROOT',
          path: 'specs/plan.schema.json',
          severity: 'advisory',
        },
      ],
    });
    expect(view.project_surface_drift_error).toBeNull();
  });

  it('treats team/runs as run evidence for the stale-plan check', () => {
    const state = baseState({ run_id: 'test-run-team-evidence', run_status: 'idle' });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    writeProjectSurfaceFiles(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, 'research_plan.md'),
      '# research_plan.md\n\nLast updated: 2026-06-01\n\n- 2026-05-30 earlier progress\n',
      'utf-8',
    );
    // No artifacts/runs at all — the only newer evidence lives under team/runs,
    // which is where the research-team workflow actually writes.
    const teamRunDir = path.join(tmpDir, 'team', 'runs', '20260705T120000Z-m9-check-r1');
    fs.mkdirSync(teamRunDir, { recursive: true });
    fs.writeFileSync(path.join(teamRunDir, 'verification_matrix.json'), '{}\n', 'utf-8');
    fs.writeFileSync(path.join(teamRunDir, 'summary.md'), 'summary\n', 'utf-8');
    fs.writeFileSync(path.join(teamRunDir, 'result.json'), '{}\n', 'utf-8');

    const view = buildRunStatusView(tmpDir, sm.readState());
    const drift = view.project_surface_drift as { issues: Array<Record<string, unknown>> };
    const stale = drift.issues.find(issue => issue.code === 'RESEARCH_PLAN_LAST_UPDATED_STALE');
    expect(stale).toBeDefined();
    expect(stale?.evidence).toMatchObject({
      last_updated: '2026-06-01',
      latest_observed_date: '2026-07-05',
      latest_run_id: '20260705T120000Z-m9-check-r1',
    });
  });

  it('hints when recent substantial runs carry no verification evidence', () => {
    const state = baseState({ run_id: 'test-run-verification-hint', run_status: 'idle' });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    writeProjectSurfaceFiles(tmpDir);
    // A substantial run (3+ files) with results but nothing verification-shaped.
    const bareRun = path.join(tmpDir, 'artifacts', 'runs', '20260706T090000Z-m1-compute-r1');
    fs.mkdirSync(bareRun, { recursive: true });
    fs.writeFileSync(path.join(bareRun, 'result.json'), '{}\n', 'utf-8');
    fs.writeFileSync(path.join(bareRun, 'summary.md'), 'numbers\n', 'utf-8');
    fs.writeFileSync(path.join(bareRun, 'figure.png'), '', 'utf-8');
    // A verified run: same shape plus a nested reviewer verdict — not flagged.
    const verifiedRun = path.join(tmpDir, 'team', 'runs', '20260707T090000Z-m1-verify-r1');
    fs.mkdirSync(path.join(verifiedRun, 'member_a'), { recursive: true });
    fs.writeFileSync(path.join(verifiedRun, 'result.json'), '{}\n', 'utf-8');
    fs.writeFileSync(path.join(verifiedRun, 'summary.md'), 'numbers\n', 'utf-8');
    fs.writeFileSync(path.join(verifiedRun, 'member_a', 'verdict.md'), 'ok\n', 'utf-8');
    // A tiny bookkeeping run (fewer than 3 files) — stays silent.
    const tinyRun = path.join(tmpDir, 'artifacts', 'runs', '20260708T090000Z-m1-note-r1');
    fs.mkdirSync(tinyRun, { recursive: true });
    fs.writeFileSync(path.join(tinyRun, 'note.md'), 'note\n', 'utf-8');

    const view = buildRunStatusView(tmpDir, sm.readState());
    const drift = view.project_surface_drift as { issues: Array<Record<string, unknown>> };
    const hint = drift.issues.find(issue => issue.code === 'RECENT_RUNS_WITHOUT_VERIFICATION_EVIDENCE');
    expect(hint).toBeDefined();
    expect(hint?.evidence).toMatchObject({
      unverified_run_dirs: [path.join('artifacts', 'runs', '20260706T090000Z-m1-compute-r1')],
    });
    expect(String(hint?.message)).toContain('derivation-verify');
    expect(String(hint?.message)).toContain('numerical-reliability-gate');
  });

  it('stays silent when recent runs all carry verification evidence', () => {
    const state = baseState({ run_id: 'test-run-verified-quiet', run_status: 'idle' });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    writeProjectSurfaceFiles(tmpDir);
    const runDir = path.join(tmpDir, 'artifacts', 'runs', '20260706T090000Z-m2-gate-r1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'result.json'), '{}\n', 'utf-8');
    fs.writeFileSync(path.join(runDir, 'summary.md'), 'numbers\n', 'utf-8');
    fs.writeFileSync(path.join(runDir, 'numerical_reliability_matrix_v1.json'), '{}\n', 'utf-8');

    const view = buildRunStatusView(tmpDir, sm.readState());
    const drift = view.project_surface_drift as { issues: Array<Record<string, unknown>> };
    expect(drift.issues.find(issue => issue.code === 'RECENT_RUNS_WITHOUT_VERIFICATION_EVIDENCE')).toBeUndefined();
  });

  it('mirrors project_surface_drift through export summaries', async () => {
    const state = baseState({
      run_id: 'test-run-export-drift',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    writeProjectSurfaceFiles(tmpDir, { includeResearchContractResidue: true });
    fs.writeFileSync(path.join(tmpDir, '.mcp.template.json'), '{"mcpServers":{}}\n', 'utf-8');
    const artifactPath = path.join(tmpDir, 'artifacts', 'runs', 'test-run-export-drift', 'summary.txt');
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, 'summary\n', 'utf-8');

    const statusView = buildRunStatusView(tmpDir, sm.readState());
    const exportView = await handleOrchRunExport({
      project_root: tmpDir,
      _confirm: true,
      include_state: false,
      include_artifacts: true,
    }) as Record<string, unknown>;

    expect(statusView.project_surface_drift).toMatchObject({
      status: 'warning_only',
      warning_count: 4,
    });
    expect(exportView.project_surface_drift).toEqual(statusView.project_surface_drift);
    expect(exportView.project_surface_drift_error).toEqual(statusView.project_surface_drift_error);
    expect(exportView.message).toContain('Export summary generated');
    expect(exportView.message).toContain('no files copied');
    expect(exportView.message).not.toContain('zip');
    expect(exportView.message).not.toContain('wrote:');
  });

  it('does not advertise a stale project-local launcher as a healthy status fallback', () => {
    const state = baseState({
      run_id: 'test-run-stale-launcher',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    // New portable format, but the baked fallback target no longer exists on this machine.
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if [ -e \'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' ] && BANNER_OUT=$(\'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        "  exec '/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js' --launcher-generation=2 --project-root \"$PROJECT_ROOT\" \"$@\"",
        'fi',
        'RESOLVED_NULLIUS=',
        '_nullius_ifs=$IFS; IFS=:; set -f',
        'for _nullius_dir in $PATH; do',
        '  case "$_nullius_dir" in /*) ;; *) continue;; esac',
        '  if [ -f "$_nullius_dir/nullius" ] && [ -x "$_nullius_dir/nullius" ]; then',
        '    RESOLVED_NULLIUS="$_nullius_dir/nullius"',
        '    break',
        '  fi',
        'done',
        'IFS=$_nullius_ifs; set +f',
        'if [ -n "$RESOLVED_NULLIUS" ] && [ "${RESOLVED_NULLIUS#/}" != "$RESOLVED_NULLIUS" ] && [ -f "$RESOLVED_NULLIUS" ] && [ ! "$RESOLVED_NULLIUS" -ef "$0" ] && BANNER_OUT=$("$RESOLVED_NULLIUS" --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);

    // Force a PATH with no `nullius` so the baked-target miss is genuinely fatal.
    const prevPath = process.env.PATH;
    process.env.PATH = path.join(tmpDir, 'no-nullius-on-path');
    let view: ReturnType<typeof buildRunStatusView>;
    try {
      view = buildRunStatusView(tmpDir, sm.readState());
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const statusCommands = recoveryContext.status_commands as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(statusCommands.project_local_fallback).toBeNull();
    expect(launcher.exists).toBe(true);
    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_TARGET_MISSING');
    expect(launcher.repair_command).toBe('nullius init --runtime-only');
    // Runtime-health echoes are 'repair', not 'advisory': the machine field
    // must agree with the prose taxonomy (run the repair command, continue —
    // neither ignorable nor a stop-and-escalate condition).
    expect(recoveryContext.derivation_warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'PROJECT_LOCAL_FALLBACK_UNHEALTHY',
        repair_command: 'nullius init --runtime-only',
        severity: 'repair',
      }),
    ]));
  });

  it('marks the invalid-sentinel warning echo as repair severity', () => {
    const state = baseState({ run_id: 'test-run-sentinel-repair', run_status: 'idle' });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const sentinelPath = path.join(tmpDir, '.nullius', 'HARNESS');
    fs.mkdirSync(path.dirname(sentinelPath), { recursive: true });
    fs.writeFileSync(sentinelPath, 'not json', 'utf-8');

    const view = buildRunStatusView(tmpDir, sm.readState());
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    expect(recoveryContext.derivation_warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'NULLIUS_HARNESS_SENTINEL_INVALID',
        repair_command: 'nullius init --runtime-only',
        severity: 'repair',
      }),
    ]));
  });

  it('treats a project-local launcher with a missing baked target as healthy when nullius is on PATH', () => {
    const state = baseState({
      run_id: 'test-run-path-launcher',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if [ -e \'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' ] && BANNER_OUT=$(\'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        "  exec '/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js' --launcher-generation=2 --project-root \"$PROJECT_ROOT\" \"$@\"",
        'fi',
        'RESOLVED_NULLIUS=',
        '_nullius_ifs=$IFS; IFS=:; set -f',
        'for _nullius_dir in $PATH; do',
        '  case "$_nullius_dir" in /*) ;; *) continue;; esac',
        '  if [ -f "$_nullius_dir/nullius" ] && [ -x "$_nullius_dir/nullius" ]; then',
        '    RESOLVED_NULLIUS="$_nullius_dir/nullius"',
        '    break',
        '  fi',
        'done',
        'IFS=$_nullius_ifs; set +f',
        'if [ -n "$RESOLVED_NULLIUS" ] && [ "${RESOLVED_NULLIUS#/}" != "$RESOLVED_NULLIUS" ] && [ -f "$RESOLVED_NULLIUS" ] && [ ! "$RESOLVED_NULLIUS" -ef "$0" ] && BANNER_OUT=$("$RESOLVED_NULLIUS" --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);
    // Provide an `nullius` on PATH so the launcher's PATH-prefer branch is usable
    // even though the baked fallback target is gone.
    const fakeBin = path.join(tmpDir, 'fakebin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeNullius = path.join(fakeBin, 'nullius');
    fs.writeFileSync(fakeNullius, '#!/bin/sh\nif [ "${2:-}" = "--launcher-protocol" ] || [ "${1:-}" = "--launcher-protocol" ]; then printf "%s\\n" "nullius-launcher-protocol 2"; fi\nexit 0\n', 'utf-8');
    fs.chmodSync(fakeNullius, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}/usr/bin:/bin`;
    let view: ReturnType<typeof buildRunStatusView>;
    try {
      view = buildRunStatusView(tmpDir, sm.readState());
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(launcher.exists).toBe(true);
    expect(launcher.healthy).toBe(true);
    expect(launcher.issue_code).toBeNull();
  });

  it('does not treat a directory named nullius on PATH as a usable CLI fallback', () => {
    const state = baseState({
      run_id: 'test-run-dir-on-path',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if [ -e \'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' ] && BANNER_OUT=$(\'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        "  exec '/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js' --launcher-generation=2 --project-root \"$PROJECT_ROOT\" \"$@\"",
        'fi',
        'RESOLVED_NULLIUS=',
        '_nullius_ifs=$IFS; IFS=:; set -f',
        'for _nullius_dir in $PATH; do',
        '  case "$_nullius_dir" in /*) ;; *) continue;; esac',
        '  if [ -f "$_nullius_dir/nullius" ] && [ -x "$_nullius_dir/nullius" ]; then',
        '    RESOLVED_NULLIUS="$_nullius_dir/nullius"',
        '    break',
        '  fi',
        'done',
        'IFS=$_nullius_ifs; set +f',
        'if [ -n "$RESOLVED_NULLIUS" ] && [ "${RESOLVED_NULLIUS#/}" != "$RESOLVED_NULLIUS" ] && [ -f "$RESOLVED_NULLIUS" ] && [ ! "$RESOLVED_NULLIUS" -ef "$0" ] && BANNER_OUT=$("$RESOLVED_NULLIUS" --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);
    // A *directory* named `nullius` carries the execute bit but is not a
    // resolvable command; it must not be counted as a usable PATH fallback.
    const dirOnPath = path.join(tmpDir, 'dirbin');
    fs.mkdirSync(path.join(dirOnPath, 'nullius'), { recursive: true });

    const prevPath = process.env.PATH;
    process.env.PATH = `${dirOnPath}${path.delimiter}/usr/bin:/bin`;
    let view: ReturnType<typeof buildRunStatusView>;
    try {
      view = buildRunStatusView(tmpDir, sm.readState());
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_TARGET_MISSING');
  });

  it('does not treat the project-local launcher itself on PATH as a usable CLI fallback', () => {
    const state = baseState({
      run_id: 'test-run-self-on-path',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const binDir = path.join(tmpDir, '.nullius', 'bin');
    const launcherPath = path.join(binDir, 'nullius');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if [ -e \'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' ] && BANNER_OUT=$(\'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        "  exec '/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js' --launcher-generation=2 --project-root \"$PROJECT_ROOT\" \"$@\"",
        'fi',
        'RESOLVED_NULLIUS=',
        '_nullius_ifs=$IFS; IFS=:; set -f',
        'for _nullius_dir in $PATH; do',
        '  case "$_nullius_dir" in /*) ;; *) continue;; esac',
        '  if [ -f "$_nullius_dir/nullius" ] && [ -x "$_nullius_dir/nullius" ]; then',
        '    RESOLVED_NULLIUS="$_nullius_dir/nullius"',
        '    break',
        '  fi',
        'done',
        'IFS=$_nullius_ifs; set +f',
        'if [ -n "$RESOLVED_NULLIUS" ] && [ "${RESOLVED_NULLIUS#/}" != "$RESOLVED_NULLIUS" ] && [ -f "$RESOLVED_NULLIUS" ] && [ ! "$RESOLVED_NULLIUS" -ef "$0" ] && BANNER_OUT=$("$RESOLVED_NULLIUS" --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);
    // PATH contains ONLY the project-local bin (the launcher itself); the launcher
    // cannot satisfy itself, so health must NOT report it as a usable fallback.
    const prevPath = process.env.PATH;
    process.env.PATH = binDir;
    let view: ReturnType<typeof buildRunStatusView>;
    try {
      view = buildRunStatusView(tmpDir, sm.readState());
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_TARGET_MISSING');
  });

  it('does not treat a hard link to the launcher on PATH as a usable CLI fallback', () => {
    const state = baseState({
      run_id: 'test-run-hardlink-on-path',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const binDir = path.join(tmpDir, '.nullius', 'bin');
    const launcherPath = path.join(binDir, 'nullius');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if [ -e \'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' ] && BANNER_OUT=$(\'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        "  exec '/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js' --launcher-generation=2 --project-root \"$PROJECT_ROOT\" \"$@\"",
        'fi',
        'RESOLVED_NULLIUS=',
        '_nullius_ifs=$IFS; IFS=:; set -f',
        'for _nullius_dir in $PATH; do',
        '  case "$_nullius_dir" in /*) ;; *) continue;; esac',
        '  if [ -f "$_nullius_dir/nullius" ] && [ -x "$_nullius_dir/nullius" ]; then',
        '    RESOLVED_NULLIUS="$_nullius_dir/nullius"',
        '    break',
        '  fi',
        'done',
        'IFS=$_nullius_ifs; set +f',
        'if [ -n "$RESOLVED_NULLIUS" ] && [ "${RESOLVED_NULLIUS#/}" != "$RESOLVED_NULLIUS" ] && [ -f "$RESOLVED_NULLIUS" ] && [ ! "$RESOLVED_NULLIUS" -ef "$0" ] && BANNER_OUT=$("$RESOLVED_NULLIUS" --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);
    // A hard link shares the launcher's device+inode; the runtime `-ef` guard treats
    // it as self, so health must too (realpath alone would miss a hard link).
    const hardBin = path.join(tmpDir, 'hardbin');
    fs.mkdirSync(hardBin, { recursive: true });
    fs.linkSync(launcherPath, path.join(hardBin, 'nullius'));

    const prevPath = process.env.PATH;
    process.env.PATH = `${hardBin}${path.delimiter}/usr/bin:/bin`;
    let view: ReturnType<typeof buildRunStatusView>;
    try {
      view = buildRunStatusView(tmpDir, sm.readState());
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_TARGET_MISSING');
  });

  it('flags a launcher whose resolver block was relocated below the guard as unparseable', () => {
    const state = baseState({
      run_id: 'test-run-relocated-resolver',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    // The complete, intact resolver block — but AFTER the PATH guard. Under
    // set -u the guard reads an unset RESOLVED_NULLIUS and dispatch aborts,
    // so health must refuse to advertise this script rather than resolving
    // PATH on its own.
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if [ -e \'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' ] && BANNER_OUT=$(\'/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js\' --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        "  exec '/private/tmp/deleted-worktree/packages/orchestrator/dist/cli.js' --launcher-generation=2 --project-root \"$PROJECT_ROOT\" \"$@\"",
        'fi',
        'if [ -n "$RESOLVED_NULLIUS" ] && [ "${RESOLVED_NULLIUS#/}" != "$RESOLVED_NULLIUS" ] && [ -f "$RESOLVED_NULLIUS" ] && [ ! "$RESOLVED_NULLIUS" -ef "$0" ] && BANNER_OUT=$("$RESOLVED_NULLIUS" --launcher-generation=2 --launcher-protocol 2>/dev/null) && [ "$BANNER_OUT" = "nullius-launcher-protocol 2" ]; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        'RESOLVED_NULLIUS=',
        '_nullius_ifs=$IFS; IFS=:; set -f',
        'for _nullius_dir in $PATH; do',
        '  case "$_nullius_dir" in /*) ;; *) continue;; esac',
        '  if [ -f "$_nullius_dir/nullius" ] && [ -x "$_nullius_dir/nullius" ]; then',
        '    RESOLVED_NULLIUS="$_nullius_dir/nullius"',
        '    break',
        '  fi',
        'done',
        'IFS=$_nullius_ifs; set +f',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);

    const view = buildRunStatusView(tmpDir, sm.readState());
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;
    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_UNPARSEABLE');
  });

  it('flags an old self-recursing launcher shape (no self-identity guard) as unparseable', () => {
    const state = baseState({
      run_id: 'test-run-old-launcher-shape',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    // Old format: self-derived root + UNGUARDED PATH-prefer (would self-recurse if
    // .nullius/bin is first on PATH). It must be reported unparseable so the
    // owner refreshes it, not advertised as a healthy fallback.
    fs.writeFileSync(
      launcherPath,
      [
        '#!/bin/sh',
        'set -eu',
        'PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)',
        'if command -v nullius >/dev/null 2>&1; then',
        '  exec "$RESOLVED_NULLIUS" --launcher-generation=2 --project-root "$PROJECT_ROOT" "$@"',
        'fi',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.chmodSync(launcherPath, 0o755);

    const view = buildRunStatusView(tmpDir, sm.readState());
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_UNPARSEABLE');
  });

  it('does not advertise an unparseable project-local launcher as a healthy status fallback', () => {
    const state = baseState({
      run_id: 'test-run-malformed-launcher',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(launcherPath, '#!/bin/sh\necho broken launcher\n', 'utf-8');
    fs.chmodSync(launcherPath, 0o755);

    const view = buildRunStatusView(tmpDir, sm.readState());
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const statusCommands = recoveryContext.status_commands as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(statusCommands.project_local_fallback).toBeNull();
    expect(launcher.exists).toBe(true);
    expect(launcher.executable).toBe(true);
    expect(launcher.healthy).toBe(false);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_UNPARSEABLE');
    expect(launcher.repair_command).toBe('nullius init --runtime-only');
    expect(recoveryContext.derivation_warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'PROJECT_LOCAL_FALLBACK_UNHEALTHY',
        issue_code: 'PROJECT_LOCAL_LAUNCHER_UNPARSEABLE',
        repair_command: 'nullius init --runtime-only',
        severity: 'repair',
      }),
    ]));
  });

  it('does not advertise a wrong executable as a healthy project-local status fallback', () => {
    const state = baseState({
      run_id: 'test-run-wrong-launcher',
      run_status: 'idle',
    });
    const sm = new StateManager(tmpDir);
    sm.saveState(state);
    const launcherPath = path.join(tmpDir, '.nullius', 'bin', 'nullius');
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(launcherPath, '#!/bin/sh\nexec \'/bin/sh\' "$@"\n', 'utf-8');
    fs.chmodSync(launcherPath, 0o755);

    const view = buildRunStatusView(tmpDir, sm.readState());
    const recoveryContext = view.recovery_context as Record<string, unknown>;
    const statusCommands = recoveryContext.status_commands as Record<string, unknown>;
    const controlFiles = recoveryContext.control_files as Record<string, unknown>;
    const launcher = controlFiles.project_local_launcher as Record<string, unknown>;

    expect(statusCommands.project_local_fallback).toBeNull();
    expect(launcher.exists).toBe(true);
    expect(launcher.executable).toBe(true);
    expect(launcher.healthy).toBe(false);
    expect(launcher.checked_paths).toEqual(['/bin/sh']);
    expect(launcher.issue_code).toBe('PROJECT_LOCAL_LAUNCHER_UNPARSEABLE');
    expect(launcher.repair_command).toBe('nullius init --runtime-only');
  });

  it('reads awaiting_approval status (Python SSOT)', () => {
    const state = baseState({
      run_id: 'test-run-1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'apr_test',
        category: 'A1',
        plan_step_ids: ['step_1'],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2026-02-25T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'artifacts/runs/test-run-1/approvals/apr_test/packet.md',
      },
    });
    writeState(tmpDir, state);

    const sm = new StateManager(tmpDir);
    const read = sm.readState();
    expect(read.run_status).toBe('awaiting_approval');
    expect(read.pending_approval?.packet_path).toContain('packet.md');
  });

  it('detects timed-out approval', () => {
    const state = baseState({
      run_id: 'test-run-1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'apr_test',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: '2020-01-01T01:00:00Z', // long past
        on_timeout: 'block',
        packet_path: 'approvals/apr_test/packet.md',
      },
    });

    const sm = new StateManager(tmpDir);
    expect(sm.isApprovalTimedOut(state)).toBe(true);
  });

  it('detects exhausted approval budget (budgets.max_approvals path)', () => {
    // Python reads policy.budgets.max_approvals
    writePolicy(tmpDir, { budgets: { max_approvals: 2 } });

    const state = baseState({
      run_id: 'test-run-1',
      run_status: 'running',
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
        { ts: '2020-01-01T01:00:00Z', approval_id: 'a2', category: 'A2', decision: 'approved', note: '' },
      ],
    });

    const sm = new StateManager(tmpDir);
    expect(sm.isApprovalBudgetExhausted(state)).toBe(true);
  });

  it('gate_satisfied accepts string values (Python writes approval_id)', () => {
    const state = baseState({
      gate_satisfied: { 'A1': 'apr_001' } as Record<string, string | boolean>,
    });
    writeState(tmpDir, state);
    const sm = new StateManager(tmpDir);
    const read = sm.readState();
    expect(read.gate_satisfied['A1']).toBe('apr_001');
  });
});

// ─── Stage 2: Write operations ───

describe('uncommitted-work aging warning', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function git(...args: string[]): void {
    execFileSync('git', ['-C', tmpDir, ...args], { stdio: 'ignore' });
  }

  function initRepoWithOldCommit(): void {
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'v1\n');
    git('add', 'notes.md');
    // Commit dated far in the past so head age exceeds the threshold.
    execFileSync('git', ['-C', tmpDir, 'commit', '-q', '-m', 'v1'], {
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
      },
    });
  }

  function statusWarningCodes(): string[] {
    const sm = new StateManager(tmpDir);
    const view = buildRunStatusView(tmpDir, sm.readState()) as Record<string, unknown>;
    const rc = view.recovery_context as Record<string, unknown>;
    const warnings = (rc.derivation_warnings ?? rc.warnings ?? []) as Array<Record<string, unknown>>;
    return warnings.map(w => String(w.code));
  }

  it('warns when tracked modifications age past the threshold', () => {
    initRepoWithOldCommit();
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'v2 — uncommitted\n');
    expect(statusWarningCodes()).toContain('UNCOMMITTED_WORK_AGING');
  });

  it('stays silent for a clean tree, untracked-only noise, and non-git roots', () => {
    // Non-git root.
    expect(statusWarningCodes()).not.toContain('UNCOMMITTED_WORK_AGING');
    // Clean tree with an old commit.
    initRepoWithOldCommit();
    expect(statusWarningCodes()).not.toContain('UNCOMMITTED_WORK_AGING');
    // Untracked files alone (caches, run dirs) are not aging tracked work.
    fs.writeFileSync(path.join(tmpDir, 'untracked-cache.bin'), 'x');
    expect(statusWarningCodes()).not.toContain('UNCOMMITTED_WORK_AGING');
  });

  it('stays silent for a zero-commit repository', () => {
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'v1\n');
    git('add', 'notes.md');
    // No commit: `git log` fails, the probe yields null, the receipt survives.
    expect(statusWarningCodes()).not.toContain('UNCOMMITTED_WORK_AGING');
  });

  it('scopes the count to the project subtree inside an enclosing repository', () => {
    // The nullius project root is a subdirectory of a larger repo: dirt
    // outside the project must not charge the project's warning.
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir);
    fs.writeFileSync(path.join(tmpDir, 'outer.md'), 'outer v1\n');
    fs.writeFileSync(path.join(projectDir, 'inner.md'), 'inner v1\n');
    git('add', '.');
    execFileSync('git', ['-C', tmpDir, 'commit', '-q', '-m', 'v1'], {
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
      },
    });
    const codesFor = (root: string): string[] => {
      const sm = new StateManager(root);
      const view = buildRunStatusView(root, sm.readState()) as Record<string, unknown>;
      const rc = view.recovery_context as Record<string, unknown>;
      const warnings = (rc.derivation_warnings ?? []) as Array<Record<string, unknown>>;
      return warnings.map(w => String(w.code));
    };
    // Outer dirt only: the project stays silent.
    fs.writeFileSync(path.join(tmpDir, 'outer.md'), 'outer v2 — uncommitted\n');
    expect(codesFor(projectDir)).not.toContain('UNCOMMITTED_WORK_AGING');
    // Dirt inside the project subtree: the warning fires.
    fs.writeFileSync(path.join(projectDir, 'inner.md'), 'inner v2 — uncommitted\n');
    expect(codesFor(projectDir)).toContain('UNCOMMITTED_WORK_AGING');
  });

  it('ignores untracked-only submodule noise but sees tracked submodule changes', () => {
    // --ignore-submodules=untracked: a submodule dirty solely from untracked
    // content must not trigger the warning; a tracked modification inside the
    // submodule still counts.
    const subDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-sub-'));
    try {
      const gitAt = (root: string, ...args: string[]): void => {
        execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
      };
      gitAt(subDir, 'init', '-q');
      gitAt(subDir, 'config', 'user.email', 't@example.invalid');
      gitAt(subDir, 'config', 'user.name', 't');
      fs.writeFileSync(path.join(subDir, 'lib.md'), 'lib v1\n');
      gitAt(subDir, 'add', 'lib.md');
      gitAt(subDir, 'commit', '-q', '-m', 'lib v1');

      initRepoWithOldCommit();
      execFileSync(
        'git',
        ['-C', tmpDir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subDir, 'vendor'],
        { stdio: 'ignore' },
      );
      execFileSync('git', ['-C', tmpDir, 'commit', '-q', '-m', 'add submodule'], {
        stdio: 'ignore',
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: '2000-01-02T00:00:00Z',
          GIT_COMMITTER_DATE: '2000-01-02T00:00:00Z',
        },
      });
      // Untracked file inside the submodule: silent.
      fs.writeFileSync(path.join(tmpDir, 'vendor', 'scratch.bin'), 'x');
      expect(statusWarningCodes()).not.toContain('UNCOMMITTED_WORK_AGING');
      // Tracked modification inside the submodule: warns.
      fs.writeFileSync(path.join(tmpDir, 'vendor', 'lib.md'), 'lib v2 — modified\n');
      expect(statusWarningCodes()).toContain('UNCOMMITTED_WORK_AGING');
    } finally {
      fs.rmSync(subDir, { recursive: true, force: true });
    }
  });

  it('stays silent below the threshold: a dirty tree over a fresh commit', () => {
    // Pins the threshold lower bound — without the age early-return the
    // warning would fire on every dirty tree.
    git('init', '-q');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'v1\n');
    git('add', 'notes.md');
    git('commit', '-q', '-m', 'fresh');
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'v2 — in progress\n');
    expect(statusWarningCodes()).not.toContain('UNCOMMITTED_WORK_AGING');
  });
});

describe('StateManager write operations (Stage 2)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('saveState writes state.json atomically with sorted keys', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'idle' });
    sm.saveState(state);

    const raw = fs.readFileSync(path.join(tmpDir, '.nullius', 'state.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    expect(parsed.run_id).toBe('r1');
    // Verify keys are sorted (Python parity: json.dumps(sort_keys=True))
    const keys = Object.keys(parsed);
    expect(keys).toEqual([...keys].sort());
    // Verify trailing newline (Python parity)
    expect(raw.endsWith('\n')).toBe(true);
  });

  it('saveState no .tmp file left after write', () => {
    const sm = new StateManager(tmpDir);
    sm.saveState(baseState());

    const dir = path.join(tmpDir, '.nullius');
    const files = fs.readdirSync(dir);
    expect(files.filter(f => f.endsWith('.tmp'))).toHaveLength(0);
  });

  it('ensureDirs creates directory and empty ledger', () => {
    const sm = new StateManager(tmpDir);
    sm.ensureDirs();

    const dir = path.join(tmpDir, '.nullius');
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'ledger.jsonl'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf-8')).toBe('');
  });

  it('appendLedger writes sorted-key JSONL line', () => {
    const sm = new StateManager(tmpDir);
    sm.appendLedger('test_event', {
      run_id: 'r1',
      details: { z_key: 1, a_key: 2 },
    });

    const raw = fs.readFileSync(sm.ledgerPath, 'utf-8').trim();
    const parsed = JSON.parse(raw);
    expect(parsed.event_type).toBe('test_event');
    expect(parsed.run_id).toBe('r1');
    // Sorted keys
    const keys = Object.keys(parsed);
    expect(keys).toEqual([...keys].sort());
  });

  it('rejects an event_type that is not a lowercase identifier (LOG-03 format guard)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    for (const bad of ['', 'Workflow_Started', 'has space', 'dash-case', '9starts_with_digit']) {
      expect(() => sm.appendLedger(bad, { run_id: 'r1' })).toThrow(/invalid ledger event_type/);
      expect(() => sm.saveStateWithLedger(state, bad)).toThrow(/invalid ledger event_type/);
      expect(() => sm.saveStateWithLedger(state, 'ok_event', {
        additional_events: [{ event_type: bad }],
      })).toThrow(/invalid ledger event_type/);
    }
    // Nothing was written: the guard runs before any file is touched.
    expect(fs.existsSync(sm.ledgerPath)).toBe(false);
    expect(fs.existsSync(sm.statePath)).toBe(false);
  });

  it('accepts any lowercase identifier: the ledger vocabulary is open, not an enum', () => {
    const sm = new StateManager(tmpDir);
    sm.appendLedger('fleet_claim_reassigned', { run_id: 'r1' });
    sm.appendLedger('status_running', { run_id: 'r1' });
    sm.appendLedger('x', { run_id: 'r1' });
    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n').map(l => JSON.parse(l).event_type);
    expect(lines).toEqual(['fleet_claim_reassigned', 'status_running', 'x']);
  });

  it('saveStateWithLedger stages .next then commits', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.saveStateWithLedger(state, 'test_persist', {
      details: { key: 'value' },
    });

    // State written
    const readState = sm.readState();
    expect(readState.run_id).toBe('r1');

    // Ledger has entry
    const raw = fs.readFileSync(sm.ledgerPath, 'utf-8').trim();
    const event = JSON.parse(raw);
    expect(event.event_type).toBe('test_persist');

    // No staged files left
    const files = fs.readdirSync(path.join(tmpDir, '.nullius'));
    expect(files.filter(f => f.includes('.next'))).toHaveLength(0);
  });

  it('saveStateWithLedger ignores a stale fixed state.json.next path and still appends exactly one ledger event', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    fs.mkdirSync(path.join(tmpDir, '.nullius', 'state.json.next'), { recursive: true });
    sm.saveStateWithLedger(state, 'test_persist_retry', {
      details: { key: 'value' },
    });

    const rawLines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n').filter(Boolean);
    expect(rawLines).toHaveLength(1);
    expect(JSON.parse(rawLines[0]!).event_type).toBe('test_persist_retry');
    const files = fs.readdirSync(path.join(tmpDir, '.nullius'));
    expect(files).toContain('state.json.next');
    expect(files.filter(f => f.endsWith('.next') && f !== 'state.json.next')).toHaveLength(0);
  });

  it('transitionStatus enforces valid transitions', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'idle' });

    // idle → running: allowed
    sm.transitionStatus(state, 'running');
    expect(state.run_status).toBe('running');

    // running → completed: allowed
    sm.transitionStatus(state, 'completed');
    expect(state.run_status).toBe('completed');

    // completed → running: NOT allowed (terminal)
    expect(() => sm.transitionStatus(state, 'running')).toThrow('invalid status transition');
  });

  it('transitionStatus writes state + ledger', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'idle' });
    sm.transitionStatus(state, 'running', { notes: 'started' });

    const readState = sm.readState();
    expect(readState.run_status).toBe('running');
    expect(readState.notes).toBe('started');

    const raw = fs.readFileSync(sm.ledgerPath, 'utf-8').trim();
    const event = JSON.parse(raw);
    expect(event.event_type).toBe('status_running');
    expect(event.details.from).toBe('idle');
    expect(event.details.to).toBe('running');
  });

  it('createRun transitions idle → running with run_id', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState();
    sm.createRun(state, 'test-run-001', 'computation');

    expect(state.run_id).toBe('test-run-001');
    expect(state.workflow_id).toBe('computation');
    expect(state.run_status).toBe('running');

    const readState = sm.readState();
    expect(readState.run_id).toBe('test-run-001');
  });

  it('createRun rejects non-idle state', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_status: 'running' as RunState['run_status'] });
    expect(() => sm.createRun(state, 'r1', 'ingest')).toThrow("expected 'idle'");
  });

  it('approveRun clears pending and resumes', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: ['s1'],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });

    pinPendingPacket(tmpDir, state);
    sm.approveRun(state, 'A1-0001', 'looks good');

    expect(state.run_status).toBe('running');
    expect(state.pending_approval).toBeNull();
    expect(state.approval_history).toHaveLength(1);
    expect(state.approval_history[0]!.decision).toBe('approved');
    expect(state.approval_history[0]!.note).toBe('looks good');
    expect(state.gate_satisfied['A1']).toBe('A1-0001');
  });

  it('approveRun cannot close out A5 by supplying the desired status and artifact links', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'computation',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A5-0001',
        category: 'A5',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'artifacts/runs/r1/approvals/A5-0001/packet.md',
      },
    });

    pinPendingPacket(tmpDir, state);
    expect(() => sm.approveRun(state, 'A5-0001', 'looks final', {
      final_status: 'completed',
      artifact_updates: {
        final_conclusions_v1: 'artifacts/runs/r1/final_conclusions_v1.json',
      },
      details: {
        final_conclusions_path: 'artifacts/runs/r1/final_conclusions_v1.json',
        final_conclusions_uri: 'orch://runs/r1/artifact/final_conclusions_v1.json',
      },
    })).toThrow(/A5 requires approveFinalConclusions/);

    expect(state.run_status).toBe('awaiting_approval');
    expect(state.pending_approval?.approval_id).toBe('A5-0001');
    expect(state.gate_satisfied.A5).toBeUndefined();
    expect(state.artifacts.final_conclusions_v1).toBeUndefined();
    expect(sm.readState()).toEqual(state);
  });

  it('approveRun rejects wrong approval_id', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });

    expect(() => sm.approveRun(state, 'A1-9999')).toThrow('approval_id mismatch');
  });

  it('rejectRun transitions to paused (matching Python cmd_reject)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });

    sm.rejectRun(state, 'A1-0001', 'not ready');

    expect(state.run_status).toBe('paused');
    expect(state.pending_approval).toBeNull();
    expect(state.approval_history[0]!.decision).toBe('rejected');
  });

  it('pauseRun transitions running → paused', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.pauseRun(state);

    expect(state.run_status).toBe('paused');
    const readState = sm.readState();
    expect(readState.run_status).toBe('paused');
  });

  it('resumeRun transitions paused → running', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'paused' });
    sm.resumeRun(state);

    expect(state.run_status).toBe('running');
  });

  it('resumeRun transitions blocked → running', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'blocked' });
    sm.resumeRun(state);

    expect(state.run_status).toBe('running');
  });

  it('pauseRun from blocked saves paused_from_status and resumes correctly (B1 fix)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'blocked' });
    sm.pauseRun(state);
    expect(state.run_status).toBe('paused');
    expect(state.paused_from_status).toBe('blocked');

    sm.resumeRun(state);
    expect(state.run_status).toBe('blocked');
    expect(state.paused_from_status).toBeUndefined();
    const resumed = JSON.parse(fs.readFileSync(sm.ledgerPath, 'utf8').trim().split('\n').at(-1)!);
    expect(resumed).toMatchObject({ event_type: 'resumed', details: { to: 'blocked' } });
  });

  it('pauseRun from awaiting_approval saves paused_from_status (Python parity)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });
    pinPendingPacket(tmpDir, state);
    sm.pauseRun(state);
    expect(state.run_status).toBe('paused');
    expect(state.paused_from_status).toBe('awaiting_approval');
  });

  it('resumeRun rejects when pending_approval exists (B6 fix)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'paused',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });
    expect(() => sm.resumeRun(state)).toThrow(/pending_approval/);
    expect(state.run_status).toBe('paused'); // unchanged
  });

  it('nextApprovalId generates sequential IDs', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState();
    expect(sm.nextApprovalId(state, 'A1')).toBe('A1-0001');
    expect(sm.nextApprovalId(state, 'A1')).toBe('A1-0002');
    expect(sm.nextApprovalId(state, 'A3')).toBe('A3-0001');
    expect(state.approval_seq['A1']).toBe(2);
    expect(state.approval_seq['A3']).toBe(1);
  });

  it('full lifecycle: create → pause → resume → approve → complete', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState();

    // Create
    sm.createRun(state, 'lifecycle-001', 'ingest');
    expect(state.run_status).toBe('running');

    // Pause
    sm.pauseRun(state);
    expect(state.run_status).toBe('paused');

    // Resume
    sm.resumeRun(state);
    expect(state.run_status).toBe('running');

    // Await approval
    const approvalId = sm.nextApprovalId(state, 'A1');
    state.pending_approval = {
      approval_id: approvalId,
      category: 'A1',
      plan_step_ids: ['s1'],
      requested_at: '2026-02-24T00:00:00Z',
      timeout_at: '2099-01-01T00:00:00Z',
      on_timeout: 'block',
      packet_path: `approvals/${approvalId}/packet.md`,
    };
    pinPendingPacket(tmpDir, state);
    sm.transitionStatus(state, 'awaiting_approval');
    expect(state.run_status).toBe('awaiting_approval');

    // Approve
    sm.approveRun(state, approvalId);
    expect(state.run_status).toBe('running');

    // Complete
    sm.transitionStatus(state, 'completed');
    expect(state.run_status).toBe('completed');

    // Verify final persisted state
    const finalState = sm.readState();
    expect(finalState.run_status).toBe('completed');
    expect(finalState.approval_history).toHaveLength(1);

    // Verify ledger has multiple events
    const raw = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    expect(raw.length).toBeGreaterThanOrEqual(6); // create, pause, resume, await, approve, complete
  });
});

// ─── Stage 3a: Checkpoint + requestApproval + ledger parity ───

describe('Checkpoint management (Stage 3a)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('updateCheckpoint sets last_checkpoint_at and persists', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.saveState(state);

    expect(state.checkpoints.last_checkpoint_at).toBeNull();
    sm.updateCheckpoint(state);

    expect(state.checkpoints.last_checkpoint_at).toBeTruthy();
    // Verify persisted
    const readState = sm.readState();
    expect(readState.checkpoints.last_checkpoint_at).toBe(state.checkpoints.last_checkpoint_at);
  });

  it('isCheckpointDue returns false when no last_checkpoint_at', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState();
    expect(sm.isCheckpointDue(state)).toBe(false);
  });

  it('isCheckpointDue returns false when interval is 0', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      checkpoints: { last_checkpoint_at: '2020-01-01T00:00:00Z', checkpoint_interval_seconds: 0 },
    });
    expect(sm.isCheckpointDue(state)).toBe(false);
  });

  it('isCheckpointDue returns true when elapsed > interval', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      checkpoints: { last_checkpoint_at: '2020-01-01T00:00:00Z', checkpoint_interval_seconds: 900 },
    });
    expect(sm.isCheckpointDue(state)).toBe(true); // long past
  });

  it('isCheckpointDue returns false when checkpoint is recent', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      checkpoints: { last_checkpoint_at: new Date().toISOString(), checkpoint_interval_seconds: 900 },
    });
    expect(sm.isCheckpointDue(state)).toBe(false);
  });

  it('approveRun updates checkpoint timestamp (deferral fix)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: ['s1'],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });

    pinPendingPacket(tmpDir, state);
    sm.approveRun(state, 'A1-0001');

    expect(state.checkpoints.last_checkpoint_at).toBeTruthy();
    // Verify persisted
    const readState = sm.readState();
    expect(readState.checkpoints.last_checkpoint_at).toBeTruthy();
  });

  it('resumeRun updates checkpoint timestamp (deferral fix)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'paused' });

    sm.resumeRun(state);

    expect(state.checkpoints.last_checkpoint_at).toBeTruthy();
  });
});

describe('requestApproval (Stage 3a)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates pending approval and transitions to awaiting_approval', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'running',
    });

    const approvalId = sm.requestApproval(state, 'A1', {
      plan_step_ids: ['step_1'],
      packet_path: 'approvals/A1-0001/packet.md',
      note: 'need review',
    });

    expect(approvalId).toBe('A1-0001');
    expect(state.run_status).toBe('awaiting_approval');
    expect(state.pending_approval).not.toBeNull();
    expect(state.pending_approval!.approval_id).toBe('A1-0001');
    expect(state.pending_approval!.category).toBe('A1');
    expect(state.pending_approval!.plan_step_ids).toEqual(['step_1']);
    expect(state.pending_approval!.packet_path).toBe('approvals/A1-0001/packet.md');
    expect(state.pending_approval!.on_timeout).toBe('block'); // default
    expect(state.notes).toBe('need review');
  });

  it('reads timeout from policy via shared GateSpec approval mapping (Python parity)', () => {
    // Shared GateSpec keeps A2 → code_changes for policy lookup.
    writePolicy(tmpDir, {
      timeouts: { code_changes: { timeout_seconds: 7200, on_timeout: 'reject' } },
    });

    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'running',
    });

    sm.requestApproval(state, 'A2', {
      packet_path: 'approvals/A2-0001/packet.md',
    });

    expect(state.pending_approval!.on_timeout).toBe('reject');
    expect(state.pending_approval!.timeout_at).toBeTruthy();
    // timeout_at should be ~7200s after requested_at
    const requested = new Date(state.pending_approval!.requested_at).getTime();
    const timeout = new Date(state.pending_approval!.timeout_at!).getTime();
    const diffSeconds = (timeout - requested) / 1000;
    expect(diffSeconds).toBe(7200);
  });

  it('rejects when already awaiting approval (no force)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'running',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: null,
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });

    expect(() =>
      sm.requestApproval(state, 'A1', { packet_path: 'p.md' }),
    ).toThrow(/already awaiting approval/);
  });

  it('rejects when not in running status', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'paused' });

    expect(() =>
      sm.requestApproval(state, 'A1', { packet_path: 'p.md' }),
    ).toThrow(/expected 'running'/);
  });

  it('allows an explicit A5 request from completed status', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'computation',
      run_status: 'completed',
    });

    const directory = 'artifacts/runs/r1/approvals/A5-0001';
    const packet = JSON.stringify({ run_id: 'r1', gate_id: 'A5', approval_id: 'A5-0001' });
    fs.mkdirSync(path.join(tmpDir, directory), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, directory, 'approval_packet_v1.json'), packet);
    const approvalId = sm.requestApproval(state, 'A5', {
      packet_path: path.join(directory, 'packet.md'),
      packet_sha256: createHash('sha256').update(packet).digest('hex'),
      allow_completed: true,
    });

    expect(approvalId).toBe('A5-0001');
    expect(state.run_status).toBe('awaiting_approval');
    expect(state.pending_approval?.category).toBe('A5');
  });

  it('falls back to current_step.step_id when no plan_step_ids provided', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'running',
      current_step: { step_id: 'phase_1', title: 'Phase 1', started_at: '2026-02-24T00:00:00Z' },
    });

    sm.requestApproval(state, 'A1', {
      packet_path: 'approvals/A1-0001/packet.md',
    });

    expect(state.pending_approval!.plan_step_ids).toEqual(['phase_1']);
  });

  it('writes ledger event with category and packet_path in details', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'running',
    });

    sm.requestApproval(state, 'A3', {
      packet_path: 'approvals/A3-0001/packet.md',
    });

    // Read ledger
    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const event = JSON.parse(lines[lines.length - 1]!);
    expect(event.event_type).toBe('approval_requested');
    expect(event.details.approval_id).toBe('A3-0001');
    expect(event.details.category).toBe('A3');
    expect(event.details.packet_path).toBe('approvals/A3-0001/packet.md');
  });
});

describe('Ledger detail parity (Stage 3a)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('approveRun ledger includes category and note (Python parity)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: ['s1'],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });

    pinPendingPacket(tmpDir, state);
    sm.approveRun(state, 'A1-0001', 'looks good');

    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const event = JSON.parse(lines[lines.length - 1]!);
    expect(event.event_type).toBe('approval_approved');
    expect(event.details.approval_id).toBe('A1-0001');
    expect(event.details.category).toBe('A1');
    expect(event.details.note).toBe('looks good');
  });

  it('rejectRun ledger includes category and note (Python parity)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A2-0001',
        category: 'A2',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A2-0001/packet.md',
      },
    });

    sm.rejectRun(state, 'A2-0001', 'not ready');

    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const event = JSON.parse(lines[lines.length - 1]!);
    expect(event.event_type).toBe('approval_rejected');
    expect(event.details.approval_id).toBe('A2-0001');
    expect(event.details.category).toBe('A2');
    expect(event.details.note).toBe('not ready');
  });
});

// ─── Stage 3b: Sentinel files, paused_from_status, enforcement, checkpoint ───

describe('Sentinel file management (Stage 3b)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('checkStopPause returns null when no sentinel files exist', () => {
    const sm = new StateManager(tmpDir);
    expect(sm.checkStopPause()).toBeNull();
  });

  it('checkStopPause returns "stop" when .stop exists', () => {
    fs.writeFileSync(path.join(tmpDir, '.stop'), 'stop\n');
    const sm = new StateManager(tmpDir);
    expect(sm.checkStopPause()).toBe('stop');
  });

  it('checkStopPause returns "pause" when .pause exists', () => {
    fs.writeFileSync(path.join(tmpDir, '.pause'), 'paused\n');
    const sm = new StateManager(tmpDir);
    expect(sm.checkStopPause()).toBe('pause');
  });

  it('checkStopPause prefers "stop" over "pause" when both exist', () => {
    fs.writeFileSync(path.join(tmpDir, '.stop'), 'stop\n');
    fs.writeFileSync(path.join(tmpDir, '.pause'), 'paused\n');
    const sm = new StateManager(tmpDir);
    expect(sm.checkStopPause()).toBe('stop');
  });

  it('writePauseSentinel creates .pause file at repo root', () => {
    const sm = new StateManager(tmpDir);
    sm.writePauseSentinel();
    const content = fs.readFileSync(path.join(tmpDir, '.pause'), 'utf-8');
    expect(content).toBe('paused\n');
  });

  it('removePauseSentinel removes .pause file', () => {
    fs.writeFileSync(path.join(tmpDir, '.pause'), 'paused\n');
    const sm = new StateManager(tmpDir);
    sm.removePauseSentinel();
    expect(fs.existsSync(path.join(tmpDir, '.pause'))).toBe(false);
  });

  it('removePauseSentinel is best-effort (no error if file missing)', () => {
    const sm = new StateManager(tmpDir);
    expect(() => sm.removePauseSentinel()).not.toThrow();
  });

  it('pauseRun writes .pause sentinel (Python parity)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.pauseRun(state);
    expect(fs.existsSync(path.join(tmpDir, '.pause'))).toBe(true);
  });

  it('resumeRun removes .pause sentinel (Python parity)', () => {
    fs.writeFileSync(path.join(tmpDir, '.pause'), 'paused\n');
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'paused' });
    sm.resumeRun(state);
    expect(fs.existsSync(path.join(tmpDir, '.pause'))).toBe(false);
  });

  it('rejectRun writes .pause sentinel (Python parity)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      workflow_id: 'ingest',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'approvals/A1-0001/packet.md',
      },
    });
    sm.rejectRun(state, 'A1-0001', 'nope');
    expect(fs.existsSync(path.join(tmpDir, '.pause'))).toBe(true);
  });
});

describe('paused_from_status tracking (Stage 3b)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('pauseRun saves paused_from_status when not already paused', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.pauseRun(state);
    expect(state.paused_from_status).toBe('running');
  });

  it('resumeRun restores paused_from_status and clears it', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'paused', paused_from_status: 'running' });
    sm.resumeRun(state);
    expect(state.run_status).toBe('running');
    expect(state.paused_from_status).toBeUndefined();
  });

  it('resumeRun falls back to "running" when no paused_from_status', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'paused' });
    sm.resumeRun(state);
    expect(state.run_status).toBe('running');
  });

  it('resumeRun rejects idle/completed/failed without force', () => {
    const sm = new StateManager(tmpDir);
    for (const status of ['idle', 'completed', 'failed'] as const) {
      const state = baseState({ run_id: 'r1', run_status: status });
      expect(() => sm.resumeRun(state)).toThrow(/cannot resume/);
    }
  });

  it('resumeRun allows idle/completed/failed with force', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'completed' });
    sm.resumeRun(state, { force: true });
    expect(state.run_status).toBe('running');
  });

  it('paused_from_status persists through save/read cycle', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.pauseRun(state);
    // Read back from disk
    const read = sm.readState();
    expect(read.paused_from_status).toBe('running');
  });
});

describe('enforceApprovalTimeout (Stage 3b)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns null when no pending approval', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    expect(sm.enforceApprovalTimeout(state)).toBeNull();
  });

  it('returns null when timeout_at is null', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: null,
        on_timeout: 'block',
        packet_path: 'p.md',
      },
    });
    expect(sm.enforceApprovalTimeout(state)).toBeNull();
  });

  it('returns null when timeout_at is malformed (NaN guard, B2 fix)', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: 'not-a-date',
        on_timeout: 'block',
        packet_path: 'p.md',
      },
    });
    expect(sm.enforceApprovalTimeout(state)).toBeNull();
  });

  it('returns null when not yet timed out', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: '2099-01-01T00:00:00Z',
        on_timeout: 'block',
        packet_path: 'p.md',
      },
    });
    expect(sm.enforceApprovalTimeout(state)).toBeNull();
  });

  it('on_timeout=block: sets blocked + writes ledger', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: '2020-01-01T01:00:00Z',
        on_timeout: 'block',
        packet_path: 'p.md',
      },
    });

    const result = sm.enforceApprovalTimeout(state);
    expect(result).toBe('block');
    expect(state.run_status).toBe('blocked');
    expect(state.notes).toContain('blocked');

    // Verify ledger
    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const event = JSON.parse(lines[lines.length - 1]!);
    expect(event.event_type).toBe('approval_timeout');
    expect(event.details.policy_action).toBe('block');
  });

  it('on_timeout=reject: sets rejected + clears pending + adds history', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: '2020-01-01T01:00:00Z',
        on_timeout: 'reject',
        packet_path: 'p.md',
      },
    });

    const result = sm.enforceApprovalTimeout(state);
    expect(result).toBe('reject');
    expect(state.run_status).toBe('rejected');
    expect(state.pending_approval).toBeNull();
    expect(state.approval_history).toHaveLength(1);
    expect(state.approval_history[0]!.decision).toBe('timeout_rejected');
    expect(state.approval_history[0]!.note).toContain('auto-rejected');
  });

  it('on_timeout=escalate: sets needs_recovery', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: '2020-01-01T01:00:00Z',
        on_timeout: 'escalate',
        packet_path: 'p.md',
      },
    });

    const result = sm.enforceApprovalTimeout(state);
    expect(result).toBe('escalate');
    expect(state.run_status).toBe('needs_recovery');
    expect(state.notes).toContain('escalated');
  });

  it('persists state to disk after timeout enforcement', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: '2020-01-01T01:00:00Z',
        on_timeout: 'block',
        packet_path: 'p.md',
      },
    });

    sm.enforceApprovalTimeout(state);

    const read = sm.readState();
    expect(read.run_status).toBe('blocked');
  });
});

describe('enforceApprovalBudget (Stage 3b)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns false when no budget configured', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    expect(sm.enforceApprovalBudget(state)).toBe(false);
  });

  it('returns false when budget not exhausted', () => {
    writePolicy(tmpDir, { budgets: { max_approvals: 5 } });
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'running',
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
      ],
    });
    expect(sm.enforceApprovalBudget(state)).toBe(false);
  });

  it('returns true + sets blocked when budget exhausted', () => {
    writePolicy(tmpDir, { budgets: { max_approvals: 1 } });
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'running',
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
      ],
    });

    expect(sm.enforceApprovalBudget(state)).toBe(true);
    expect(state.run_status).toBe('blocked');
    expect(state.notes).toContain('budget exhausted');
  });

  it('clears pending_approval when budget exhausted', () => {
    writePolicy(tmpDir, { budgets: { max_approvals: 1 } });
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0002',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: null,
        on_timeout: 'block',
        packet_path: 'p.md',
      },
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
      ],
    });

    sm.enforceApprovalBudget(state);
    expect(state.pending_approval).toBeNull();
  });

  it('writes ledger event with granted/max_approvals details', () => {
    writePolicy(tmpDir, { budgets: { max_approvals: 2 } });
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'running',
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
        { ts: '2020-01-01T01:00:00Z', approval_id: 'a2', category: 'A2', decision: 'approved', note: '' },
      ],
    });

    sm.enforceApprovalBudget(state);

    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const event = JSON.parse(lines[lines.length - 1]!);
    expect(event.event_type).toBe('approval_budget_exhausted');
    expect(event.details.granted).toBe(2);
    expect(event.details.max_approvals).toBe(2);
  });

  it('only counts "approved" decisions (not rejected)', () => {
    writePolicy(tmpDir, { budgets: { max_approvals: 2 } });
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'running',
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
        { ts: '2020-01-01T01:00:00Z', approval_id: 'a2', category: 'A2', decision: 'rejected', note: '' },
      ],
    });
    expect(sm.enforceApprovalBudget(state)).toBe(false);
  });
});

describe('checkpoint command (Stage 3b)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('updates checkpoint timestamp and persists', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });
    sm.saveState(state);

    const result = sm.checkpoint(state);
    expect(result.action).toBeUndefined();
    expect(state.checkpoints.last_checkpoint_at).toBeTruthy();

    const read = sm.readState();
    expect(read.checkpoints.last_checkpoint_at).toBeTruthy();
  });

  it('rejects checkpoint in terminal status without force', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'completed' });
    expect(() => sm.checkpoint(state)).toThrow(/--force/);
  });

  it('allows checkpoint in terminal status with force', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'completed' });
    // force bypasses status guard; no budget/timeout configured → just checkpoints
    sm.checkpoint(state, { force: true });
    expect(state.checkpoints.last_checkpoint_at).toBeTruthy();
  });

  it('short-circuits on approval timeout', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2020-01-01T00:00:00Z',
        timeout_at: '2020-01-01T01:00:00Z',
        on_timeout: 'reject',
        packet_path: 'p.md',
      },
    });

    const result = sm.checkpoint(state);
    expect(result.action).toBe('approval_timeout:reject');
    expect(state.run_status).toBe('rejected');
  });

  it('short-circuits on budget exhausted', () => {
    writePolicy(tmpDir, { budgets: { max_approvals: 1 } });
    const sm = new StateManager(tmpDir);
    const state = baseState({
      run_id: 'r1',
      run_status: 'running',
      approval_history: [
        { ts: '2020-01-01T00:00:00Z', approval_id: 'a1', category: 'A1', decision: 'approved', note: '' },
      ],
    });

    const result = sm.checkpoint(state);
    expect(result.action).toBe('budget_exhausted');
    expect(state.run_status).toBe('blocked');
  });

  it('updates current_step when step_id provided', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });

    sm.checkpoint(state, { step_id: 'phase_2', step_title: 'Phase 2' });

    expect(state.current_step?.step_id).toBe('phase_2');
    expect(state.current_step?.title).toBe('Phase 2');
    expect(state.current_step?.started_at).toBeTruthy();
  });

  it('writes ledger event with note', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1', run_status: 'running' });

    sm.checkpoint(state, { note: 'progress update' });

    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const event = JSON.parse(lines[lines.length - 1]!);
    expect(event.event_type).toBe('checkpoint');
    expect(event.details.note).toBe('progress update');
  });

  it('checkpoint allowed in paused and awaiting_approval status', () => {
    const sm = new StateManager(tmpDir);

    // Paused
    const state1 = baseState({ run_id: 'r1', run_status: 'paused' });
    expect(() => sm.checkpoint(state1)).not.toThrow();

    // awaiting_approval (with no timeout). The paused checkpoint persisted
    // state, so the next write starts from a re-read of the canonical state.
    const state2 = Object.assign(sm.readState(), baseState({
      run_id: 'r2',
      run_status: 'awaiting_approval',
      pending_approval: {
        approval_id: 'A1-0001',
        category: 'A1',
        plan_step_ids: [],
        requested_at: '2026-02-24T00:00:00Z',
        timeout_at: null,
        on_timeout: 'block',
        packet_path: 'p.md',
      },
    }));
    expect(() => sm.checkpoint(state2)).not.toThrow();
  });
});

describe('Ledger detail parity (Stage 3b regression)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('records the actual resume target without injecting generic transition details', () => {
    const sm = new StateManager(tmpDir);
    const state = baseState({ run_id: 'r1' });

    // createRun → run_started
    sm.createRun(state, 'r1', 'ingest');
    const lines = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const runStarted = JSON.parse(lines[lines.length - 1]!);
    expect(runStarted.event_type).toBe('run_started');
    expect(runStarted.details.from).toBeUndefined();
    expect(runStarted.details.to).toBeUndefined();
    expect(runStarted.details.note).toBe('');

    // pauseRun → paused
    sm.pauseRun(state, 'halt');
    const lines2 = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const paused = JSON.parse(lines2[lines2.length - 1]!);
    expect(paused.event_type).toBe('paused');
    expect(paused.details.from).toBeUndefined();
    expect(paused.details.to).toBeUndefined();
    expect(paused.details.note).toBe('halt');

    // resumeRun → resumed
    sm.resumeRun(state, { note: 'go' });
    const lines3 = fs.readFileSync(sm.ledgerPath, 'utf-8').trim().split('\n');
    const resumed = JSON.parse(lines3[lines3.length - 1]!);
    expect(resumed.event_type).toBe('resumed');
    expect(resumed.details.from).toBeUndefined();
    expect(resumed.details.to).toBe('running');
    expect(resumed.details.note).toBe('go');
  });

  it('a refused resume changes neither the pause sentinel nor state', () => {
    const sm = new StateManager(tmpDir);
    // The sentinel moves only together with a committed state event, so a
    // resume refused by the terminal-status guard leaves both untouched.
    fs.writeFileSync(path.join(tmpDir, '.pause'), 'paused\n', 'utf-8');
    const state = baseState({ run_id: 'r1', run_status: 'completed' });
    expect(() => sm.resumeRun(state)).toThrow(/cannot resume/);
    expect(fs.readFileSync(path.join(tmpDir, '.pause'), 'utf-8')).toBe('paused\n');
    expect(fs.existsSync(sm.statePath)).toBe(false);
    expect(state.run_status).toBe('completed');
  });
});

// ─── Stage 3c: Plan validation + plan.md derivation ───

/** Minimal valid plan for tests. */
function basePlan(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schema_version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    run_id: 'test-run',
    workflow_id: 'test-workflow',
    steps: [
      {
        step_id: 'step_1',
        description: 'First step',
        status: 'pending',
        expected_approvals: ['A1'],
        expected_outputs: ['output1.json'],
        recovery_notes: 'retry',
      },
    ],
    ...overrides,
  };
}

/** Plan with branching for testing. */
function planWithBranching(overrides?: Record<string, unknown>): Record<string, unknown> {
  return basePlan({
    steps: [
      {
        step_id: 'step_1',
        description: 'First step',
        status: 'pending',
        expected_approvals: [],
        expected_outputs: [],
        recovery_notes: '',
      },
      {
        step_id: 'step_2',
        description: 'Second step',
        status: 'pending',
        expected_approvals: [],
        expected_outputs: [],
        recovery_notes: '',
      },
    ],
    branching: {
      schema_version: 1,
      active_branch_id: 'dec1:branch_a',
      max_branches_per_decision: 5,
      decisions: [
        {
          decision_id: 'dec1',
          title: 'Pick approach',
          step_id: 'step_1',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          max_branches: 3,
          active_branch_id: 'branch_a',
          branches: [
            {
              branch_id: 'branch_a',
              label: 'Approach A',
              description: 'Do A',
              status: 'active',
              expected_approvals: [],
              expected_outputs: [],
              recovery_notes: '',
            },
            {
              branch_id: 'branch_b',
              label: 'Approach B',
              description: 'Do B',
              status: 'candidate',
              expected_approvals: [],
              expected_outputs: [],
              recovery_notes: '',
            },
          ],
          notes: '',
        },
      ],
      notes: '',
    },
    ...overrides,
  });
}

describe('Stage 3c: validatePlan', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('accepts a valid plan without branching', () => {
    expect(() => sm.validatePlan(basePlan())).not.toThrow();
  });

  it('accepts a valid plan with branching', () => {
    expect(() => sm.validatePlan(planWithBranching())).not.toThrow();
  });

  it('accepts a valid plan with typed workflow execution metadata', () => {
    const plan = basePlan({
      steps: [
        {
          step_id: 'seed_search',
          description: 'Seed search',
          status: 'pending',
          expected_approvals: [],
          expected_outputs: ['artifacts/seed_search.json'],
          recovery_notes: '',
          task: {
            task_id: 'seed_search',
            task_kind: 'literature',
            task_intent: 'discover.seed_search',
            title: 'Seed Search',
            description: 'Seed search',
            depends_on_task_ids: [],
            required_capabilities: ['supports_keyword_search'],
            expected_artifacts: ['artifacts/seed_search.json'],
            preconditions: [],
          },
          execution: {
            action: 'discover.seed_search',
            tool: 'openalex_search',
            provider: 'openalex',
            depends_on: [],
            params: { query: 'bootstrap amplitudes', size: 50 },
            required_capabilities: ['supports_keyword_search'],
            degrade_mode: 'fail_closed',
            consumer_hints: { artifact: 'artifacts/seed_search.json', project_required: true },
          },
        },
      ],
    });

    expect(() => sm.validatePlan(plan)).not.toThrow();
  });

  it('rejects task projection with invalid task_kind enum', () => {
    const plan = basePlan({
      steps: [
        {
          step_id: 'seed_search',
          description: 'Seed search',
          status: 'pending',
          expected_approvals: [],
          expected_outputs: ['artifacts/seed_search.json'],
          recovery_notes: '',
          task: {
            task_id: 'seed_search',
            task_kind: 'workflow',
            task_intent: 'discover.seed_search',
            title: 'Seed Search',
            description: 'Seed search',
            depends_on_task_ids: [],
            required_capabilities: ['supports_keyword_search'],
            expected_artifacts: ['artifacts/seed_search.json'],
            preconditions: [],
          },
          execution: {
            action: 'discover.seed_search',
            tool: 'openalex_search',
            provider: 'openalex',
            depends_on: [],
            params: { query: 'bootstrap amplitudes', size: 50 },
            required_capabilities: ['supports_keyword_search'],
            degrade_mode: 'fail_closed',
            consumer_hints: { artifact: 'artifacts/seed_search.json', project_required: true },
          },
        },
      ],
    });

    expect(() => sm.validatePlan(plan)).toThrow(/task_kind/);
  });

  it('rejects task projection with invalid precondition enum', () => {
    const plan = basePlan({
      steps: [
        {
          step_id: 'seed_search',
          description: 'Seed search',
          status: 'pending',
          expected_approvals: [],
          expected_outputs: ['artifacts/seed_search.json'],
          recovery_notes: '',
          task: {
            task_id: 'seed_search',
            task_kind: 'literature',
            task_intent: 'discover.seed_search',
            title: 'Seed Search',
            description: 'Seed search',
            depends_on_task_ids: [],
            required_capabilities: ['supports_keyword_search'],
            expected_artifacts: ['artifacts/seed_search.json'],
            preconditions: ['topic_required'],
          },
          execution: {
            action: 'discover.seed_search',
            tool: 'openalex_search',
            provider: 'openalex',
            depends_on: [],
            params: { query: 'bootstrap amplitudes', size: 50 },
            required_capabilities: ['supports_keyword_search'],
            degrade_mode: 'fail_closed',
            consumer_hints: { artifact: 'artifacts/seed_search.json', project_required: true },
          },
        },
      ],
    });

    expect(() => sm.validatePlan(plan)).toThrow(/preconditions/);
  });

  it('rejects task projection with unexpected provider-local fields', () => {
    const plan = basePlan({
      steps: [
        {
          step_id: 'seed_search',
          description: 'Seed search',
          status: 'pending',
          expected_approvals: [],
          expected_outputs: ['artifacts/seed_search.json'],
          recovery_notes: '',
          task: {
            task_id: 'seed_search',
            task_kind: 'literature',
            task_intent: 'discover.seed_search',
            title: 'Seed Search',
            description: 'Seed search',
            depends_on_task_ids: [],
            required_capabilities: ['supports_keyword_search'],
            expected_artifacts: ['artifacts/seed_search.json'],
            preconditions: [],
            tool: 'openalex_search',
          },
          execution: {
            action: 'discover.seed_search',
            tool: 'openalex_search',
            provider: 'openalex',
            depends_on: [],
            params: { query: 'bootstrap amplitudes', size: 50 },
            required_capabilities: ['supports_keyword_search'],
            degrade_mode: 'fail_closed',
            consumer_hints: { artifact: 'artifacts/seed_search.json', project_required: true },
          },
        },
      ],
    });

    expect(() => sm.validatePlan(plan)).toThrow(/unexpected properties.*tool/);
  });

  it('rejects plan with invalid schema_version', () => {
    expect(() => sm.validatePlan(basePlan({ schema_version: 0 }))).toThrow(/schema_version/);
    expect(() => sm.validatePlan(basePlan({ schema_version: 'x' }))).toThrow(/schema_version/);
  });

  it('rejects plan with missing created_at', () => {
    // Empty string is valid per schema (type: string, no minLength) — matches Python behavior
    // But non-string is rejected
    expect(() => sm.validatePlan(basePlan({ created_at: 123 }))).toThrow(/created_at/);
  });

  it('rejects plan with missing updated_at', () => {
    // Non-string is rejected
    expect(() => sm.validatePlan(basePlan({ updated_at: 123 }))).toThrow(/updated_at/);
  });

  it('rejects plan with non-array steps', () => {
    expect(() => sm.validatePlan(basePlan({ steps: 'oops' }))).toThrow(/schema validation failed/);
  });

  it('rejects step with missing step_id', () => {
    const plan = basePlan({
      steps: [{ step_id: '', description: 'x', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '' }],
    });
    expect(() => sm.validatePlan(plan)).toThrow(/step_id/);
  });

  it('rejects step with invalid status', () => {
    const plan = basePlan({
      steps: [{ step_id: 's1', description: 'x', status: 'INVALID', expected_approvals: [], expected_outputs: [], recovery_notes: '' }],
    });
    expect(() => sm.validatePlan(plan)).toThrow(/status/);
  });

  it('rejects step with non-array expected_approvals', () => {
    const plan = basePlan({
      steps: [{ step_id: 's1', description: 'x', status: 'pending', expected_approvals: 'A1', expected_outputs: [], recovery_notes: '' }],
    });
    expect(() => sm.validatePlan(plan)).toThrow(/expected_approvals/);
  });

  // ─── New schema coverage tests (additionalProperties, enum, nested required) ───

  it('rejects plan with unexpected top-level properties', () => {
    const plan = basePlan({ extraField: 'bad' });
    expect(() => sm.validatePlan(plan)).toThrow(/unexpected properties.*extraField/);
  });

  it('rejects step with invalid approval category (enum)', () => {
    const plan = basePlan({
      steps: [{ step_id: 's1', description: 'x', status: 'pending', expected_approvals: ['A6'], expected_outputs: [], recovery_notes: '' }],
    });
    expect(() => sm.validatePlan(plan)).toThrow(/not in enum/);
  });

  it('rejects compatibility-only A0 in expected_approvals', () => {
    const plan = basePlan({
      steps: [{ step_id: 's1', description: 'x', status: 'pending', expected_approvals: ['A0'], expected_outputs: [], recovery_notes: '' }],
    });
    expect(() => sm.validatePlan(plan)).toThrow(/not in enum/);
  });

  it('rejects step with unexpected properties (additionalProperties)', () => {
    const plan = basePlan({
      steps: [{ step_id: 's1', description: 'x', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '', bonus: true }],
    });
    expect(() => sm.validatePlan(plan)).toThrow(/unexpected properties.*bonus/);
  });

  it('rejects branching with missing required fields', () => {
    const plan = basePlan({
      branching: { schema_version: 1 },
    });
    expect(() => sm.validatePlan(plan)).toThrow(/schema validation failed/);
  });

  it('rejects branch with invalid status enum', () => {
    const plan = planWithBranching();
    const br = plan.branching as Record<string, unknown>;
    const decisions = br.decisions as Record<string, unknown>[];
    const branches = decisions[0].branches as Record<string, unknown>[];
    branches[0].status = 'invalid_status';
    br.active_branch_id = null;
    decisions[0].active_branch_id = null;
    expect(() => sm.validatePlan(plan)).toThrow(/not in enum/);
  });

  // ─── Branching invariants ───

  it('rejects duplicate decision_id', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const dec = (branching.decisions as Record<string, unknown>[])[0];
    branching.decisions = [dec, { ...dec }];
    branching.active_branch_id = null;
    expect(() => sm.validatePlan(plan)).toThrow(/duplicate branch_decision decision_id/);
  });

  it('rejects decision.step_id not in plan.steps', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const decs = branching.decisions as Record<string, unknown>[];
    decs[0].step_id = 'nonexistent_step';
    expect(() => sm.validatePlan(plan)).toThrow(/not found in plan\.steps/);
  });

  it('rejects duplicate branch_id within decision', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const dec = (branching.decisions as Record<string, unknown>[])[0];
    const br = (dec.branches as Record<string, unknown>[])[0];
    dec.branches = [br, { ...br, status: 'candidate' }];
    expect(() => sm.validatePlan(plan)).toThrow(/duplicate branch_id/);
  });

  it('rejects active_branch_id pointing to non-existent branch', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const dec = (branching.decisions as Record<string, unknown>[])[0];
    dec.active_branch_id = 'ghost';
    branching.active_branch_id = null;
    expect(() => sm.validatePlan(plan)).toThrow(/not found in branches/);
  });

  it('rejects active_branch_id pointing to non-active branch', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const dec = (branching.decisions as Record<string, unknown>[])[0];
    dec.active_branch_id = 'branch_b';
    (dec.branches as Record<string, unknown>[])[0].status = 'candidate';
    branching.active_branch_id = null;
    expect(() => sm.validatePlan(plan)).toThrow(/must have status 'active'/);
  });

  it('rejects multiple active branches in one decision', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const dec = (branching.decisions as Record<string, unknown>[])[0];
    (dec.branches as Record<string, unknown>[])[1].status = 'active';
    expect(() => sm.validatePlan(plan)).toThrow(/multiple active branches/);
  });

  it('rejects inconsistency between active branch and decision.active_branch_id', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    const dec = (branching.decisions as Record<string, unknown>[])[0];
    dec.active_branch_id = null;
    branching.active_branch_id = null;
    expect(() => sm.validatePlan(plan)).toThrow(/marked active but decision\.active_branch_id/);
  });

  it('rejects global active_branch_id with wrong format', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    branching.active_branch_id = 'no-colon-here';
    expect(() => sm.validatePlan(plan)).toThrow(/composite/);
  });

  it('rejects global active_branch_id when no active pairs', () => {
    const plan = basePlan({
      branching: {
        schema_version: 1,
        active_branch_id: 'dec1:branch_a',
        max_branches_per_decision: 5,
        decisions: [],
        notes: '',
      },
    });
    expect(() => sm.validatePlan(plan)).toThrow(/no branch candidate has status 'active'/);
  });

  it('rejects global active_branch_id pointing to wrong pair', () => {
    const plan = planWithBranching();
    const branching = plan.branching as Record<string, unknown>;
    branching.active_branch_id = 'dec1:branch_b';
    expect(() => sm.validatePlan(plan)).toThrow(/not active in its decision/);
  });

  it('accepts plan with branching=null', () => {
    const plan = basePlan({ branching: null });
    expect(() => sm.validatePlan(plan)).not.toThrow();
  });
});

describe('orch approval/query read models', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns shared GateSpec-derived approval policy metadata', async () => {
    const result = await handleOrchPolicyQuery({
      project_root: tmpDir,
      include_history: false,
      operation: 'compute_runs',
    });

    expect(result).toMatchObject({
      gate_to_policy_key: APPROVAL_GATE_TO_POLICY_KEY,
      policy: { require_approval_for: APPROVAL_REQUIRED_DEFAULTS },
      operation: 'compute_runs',
      requires_approval: false, // compute_runs (A3) now defaults off (opt-in)
    });
    expect((result as Record<string, unknown>).gate_to_policy_key).not.toHaveProperty('A0');
  });

  it('reads schema-shaped require_approval_for policy files when computing approval decisions', async () => {
    writePolicy(tmpDir, {
      require_approval_for: {
        mass_search: true,
        code_changes: true,
        compute_runs: false,
        paper_edits: true,
        final_conclusions: true,
      },
    });

    const result = await handleOrchPolicyQuery({
      project_root: tmpDir,
      include_history: false,
      operation: 'compute_runs',
    });

    expect(result).toMatchObject({
      policy: {
        require_approval_for: {
          mass_search: true,
          code_changes: true,
          compute_runs: false,
          paper_edits: true,
          final_conclusions: true,
        },
      },
      requires_approval: false,
    });
  });

  it('ignores non-canonical approval_required policy keys', async () => {
    writePolicy(tmpDir, {
      approval_required: {
        mass_search: true,
        code_changes: true,
        compute_runs: true,
        paper_edits: true,
        final_conclusions: true,
      },
    });

    const result = await handleOrchPolicyQuery({
      project_root: tmpDir,
      include_history: false,
      operation: 'compute_runs',
    });

    // The non-canonical `approval_required` key is ignored, so compute_runs falls back
    // to its default (false) — proving the non-canonical `true` above had no effect.
    expect(result).toMatchObject({
      requires_approval: false,
    });
  });

  it('creates idle runs with GateSpec-derived approval sequence keys only', async () => {
    const result = await handleOrchRunCreate({
      project_root: tmpDir,
      run_id: 'run-1',
      workflow_id: 'ingest',
    });

    expect(result).toMatchObject({
      run_id: 'run-1',
      run_status: 'idle',
      uri: 'orch://runs/run-1',
    });

    const state = new StateManager(tmpDir).readState();
    expect(state.approval_seq).toEqual(approvalSequenceTemplate());
    expect(state.approval_seq).not.toHaveProperty('A0');
  });

  it('rejects A0 as a retired approval filter alias', () => {
    const manager = new StateManager(tmpDir);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'run-1';
    state.workflow_id = 'ingest';
    state.pending_approval = {
      approval_id: 'A1-0001',
      category: 'A1',
      plan_step_ids: [],
      requested_at: '2026-03-29T00:00:00Z',
      timeout_at: null,
      on_timeout: 'block',
      packet_path: 'artifacts/runs/run-1/approvals/A1-0001/packet.md',
    };
    manager.saveState(state);

    expect(() => OrchRunApprovalsListSchema.parse({
      project_root: tmpDir,
      gate_filter: 'A0',
      include_history: false,
    })).toThrow(/gate_filter must be one of/);
  });

  it('keeps root-run approval ownership explicit in read-model projections', () => {
    const manager = new StateManager(tmpDir);
    manager.ensureDirs();
    const state = manager.readState();
    state.run_id = 'run-1';
    state.workflow_id = 'ingest';
    state.pending_approval = {
      approval_id: 'A1-0001',
      category: 'A1',
      plan_step_ids: [],
      requested_at: '2026-03-29T00:00:00Z',
      timeout_at: null,
      on_timeout: 'block',
      packet_path: 'artifacts/runs/run-1/approvals/A1-0001/packet.md',
    };
    manager.saveState(state);

    const statusView = buildRunStatusView(tmpDir, state);
    expect(statusView.pending_approval).toMatchObject({
      approval_id: 'A1-0001',
      agent_id: 'root',
      assignment_id: null,
      session_id: null,
    });

    const approvalsView = readApprovalsView(tmpDir, state, {
      gate_filter: 'all',
      include_history: false,
    });
    expect(approvalsView.approvals[0]).toMatchObject({
      approval_id: 'A1-0001',
      agent_id: 'root',
      assignment_id: null,
      session_id: null,
      status: 'pending',
    });
  });

  it('maps ledger timeout policy actions through the shared operator status vocabulary', () => {
    const manager = new StateManager(tmpDir);
    manager.ensureDirs();
    const ledgerPath = manager.ledgerPath;
    fs.writeFileSync(ledgerPath, [
      JSON.stringify({
        ts: '2026-04-07T00:00:00Z',
        event_type: 'approval_timeout',
        run_id: 'run-timeout-escalate',
        workflow_id: 'runtime',
        step_id: null,
        details: { policy_action: 'escalate' },
      }),
      JSON.stringify({
        ts: '2026-04-07T00:00:01Z',
        event_type: 'approval_timeout',
        run_id: 'run-timeout-reject',
        workflow_id: 'runtime',
        step_id: null,
        details: { policy_action: 'reject' },
      }),
    ].join('\n') + '\n');

    const runList = readRunListView(manager, { limit: 10, status_filter: 'all' });
    const statusByRun = Object.fromEntries(runList.runs.map(run => [run.run_id, run.last_status]));
    expect(statusByRun).toMatchObject({
      'run-timeout-escalate': 'needs_recovery',
      'run-timeout-reject': 'rejected',
    });
    expect(runList.errors).toEqual([]);

    expect(readRunListView(manager, { limit: 10, status_filter: 'needs_recovery' }).runs.map(run => run.run_id)).toEqual([
      'run-timeout-escalate',
    ]);
    expect(readRunListView(manager, { limit: 10, status_filter: 'rejected' }).runs.map(run => run.run_id)).toEqual([
      'run-timeout-reject',
    ]);
  });

  it('maps A5 approval_approved events to completed while keeping other approvals running', () => {
    const manager = new StateManager(tmpDir);
    manager.ensureDirs();
    fs.writeFileSync(manager.ledgerPath, [
      JSON.stringify({
        ts: '2026-04-14T00:00:00Z',
        event_type: 'approval_approved',
        run_id: 'run-a5',
        workflow_id: 'computation',
        step_id: null,
        details: { category: 'A5' },
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:01Z',
        event_type: 'approval_approved',
        run_id: 'run-a1',
        workflow_id: 'ingest',
        step_id: null,
        details: { category: 'A1' },
      }),
    ].join('\n') + '\n');

    const runList = readRunListView(manager, { limit: 10, status_filter: 'all' });
    const statusByRun = Object.fromEntries(runList.runs.map(run => [run.run_id, run.last_status]));
    expect(statusByRun).toMatchObject({
      'run-a5': 'completed',
      'run-a1': 'running',
    });
  });

  it('maps workflow ledger terminal events into visible run statuses', () => {
    const manager = new StateManager(tmpDir);
    manager.ensureDirs();
    fs.writeFileSync(manager.ledgerPath, [
      JSON.stringify({
        ts: '2026-04-14T00:00:00Z',
        event_type: 'workflow_step_started',
        run_id: 'run-workflow-running',
        workflow_id: 'review_cycle',
        step_id: 'citation_network',
        details: {},
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:01Z',
        event_type: 'workflow_step_completed',
        run_id: 'run-workflow-running',
        workflow_id: 'review_cycle',
        step_id: 'citation_network',
        details: { next_step_id: 'export_project', artifact_key: 'network_analysis' },
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:02Z',
        event_type: 'workflow_step_completed',
        run_id: 'run-workflow-complete',
        workflow_id: 'review_cycle',
        step_id: 'export_project',
        details: { next_step_id: null, artifact_key: 'research_pack' },
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:03Z',
        event_type: 'workflow_step_skipped',
        run_id: 'run-workflow-skipped-terminal',
        workflow_id: 'literature_gap_analysis',
        step_id: 'connection_scan',
        details: { next_step_id: null, artifact_key: 'connection_scan', reason_code: 'no_input_recids', recoverable: true },
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:04Z',
        event_type: 'workflow_step_failed',
        run_id: 'run-workflow-failed',
        workflow_id: 'review_cycle',
        step_id: 'export_project',
        details: { artifact_key: 'research_pack', error: 'export failed' },
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:05Z',
        event_type: 'workflow_step_selection_failed',
        run_id: 'run-workflow-selection-failed',
        workflow_id: 'review_cycle',
        step_id: null,
        details: { reason: 'dependency blocked' },
      }),
      JSON.stringify({
        ts: '2026-04-14T00:00:06Z',
        event_type: 'workflow_plan_completed',
        run_id: 'run-workflow-plan-complete',
        workflow_id: 'review_cycle',
        step_id: null,
        details: {},
      }),
    ].join('\n') + '\n');

    const runList = readRunListView(manager, { limit: 20, status_filter: 'all' });
    const statusByRun = Object.fromEntries(runList.runs.map(run => [run.run_id, run.last_status]));
    expect(statusByRun).toMatchObject({
      'run-workflow-running': 'running',
      'run-workflow-complete': 'completed',
      'run-workflow-skipped-terminal': 'completed',
      'run-workflow-failed': 'failed',
      'run-workflow-selection-failed': 'failed',
      'run-workflow-plan-complete': 'completed',
    });
  });
});

describe('Stage 3c: renderPlanMd', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('renders plan without branching', () => {
    const md = sm.renderPlanMd(basePlan());
    expect(md).toContain('# Plan (derived view)');
    expect(md).toContain('- Run: test-run');
    expect(md).toContain('- Workflow: test-workflow');
    expect(md).toContain('SSOT: `.nullius/state.json#/plan`');
    expect(md).toContain('## Steps');
    expect(md).toContain('1. [pending] step_1 — First step');
    expect(md).toContain('   - expected_approvals: A1');
    expect(md).toContain('     - output1.json');
    expect(md).toContain('   - recovery_notes: retry');
    expect(md).not.toContain('## Branching');
  });

  it('renders typed workflow execution metadata when present', () => {
    const md = sm.renderPlanMd(basePlan({
      steps: [
        {
          step_id: 'seed_search',
          description: 'Seed search',
          status: 'pending',
          expected_approvals: [],
          expected_outputs: ['artifacts/seed_search.json'],
          recovery_notes: '',
          task: {
            task_id: 'seed_search',
            task_kind: 'literature',
            task_intent: 'discover.seed_search',
            title: 'Seed Search',
            description: 'Seed search',
            depends_on_task_ids: [],
            required_capabilities: ['supports_keyword_search'],
            expected_artifacts: ['artifacts/seed_search.json'],
            preconditions: ['project_required'],
          },
          execution: {
            action: 'discover.seed_search',
            tool: 'openalex_search',
            provider: 'openalex',
            depends_on: [],
            params: { query: 'bootstrap amplitudes' },
            required_capabilities: ['supports_keyword_search'],
            degrade_mode: 'fail_closed',
            consumer_hints: { artifact: 'artifacts/seed_search.json' },
          },
        },
      ],
    }));

    expect(md).toContain('task_kind: literature');
    expect(md).toContain('task_intent: discover.seed_search');
    expect(md).toContain('task_title: Seed Search');
    expect(md).toContain('task_required_capabilities: supports_keyword_search');
    expect(md).toContain('task_expected_artifacts:');
    expect(md).toContain('task_preconditions: project_required');
    expect(md).not.toContain('consumer_hints');
    expect(md).not.toContain('"query":"bootstrap amplitudes"');
    expect(md).toContain('execution_action: discover.seed_search');
    expect(md).toContain('execution_tool: openalex_search');
    expect(md).toContain('execution_provider: openalex');
    expect(md).toContain('required_capabilities: supports_keyword_search');
    expect(md).toContain('degrade_mode: fail_closed');
  });

  it('renders plan with branching', () => {
    const md = sm.renderPlanMd(planWithBranching());
    expect(md).toContain('## Branching');
    expect(md).toContain('- active_branch_id: dec1:branch_a');
    expect(md).toContain('- max_branches_per_decision: 5');
    expect(md).toContain('### Decisions');
    expect(md).toContain('1. dec1 — Pick approach');
    expect(md).toContain('   - active_branch_id: branch_a');
    expect(md).toContain('     - [active] branch_a — Approach A: Do A');
    expect(md).toContain('     - [candidate] branch_b — Approach B: Do B');
  });

  it('uses (unknown) for missing run_id and workflow_id', () => {
    const plan = basePlan({ run_id: undefined, workflow_id: undefined });
    delete plan.run_id;
    delete plan.workflow_id;
    const md = sm.renderPlanMd(plan);
    expect(md).toContain('- Run: (unknown)');
    expect(md).toContain('- Workflow: (unknown)');
  });

  it('uses (unknown) for empty-string run_id and workflow_id (Python or semantics)', () => {
    const plan = basePlan({ run_id: '', workflow_id: '' });
    const md = sm.renderPlanMd(plan);
    expect(md).toContain('- Run: (unknown)');
    expect(md).toContain('- Workflow: (unknown)');
  });

  it('omits Updated line when updated_at is missing', () => {
    const plan = basePlan();
    delete plan.updated_at;
    const md = sm.renderPlanMd(plan);
    expect(md).not.toContain('- Updated:');
  });
});

describe('Stage 3c: writePlanMd', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
    sm.ensureDirs();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes plan.md atomically and returns relative path', () => {
    const relPath = sm.writePlanMd(basePlan());
    expect(relPath).toBe(path.join('.nullius', 'plan.md'));
    const content = fs.readFileSync(path.join(tmpDir, '.nullius', 'plan.md'), 'utf-8');
    expect(content).toContain('# Plan (derived view)');
    expect(fs.existsSync(path.join(tmpDir, '.nullius', 'plan.md.tmp'))).toBe(false);
  });

  it('throws on invalid plan (validation runs before write)', () => {
    expect(() => sm.writePlanMd({ schema_version: 0, steps: [] } as Record<string, unknown>)).toThrow(/schema_version/);
    expect(fs.existsSync(path.join(tmpDir, '.nullius', 'plan.md'))).toBe(false);
  });
});

describe('Stage 3c: saveState with plan', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
    sm.ensureDirs();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates plan, sets plan_md_path, and derives plan.md on saveState', () => {
    const state = baseState({ plan: basePlan() });
    sm.saveState(state);
    expect(state.plan_md_path).toBe(path.join('.nullius', 'plan.md'));
    const stateJson = JSON.parse(fs.readFileSync(path.join(tmpDir, '.nullius', 'state.json'), 'utf-8'));
    expect(stateJson.plan_md_path).toBe(path.join('.nullius', 'plan.md'));
    const md = fs.readFileSync(path.join(tmpDir, '.nullius', 'plan.md'), 'utf-8');
    expect(md).toContain('# Plan (derived view)');
  });

  it('skips plan validation when plan is null', () => {
    const state = baseState({ plan: null });
    expect(() => sm.saveState(state)).not.toThrow();
    expect(fs.existsSync(path.join(tmpDir, '.nullius', 'plan.md'))).toBe(false);
  });

  it('throws on invalid plan in saveState', () => {
    const state = baseState({ plan: { schema_version: -1, steps: [] } });
    expect(() => sm.saveState(state)).toThrow(/schema_version/);
  });

  it('derives correct plan_md_path when NULLIUS_CONTROL_DIR is overridden', () => {
    const customDir = path.join(tmpDir, 'custom_state_dir');
    const origEnv = process.env['NULLIUS_CONTROL_DIR'];
    try {
      process.env['NULLIUS_CONTROL_DIR'] = customDir;
      const customSm = new StateManager(tmpDir);
      customSm.ensureDirs();
      const state = baseState({ plan: basePlan() });
      customSm.saveState(state);
      // plan_md_path should be relative to repoRoot (custom_state_dir/plan.md)
      expect(state.plan_md_path).toBe(path.relative(tmpDir, path.join(customDir, 'plan.md')));
      expect(fs.existsSync(path.join(customDir, 'plan.md'))).toBe(true);
    } finally {
      if (origEnv === undefined) delete process.env['NULLIUS_CONTROL_DIR'];
      else process.env['NULLIUS_CONTROL_DIR'] = origEnv;
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  it('skips plan validation when plan is an array (matching Python isinstance(plan, dict) guard)', () => {
    // In JS, typeof [] === 'object', so we need the Array.isArray guard
    const state = baseState({ plan: [] as unknown as Record<string, unknown> });
    expect(() => sm.saveState(state)).not.toThrow();
    expect(fs.existsSync(path.join(tmpDir, '.nullius', 'plan.md'))).toBe(false);
  });
});

describe('Stage 3c: saveStateWithLedger with plan', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
    sm.ensureDirs();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates plan and derives plan.md during saveStateWithLedger', () => {
    const state = baseState({ plan: basePlan(), run_status: 'running', run_id: 'r1' });
    sm.saveStateWithLedger(state, 'checkpoint', { details: {} });
    expect(state.plan_md_path).toBe(path.join('.nullius', 'plan.md'));
    expect(fs.existsSync(path.join(tmpDir, '.nullius', 'plan.md'))).toBe(true);
  });

  it('throws on invalid plan in saveStateWithLedger', () => {
    const state = baseState({ plan: { schema_version: 0, steps: [] } });
    expect(() => sm.saveStateWithLedger(state, 'checkpoint')).toThrow(/schema_version/);
  });
});

describe('Stage 3c: syncPlanCurrentStep', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sets matching step to in_progress and auto-completes other in_progress steps', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'Step 1', status: 'in_progress', expected_approvals: [], expected_outputs: [], recovery_notes: '', started_at: '2026-01-01T00:00:00Z', completed_at: null },
        { step_id: 's2', description: 'Step 2', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '', started_at: null, completed_at: null },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanCurrentStep(state, 's2', 'Step 2 title');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].status).toBe('completed');
    expect(steps[0].completed_at).toBeTruthy();
    expect(steps[1].status).toBe('in_progress');
    expect(steps[1].started_at).toBeTruthy();
    expect(steps[1].completed_at).toBeNull();
    expect((state.plan as Record<string, unknown>).current_step_id).toBe('s2');
  });

  it('appends new step if step_id not found', () => {
    const plan = basePlan({ steps: [] });
    const state = baseState({ plan });
    sm.syncPlanCurrentStep(state, 'new_step', 'New Step');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps).toHaveLength(1);
    expect(steps[0].step_id).toBe('new_step');
    expect(steps[0].status).toBe('in_progress');
    expect(steps[0].description).toBe('New Step');
  });

  it('does nothing when plan is null', () => {
    const state = baseState({ plan: null });
    sm.syncPlanCurrentStep(state, 's1', 'title');
    expect(state.plan).toBeNull();
  });

  it('sets description from title when step description is empty', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: '', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '' },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanCurrentStep(state, 's1', 'Title from caller');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].description).toBe('Title from caller');
  });

  it('does not overwrite existing started_at', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'x', status: 'completed', expected_approvals: [], expected_outputs: [], recovery_notes: '', started_at: '2025-01-01T00:00:00Z', completed_at: '2025-06-01T00:00:00Z' },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanCurrentStep(state, 's1', '');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].started_at).toBe('2025-01-01T00:00:00Z');
    expect(steps[0].status).toBe('in_progress');
  });

  it('initializes steps array when plan.steps is missing', () => {
    const plan = basePlan();
    delete (plan as Record<string, unknown>).steps;
    const state = baseState({ plan });
    sm.syncPlanCurrentStep(state, 's1', 'New');
    const steps = (state.plan as Record<string, unknown>).steps as unknown[];
    expect(steps).toHaveLength(1);
  });
});

describe('Stage 3c: syncPlanTerminal', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sets step to completed with completed_at', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'Step 1', status: 'in_progress', expected_approvals: [], expected_outputs: [], recovery_notes: '', started_at: '2026-01-01T00:00:00Z', completed_at: null },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanTerminal(state, 's1', '', 'completed');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].status).toBe('completed');
    expect(steps[0].completed_at).toBeTruthy();
  });

  it('sets step to failed with completed_at', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'Step 1', status: 'in_progress', expected_approvals: [], expected_outputs: [], recovery_notes: '' },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanTerminal(state, 's1', '', 'failed');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].status).toBe('failed');
    expect(steps[0].completed_at).toBeTruthy();
  });

  it('sets step to skipped without completed_at', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'Step 1', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '' },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanTerminal(state, 's1', '', 'skipped');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].status).toBe('skipped');
    expect(steps[0].completed_at).toBeFalsy();
  });

  it('appends new step if not found', () => {
    const plan = basePlan({ steps: [] });
    const state = baseState({ plan });
    sm.syncPlanTerminal(state, 'new_s', 'New Step', 'completed');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps).toHaveLength(1);
    expect(steps[0].step_id).toBe('new_s');
    expect(steps[0].status).toBe('completed');
    expect(steps[0].completed_at).toBeTruthy();
    expect(steps[0].started_at).toBeNull();
  });

  it('does nothing when plan is null', () => {
    const state = baseState({ plan: null });
    sm.syncPlanTerminal(state, 's1', 'title', 'completed');
    expect(state.plan).toBeNull();
  });

  it('does not overwrite existing completed_at', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'x', status: 'in_progress', expected_approvals: [], expected_outputs: [], recovery_notes: '', completed_at: '2025-06-01T00:00:00Z' },
      ],
    });
    const state = baseState({ plan });
    sm.syncPlanTerminal(state, 's1', '', 'completed');
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].completed_at).toBe('2025-06-01T00:00:00Z');
  });
});

describe('Stage 3c: checkpoint with plan step sync', () => {
  let tmpDir: string;
  let sm: StateManager;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    sm = new StateManager(tmpDir);
    sm.ensureDirs();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('syncs plan step when step_id is provided in checkpoint', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'Step 1', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '' },
      ],
    });
    writeState(tmpDir, baseState({ plan, run_status: 'running', run_id: 'r1' }));
    const state = sm.readState();
    sm.checkpoint(state, { step_id: 's1', step_title: 'Step 1' });
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].status).toBe('in_progress');
    expect((state.plan as Record<string, unknown>).current_step_id).toBe('s1');
  });

  it('does not sync plan when step_id is not provided', () => {
    const plan = basePlan({
      steps: [
        { step_id: 's1', description: 'Step 1', status: 'pending', expected_approvals: [], expected_outputs: [], recovery_notes: '' },
      ],
    });
    writeState(tmpDir, baseState({ plan, run_status: 'running', run_id: 'r1' }));
    const state = sm.readState();
    sm.checkpoint(state, { note: 'heartbeat only' });
    const steps = (state.plan as Record<string, unknown>).steps as Record<string, unknown>[];
    expect(steps[0].status).toBe('pending');
  });
});

import { executionHistoryReader } from '../computation/execution-history.js';
import { readWorkflowAcceptance } from '../workflow-acceptance.js';
import { listRunDirectories, readRunDirectoryInventory, readRunDirFor, resolveEvidencePath } from '../run-directories.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MutationProposalV1, SkillProposalV2 } from '@nullius/shared';
import { invalidParams } from '@nullius/shared';
import { readRunConclusion, readFinalConclusionsView, readResearchOutcomeProjectionView } from './final-conclusions.js';
import { conclusionHistory } from '../approval-packet.js';
import { stripCurrentStateBlock } from '../notebook-current-state.js';
import { readLearningViews } from './learning-summary.js';
import { readTeamSummaryView } from './team-summary.js';
import { deriveLedgerStatusFromOperatorEvent } from '../operator-read-model-summary.js';
import { readNulliusHarnessSentinelHealth } from '../nullius-harness-sentinel.js';
import { openDecisions, readDecisionsLedger, sortDecisionsByTimestamp } from '../decisions-ledger.js';
import { proposalArtifactKey, readCurrentProposal, decisionOverlayForFingerprint, mutationProposalFingerprint, skillProposalFingerprint } from '../proposal-decisions.js';
import { readProjectLocalNulliusLauncherHealth } from '../project-local-nullius.js';
import type { RunState } from '../types.js';
import { StateManager } from '../state-manager.js';
import { pauseFilePath, readJson, type ApprovalGateFilter } from './common.js';
import { TeamExecutionStateManager } from '../team-execution-storage.js';
import { buildTeamLiveStatusView } from '../team-execution-view.js';
import { buildTraceabilityView } from '../traceability-view.js';
import { escapesBase } from '../computation/path-safety.js';
import { readTaskBriefNavigation } from '../task-brief-navigation.js';

export type VisibleRunStatusFilter =
  | 'idle'
  | 'running'
  | 'awaiting_approval'
  | 'paused'
  | 'blocked'
  | 'needs_recovery'
  | 'rejected'
  | 'completed'
  | 'failed'
  | 'all';

export type ReadModelError = { code: string; message: string };

export type RunListEntry = {
  run_id: string;
  last_event: string;
  last_status: string;
  timestamp_utc: string;
  uri: string;
  relative_path?: string;
  historical_read_only?: boolean;
  ambiguous?: boolean;
};

type LedgerSnapshot = {
  exists: boolean;
  ledgerPath: string;
  events: Record<string, unknown>[];
  invalidLines: number;
};

export type ApprovalEntry = Record<string, unknown>;

const PROJECT_RECENT_RUN_LIMIT = 5;
const PROJECT_RECENT_DIGEST_SCAN_LIMIT = 50;
const ACTIVE_DIGEST_RUN_STATUSES = new Set([
  'running',
  'awaiting_approval',
  'paused',
  'blocked',
  'needs_recovery',
]);

type DigestProposalKind = 'repair' | 'skill' | 'optimize' | 'innovate';
const CURATED_WORKFLOW_OUTPUT_KEYS = ['topic_analysis', 'network_analysis', 'connection_scan'] as const;
type WorkflowOutputSource = 'state' | 'legacy_workflow_projection';
const RECOVERY_STARTUP_READ_ORDER = ['AGENTS.md', 'research_plan.md', 'project_index.md'] as const;
const RECOVERY_CONTEXT_SELECTION = 'Start at research_plan.md#Current Status and project_index.md; select task-relevant guidance and original sources. Read applicable charter/contract constraints and complete originals whenever verification requires them. recommended_files lists candidates, not a mandatory preload.';
const RECOVERY_RECOMMENDED_FILES = [
  ...RECOVERY_STARTUP_READ_ORDER,
  'project_charter.md',
  'research_contract.md',
  'research_guidance.md',
  'research_notebook.md',
] as const;
const PLAN_STEP_TERMINAL_STATUSES = new Set(['completed', 'skipped']);
const OPTIONAL_HOST_SURFACE_GUIDANCE_FILES = [
  'AGENTS.md',
  'project_index.md',
  'research_plan.md',
  'research_contract.md',
] as const;
const OPTIONAL_HOST_SURFACE_PATTERNS = [
  { path: 'prompts/', marker: 'prompts/' },
  { path: 'team/', marker: 'team/' },
  { path: 'research_team_config.json', marker: 'research_team_config.json' },
] as const;
const HUMAN_STATUS_ENTRY = 'research_plan.md#Current Status';
const RESEARCH_CONTRACT_RESIDUE_MARKERS = [
  '# research_contract.md (Template)',
  'run_team_cycle.sh --preflight-only',
  'fix_markdown_double_backslash_math.py --notes research_contract.md --in-place',
  'via [research_team_config.json](research_team_config.json)',
] as const;
const PROJECT_DATE_PATTERN = /(\d{4})-(\d{2})-(\d{2})/;
const ARTIFACT_RUN_DATE_PATTERN = /^(\d{4})(\d{2})(\d{2})(?:T\d{6}Z)?[-_.]/;
const RECOVERY_MANIFEST_FILENAMES = [
  'manifest.json',
  'summary.json',
  'final_conclusions_v1.json',
  'final_conclusions.json',
] as const;

function readLedgerSnapshotFromPath(ledgerPath: string): LedgerSnapshot {
  if (!fs.existsSync(ledgerPath)) {
    return { exists: false, ledgerPath, events: [], invalidLines: 0 };
  }

  const events: Record<string, unknown>[] = [];
  let invalidLines = 0;
  const lines = fs.readFileSync(ledgerPath, 'utf-8').split('\n').filter(line => line.trim().length > 0);
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event);
      else invalidLines += 1;
    } catch {
      invalidLines += 1;
    }
  }
  return { exists: true, ledgerPath, events, invalidLines };
}

function readLedgerSnapshot(projectRoot: string): LedgerSnapshot {
  return readLedgerSnapshotFromPath(new StateManager(projectRoot).ledgerPath);
}

// Historical scaffold-template lines (multiple template generations), kept so
// notebooks scaffolded by OLDER templates are still recognized as skeletons.
// Lines from the CURRENT template are read from the template source itself
// (see currentNotebookTemplateLines) so a template rewrite can never silently
// desynchronize this classifier again.
const RESEARCH_NOTEBOOK_TEMPLATE_LINES = new Set([
  '# research_notebook.md',
  'This file is the human-facing research notebook.',
  'Write narrative derivations, interpretation, figures, and references here.',
  'Organize it by the logic of the research problem, not by run date.',
  'Write dated run logs and raw step summaries in [research_plan.md](research_plan.md) or `artifacts/runs/<run_id>/`, then fold durable insights back into the sections below.',
  'Keep machine-stable gate structure in [research_contract.md](research_contract.md).',
  '## Goal',
  '- One-sentence objective:',
  '## Problem Statement',
  '- Core question:',
  '- Why it matters:',
  '- Current milestone:',
  '## Current Understanding',
  '- What is currently believed:',
  '- What is evidence-backed:',
  '- What is still hypothesis:',
  '## Question Map',
  '- Main questions:',
  '- Subquestions and dependencies:',
  '- What would change the direction:',
  '## Evidence Map',
  '- Core sources and what each establishes:',
  '- For important sources, record source form read (`latex_source`, `full_text_pdf`, `available_full_text`, `abstract_only`, or `unavailable`), sections/pages/equations/figures actually read, central equations and assumptions, what was not read and why, project relevance, limitations, and remaining gaps:',
  '- Candidate-only sources:',
  '- Known gaps in source reading:',
  '- Tool-use logs, metadata checks, download attempts, and API/MCP call details belong in [research_plan.md](research_plan.md) or `artifacts/runs/<run_id>/`, not in literature notes.',
  '## Conventions and Definitions',
  '- Terms, variables, and units:',
  '- Terms, variables, and units, written with LaTeX math for scientific notation rather than inline-code backticks:',
  '- Naming or representation choices:',
  '- Assumptions and scope boundaries:',
  '## Reasoning Threads',
  '- State assumptions explicitly.',
  '- Keep each reasoning thread under a stable conceptual heading.',
  '- Keep the reasoning readable; move machine-checkable pointers to [research_contract.md](research_contract.md).',
  '## Results',
  '- Key figures/tables:',
  '- Main takeaways:',
  '## Claims and Results',
  '- Result / claim IDs:',
  '- Evidence and artifact pointers:',
  '- Status: candidate, checked, blocked, or rejected',
  '## Open Questions',
  '## Uncertainties and Kill Criteria',
  '- What is still uncertain?',
  '- What would falsify the current direction?',
  '## References',
  '- Add stable links and local note pointers here as the project grows.',
  '## Change Log',
  '- <YYYY-MM-DD>: Scaffold created. Keep this section brief; put substantive research content in the logical sections above.',
]);

// A provider URI is opaque. A local artifact path is meaningful only
// within the run named by the orchestrator URI.
function artifactPathFromUri(uri: string, runId: string | null): string | null {
  const prefix = `orch://runs/${runId}/artifact/`;
  if (!runId || !uri.startsWith(prefix)) return null;
  try {
    const relative = decodeURIComponent(uri.slice(prefix.length));
    return relative && !path.isAbsolute(relative) && !escapesBase(path.normalize(relative)) ? relative : null;
  } catch { return null; }
}

// Lazily-read line set of the CURRENT notebook scaffold template — the same
// file `nullius init` renders (via project-contracts; see project-scaffold.ts
// for the sibling-path convention). Reading the source directly means a
// template rewrite updates this classifier automatically; on any read failure
// the historical hardcoded set above still covers older scaffolds.
let currentNotebookTemplateLinesCache: Set<string> | null = null;

function currentNotebookTemplateLines(): Set<string> {
  if (currentNotebookTemplateLinesCache !== null) return currentNotebookTemplateLinesCache;
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const templatePath = path.resolve(
      moduleDir,
      '../../../project-contracts/src/project_contracts/scaffold_templates/research_notebook.md',
    );
    const lines = fs.readFileSync(templatePath, 'utf-8')
      .split(/\r?\n/)
      .map((line: string) => line.trim())
      .filter((line: string) => line.length > 0);
    currentNotebookTemplateLinesCache = new Set(lines);
  } catch {
    currentNotebookTemplateLinesCache = new Set();
  }
  return currentNotebookTemplateLinesCache;
}

function hasSubstantiveResearchNotebook(projectRoot: string): boolean {
  const notebookPath = path.join(projectRoot, 'research_notebook.md');
  if (!fs.existsSync(notebookPath)) return false;
  try {
    // Historical machine blocks contain navigation, not authored research.
    // Current scaffolds are scientific outlines with no generated state block.
    const content = stripCurrentStateBlock(fs.readFileSync(notebookPath, 'utf-8'));
    const templateLines = currentNotebookTemplateLines();
    const lines = content
      .split(/\r?\n/)
      .map((line: string) => line.trim())
      .filter((line: string) => line.length > 0)
      .filter((line: string) => !line.startsWith('Project: '))
      .filter((line: string) => !line.startsWith('Last updated: '))
      .filter((line: string) => !(
        /^- \d{4}-\d{2}-\d{2}: Scaffold created\. Keep this section brief; put substantive research content in the logical sections above\.$/
          .test(line)
      ))
      .filter((line: string) => !RESEARCH_NOTEBOOK_TEMPLATE_LINES.has(line))
      .filter((line: string) => !templateLines.has(line));
    return lines.length > 0;
  } catch {
    return false;
  }
}

type RecoveryPlanFocus = {
  step_id: string | null;
  status: string | null;
  description: string | null;
  source: 'state.plan' | 'plan.md';
};

type RecoveryLedgerEvent = {
  event_type: string;
  timestamp_utc: string;
  derived_run_status: string;
  run_id: string | null;
  workflow_id: string | null;
};

function stateRecord(state: RunState): Record<string, unknown> {
  return state as unknown as Record<string, unknown>;
}

function readRecoveryRecommendedFiles(projectRoot: string): string[] {
  return RECOVERY_RECOMMENDED_FILES.filter((file) => {
    const filePath = path.join(projectRoot, file);
    if (file !== 'research_notebook.md') return fs.existsSync(filePath);
    return fs.existsSync(filePath) && hasSubstantiveResearchNotebook(projectRoot);
  });
}

function selectPlanFocusFromStatePlan(plan: Record<string, unknown>): RecoveryPlanFocus | null {
  const steps = Array.isArray(plan.steps)
    ? (plan.steps as unknown[])
      .filter((step): step is Record<string, unknown> => Boolean(step) && typeof step === 'object' && !Array.isArray(step))
    : [];
  if (steps.length === 0) {
    return null;
  }

  const currentStepId = typeof plan.current_step_id === 'string' && plan.current_step_id.length > 0
    ? plan.current_step_id
    : null;
  const focusedStep = (currentStepId
    ? steps.find(step => step.step_id === currentStepId)
    : null)
    ?? steps.find((step) => {
      const status = typeof step.status === 'string' ? step.status : null;
      return status === null || !PLAN_STEP_TERMINAL_STATUSES.has(status);
    })
    ?? steps[0]
    ?? null;
  if (!focusedStep) return null;
  return {
    step_id: typeof focusedStep.step_id === 'string' ? focusedStep.step_id : null,
    status: typeof focusedStep.status === 'string' ? focusedStep.status : null,
    description: typeof focusedStep.description === 'string' ? focusedStep.description : null,
    source: 'state.plan',
  };
}

function selectPlanFocusFromPlanMd(projectRoot: string, state: RunState): RecoveryPlanFocus | null {
  const planMdPath = new StateManager(projectRoot).planMdPath;
  if (!fs.existsSync(planMdPath)) return null;
  const stepPattern = /^\d+\.\s+\[([^\]]+)\]\s+(.+?)\s+[—-]\s+(.*)$/u;
  try {
    const lines = fs.readFileSync(planMdPath, 'utf-8').split(/\r?\n/);
    if (!state.run_id || !state.workflow_id
      || !lines.includes(`- Run: ${state.run_id}`) || !lines.includes(`- Workflow: ${state.workflow_id}`)) return null;
    const steps = lines
      .map((line) => line.match(stepPattern))
      .filter((match): match is RegExpMatchArray => match !== null)
      .map((match) => ({
        status: match[1]?.trim() || null,
        step_id: match[2]?.trim() || null,
        description: match[3]?.trim() || null,
      }));
    if (steps.length === 0) {
      return null;
    }
    const focusedStep = steps.find((step) => {
      const status = step.status;
      return status === null || !PLAN_STEP_TERMINAL_STATUSES.has(status);
    }) ?? steps[0] ?? null;
    if (!focusedStep) return null;
    return {
      ...focusedStep,
      source: 'plan.md',
    };
  } catch {
    return null;
  }
}

// Severity is derived from the surface and the warning code — never supplied
// by the entry — and stamped centrally at assembly so no present or future
// entry ships without it. Two values exist:
// - 'advisory': a recoverable observation about auxiliary/derived state.
//   Record it and keep working; never a stop condition.
// - 'repair': the runtime plumbing wants its named repair_command run (cheap
//   and self-contained), after which work continues. Not a stop-and-escalate
//   condition either.
// Stop conditions live elsewhere entirely: non-null error fields and failed
// machine gates. The authoritative surfaces for the two repair conditions are
// the structured health objects (recovery_context.control_files.harness.valid,
// recovery_context.control_files.project_local_launcher.healthy); their
// warning-array entries are echoes that carry the repair command.
const REPAIR_WARNING_CODES = new Set([
  'PROJECT_LOCAL_FALLBACK_UNHEALTHY',
  'NULLIUS_HARNESS_SENTINEL_INVALID',
]);

function markWarningSeverity(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  return entries.map(entry => ({
    ...entry,
    severity: REPAIR_WARNING_CODES.has(String(entry.code)) ? 'repair' : 'advisory',
  }));
}

// project_surface_drift.issues carries observations only — uniformly advisory.
function markAdvisory(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  return entries.map(entry => ({ ...entry, severity: 'advisory' }));
}

function readLatestLedgerEvent(projectRoot: string, preferredRunId: string | null, ledgerSnapshot = readLedgerSnapshot(projectRoot)): {
  latest_event: RecoveryLedgerEvent | null;
  warnings: Record<string, unknown>[];
} {
  if (!ledgerSnapshot.exists) {
    return { latest_event: null, warnings: [] };
  }

  const warnings: Record<string, unknown>[] = [];
  const runStatuses = new Map<string, string>();
  let latestEventOverall: RecoveryLedgerEvent | null = null;
  let latestEventForRun: RecoveryLedgerEvent | null = null;
  for (const event of ledgerSnapshot.events) {
    const eventType = typeof event.event_type === 'string' ? event.event_type : null;
    const runId = typeof event.run_id === 'string' ? event.run_id : null;
    if (!eventType) continue;
    const details = event.details && typeof event.details === 'object'
      ? event.details as Record<string, unknown>
      : {};
    const previousStatus = runId ? (runStatuses.get(runId) ?? 'unknown') : 'unknown';
    const { status } = deriveLedgerStatusFromOperatorEvent(eventType, details, previousStatus);
    if (runId) {
      runStatuses.set(runId, status);
    }
    const normalizedEvent = {
      event_type: eventType,
      timestamp_utc: typeof event.ts === 'string'
        ? event.ts
        : (typeof event.timestamp_utc === 'string' ? event.timestamp_utc : ''),
      derived_run_status: status,
      run_id: runId,
      workflow_id: typeof event.workflow_id === 'string' ? event.workflow_id : null,
    };
    latestEventOverall = normalizedEvent;
    if (preferredRunId && runId === preferredRunId) {
      latestEventForRun = normalizedEvent;
    }
  }

  if (ledgerSnapshot.invalidLines > 0) {
    warnings.push({
      code: 'RECOVERY_LEDGER_PARSE_ERROR',
      message: `Skipped ${ledgerSnapshot.invalidLines} invalid ledger line(s) while deriving recovery_context.`,
      ledger_path: path.join('.nullius', 'ledger.jsonl'),
    });
  }
  return {
    latest_event: latestEventForRun ?? latestEventOverall,
    warnings,
  };
}


// Commit-as-memory aging check: tracked modifications sitting uncommitted
// while the last commit ages past the threshold mean completed work exists
// only in one working tree — a kill or crash loses it, and evidence pinned
// by hash in review records cannot be recovered from history. Read-only,
// best-effort: any git failure (not a repo, no git, no commits yet) yields
// null and never degrades the status receipt itself.
const UNCOMMITTED_WORK_AGING_THRESHOLD_HOURS = 6;

function readUncommittedWorkAging(
  projectRoot: string,
): { modified_tracked_entries: number; head_age_hours: number } | null {
  // --no-optional-locks + fsmonitor off keep the probe genuinely read-only
  // (plain `git status` may refresh the index under an optional lock and can
  // invoke a repository-configured fsmonitor hook); the trailing `.` pathspec
  // scopes the count to the project subtree, so a project root nested inside
  // a larger repository is not charged with the enclosing repository's dirt;
  // submodules dirty only from untracked content are ignored, so the
  // tracked-only contract holds through submodule boundaries too.
  const git = (args: string[]): string =>
    execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', projectRoot, ...args], {
      encoding: 'utf-8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  try {
    if (git(['rev-parse', '--is-inside-work-tree']).trim() !== 'true') return null;
    const modified = git([
      'status',
      '--porcelain',
      '--untracked-files=no',
      '--ignore-submodules=untracked',
      '--',
      '.',
    ])
      .split('\n')
      .filter(line => line.trim().length > 0).length;
    if (modified === 0) return null;
    const headEpoch = Number.parseInt(git(['log', '-1', '--format=%ct']).trim(), 10);
    if (!Number.isFinite(headEpoch)) return null;
    const ageHours = (Date.now() / 1000 - headEpoch) / 3600;
    if (ageHours < UNCOMMITTED_WORK_AGING_THRESHOLD_HOURS) return null;
    return { modified_tracked_entries: modified, head_age_hours: Math.round(ageHours * 10) / 10 };
  } catch {
    return null;
  }
}

function readRecoveryContextView(
  projectRoot: string,
  state: RunState,
  ledgerSnapshot = readLedgerSnapshot(projectRoot),
  options: { skipWorkingTreeChecks?: boolean } = {},
): Record<string, unknown> {
  const rawState = stateRecord(state);
  const launcherHealth = readProjectLocalNulliusLauncherHealth(projectRoot);
  const harnessSentinel = readNulliusHarnessSentinelHealth(projectRoot);
  const controlFiles = {
    harness: {
      ...harnessSentinel,
    },
    state_json: {
      path: path.join('.nullius', 'state.json').split(path.sep).join('/'),
      exists: fs.existsSync(path.join(projectRoot, '.nullius', 'state.json')),
    },
    plan_md: {
      path: path.join('.nullius', 'plan.md').split(path.sep).join('/'),
      exists: fs.existsSync(path.join(projectRoot, '.nullius', 'plan.md')),
    },
    ledger_jsonl: {
      path: path.join('.nullius', 'ledger.jsonl').split(path.sep).join('/'),
      exists: fs.existsSync(path.join(projectRoot, '.nullius', 'ledger.jsonl')),
    },
    project_local_launcher: {
      ...launcherHealth,
    },
  };
  const warnings: Record<string, unknown>[] = [];
  if (launcherHealth.exists && !launcherHealth.healthy) {
    warnings.push({
      code: 'PROJECT_LOCAL_FALLBACK_UNHEALTHY',
      message: launcherHealth.message,
      issue_code: launcherHealth.issue_code,
      repair_command: launcherHealth.repair_command,
      missing_paths: launcherHealth.missing_paths,
    });
  }
  if (harnessSentinel.exists && !harnessSentinel.valid) {
    warnings.push({
      code: 'NULLIUS_HARNESS_SENTINEL_INVALID',
      message: harnessSentinel.message,
      issue_code: harnessSentinel.issue_code,
      repair_command: 'nullius init --runtime-only',
    });
  }
  // Fleet aggregation discards recovery warnings — skip the git probe there
  // rather than paying three subprocesses per project for output nobody reads.
  const uncommittedAging = options.skipWorkingTreeChecks ? null : readUncommittedWorkAging(projectRoot);
  if (uncommittedAging) {
    warnings.push({
      code: 'UNCOMMITTED_WORK_AGING',
      message:
        `${uncommittedAging.modified_tracked_entries} tracked change entr(y/ies) are not represented ` +
        `in the current branch history, whose last commit is ${uncommittedAging.head_age_hours}h old. ` +
        'Work absent from that history cannot be recovered from it; review records pinning hashes of ' +
        'such content have no referent there. Commit each completed stage as cross-session memory.',
      modified_tracked_entries: uncommittedAging.modified_tracked_entries,
      head_age_hours: uncommittedAging.head_age_hours,
      threshold_hours: UNCOMMITTED_WORK_AGING_THRESHOLD_HOURS,
    });
  }
  const stateRunId = typeof rawState.run_id === 'string' ? rawState.run_id : null;
  const stateWorkflowId = typeof rawState.workflow_id === 'string' ? rawState.workflow_id : null;
  const stateRunStatus = typeof rawState.run_status === 'string' ? rawState.run_status : null;
  const stateCurrentStep = rawState.current_step && typeof rawState.current_step === 'object' && !Array.isArray(rawState.current_step)
    ? rawState.current_step
    : null;
  const statePendingApproval = rawState.pending_approval && typeof rawState.pending_approval === 'object' && !Array.isArray(rawState.pending_approval)
    ? rawState.pending_approval
    : null;
  const stateNotes = typeof rawState.notes === 'string' ? rawState.notes : null;
  const ledger = readLatestLedgerEvent(projectRoot, stateRunId, ledgerSnapshot);
  warnings.push(...ledger.warnings);

  let currentRunSource: 'state' | 'state+ledger' | 'ledger' | 'unavailable' = 'state';
  const currentRun = {
    run_id: stateRunId ?? ledger.latest_event?.run_id ?? null,
    workflow_id: stateWorkflowId ?? ledger.latest_event?.workflow_id ?? null,
    run_status: stateRunStatus ?? ledger.latest_event?.derived_run_status ?? null,
    current_step: stateCurrentStep,
    pending_approval: statePendingApproval,
    notes: stateNotes,
    source: 'state' as string,
  };
  if (!stateRunStatus && ledger.latest_event?.derived_run_status) {
    currentRunSource = stateRunId || stateWorkflowId || stateCurrentStep || statePendingApproval || stateNotes ? 'state+ledger' : 'ledger';
    warnings.push({
      code: 'RECOVERY_RUN_STATUS_FROM_LEDGER',
      message: 'recovery_context.current_run.run_status was derived from the latest ledger event because state.run_status is unavailable.',
      ledger_event_type: ledger.latest_event.event_type,
    });
  }
  if (!stateRunId && ledger.latest_event?.run_id) {
    currentRunSource = currentRunSource === 'state' ? 'state+ledger' : currentRunSource;
    warnings.push({
      code: 'RECOVERY_RUN_ID_FROM_LEDGER',
      message: 'recovery_context.current_run.run_id was derived from the latest ledger event because state.run_id is unavailable.',
      ledger_event_type: ledger.latest_event.event_type,
    });
  }
  if (!currentRun.run_id && !currentRun.workflow_id && !currentRun.run_status && !currentRun.current_step && !currentRun.pending_approval && !currentRun.notes) {
    currentRunSource = 'unavailable';
    warnings.push({
      code: 'RECOVERY_CURRENT_RUN_UNAVAILABLE',
      message: 'recovery_context.current_run could not derive any runtime fields from state.json or ledger.jsonl.',
    });
  }
  currentRun.source = currentRunSource;

  const statePlan = rawState.plan && typeof rawState.plan === 'object' && !Array.isArray(rawState.plan)
    ? rawState.plan as Record<string, unknown>
    : null;
  let planFocus = statePlan ? selectPlanFocusFromStatePlan(statePlan) : null;
  if (!planFocus) {
    planFocus = selectPlanFocusFromPlanMd(projectRoot, state);
    if (planFocus) {
      warnings.push({
        code: 'RECOVERY_PLAN_FOCUS_FROM_PLAN_MD',
        message: 'recovery_context.plan_focus was derived from .nullius/plan.md because state.plan is unavailable or incomplete.',
        plan_md_path: controlFiles.plan_md.path,
      });
    } else if (!statePlan && state.execution_mode !== 'file') {
      // In declared file-mode the engine plan is expected to be unused (plan
      // truth lives in research_plan.md), so "plan_focus unavailable" is not a
      // warning there — it was the standing complaint of real file-mode
      // projects that this line fired on every reconnect.
      warnings.push({
        code: 'RECOVERY_PLAN_FOCUS_UNAVAILABLE',
        message: 'recovery_context.plan_focus could not be derived from state.plan or .nullius/plan.md.',
      });
    }
  }
  const recommendedFiles = readRecoveryRecommendedFiles(projectRoot);
  if (recommendedFiles.length === 0) {
    warnings.push({
      code: 'RECOVERY_GUIDANCE_FILES_UNAVAILABLE',
      message: 'recovery_context.recommended_files is empty because no checked-in recovery documents are currently present in this project root.',
    });
  }

  return {
    status_commands: {
      canonical: 'nullius status --json',
      project_local_fallback: launcherHealth.healthy ? `${launcherHealth.path} status --json` : null,
      harness_entrypoint: harnessSentinel.valid && harnessSentinel.payload
        ? harnessSentinel.payload.project_local_status_command
        : null,
    },
    control_files: controlFiles,
    current_run: currentRun,
    plan_focus: planFocus,
    latest_ledger_event: ledger.latest_event,
    human_status_entry: HUMAN_STATUS_ENTRY,
    context_selection: RECOVERY_CONTEXT_SELECTION,
    recommended_files: recommendedFiles,
    derivation_warnings: markWarningSeverity(warnings),
  };
}

function ownsWorkflowOutput(state: RunState, key: string): boolean {
  const output = state.workflow_outputs?.[key];
  return Boolean(state.run_id && state.workflow_id && output?.run_id === state.run_id && output.workflow_id === state.workflow_id);
}

/** Preserve unbound entries for inspection without granting them current-run ownership. */
export function workflowOutputInventory(state: RunState) {
  const entries = Object.entries(state.workflow_outputs ?? {});
  const historical = entries.filter(([key]) => !ownsWorkflowOutput(state, key));
  const current = entries.filter(([key]) => ownsWorkflowOutput(state, key));
  const artifacts = { ...state.artifacts };
  for (const [key, output] of entries) {
    if (!ownsWorkflowOutput(state, key) || output.artifact_uri !== artifacts[key]) delete artifacts[key];
  }
  return {
    artifacts,
    workflow_outputs: Object.fromEntries(current),
    historical_workflow_outputs: Object.fromEntries(historical),
  };
}

function readCurrentRunWorkflowOutputsView(projectRoot: string, state: RunState, ledgerSnapshot = readLedgerSnapshot(projectRoot)): {
  current_run_workflow_outputs: Record<string, unknown> | null;
  current_run_workflow_outputs_error: Record<string, unknown> | null;
  current_run_workflow_outputs_source: WorkflowOutputSource | null;
  legacy_workflow_projection: Record<string, unknown> | null;
} {
  try { if (state.run_id) readRunDirFor(projectRoot, state.run_id); } catch (error) {
    return { current_run_workflow_outputs: null, current_run_workflow_outputs_error: {
      code: 'RUN_EVIDENCE_UNAVAILABLE', message: error instanceof Error ? error.message : String(error),
    }, current_run_workflow_outputs_source: null, legacy_workflow_projection: null };
  }
  const outputs = state.workflow_outputs ?? {};
  const entries = Object.entries(outputs);
  if (entries.length === 0) {
    return readLegacyWorkflowOutputsView(projectRoot, state, ledgerSnapshot);
  }

  const picked: Record<string, unknown> = {};
  const errors: Record<string, unknown>[] = [];
  const orderedKeys = [
    ...CURATED_WORKFLOW_OUTPUT_KEYS.filter(key => outputs[key]),
    ...entries
      .map(([key]) => key)
      .filter(key => !(CURATED_WORKFLOW_OUTPUT_KEYS as readonly string[]).includes(key)),
  ];
  // Keep this view compact and agent-oriented; the raw inventory remains in state.workflow_outputs.
  for (const key of orderedKeys) {
    const output = outputs[key];
    if (!output) continue;
    const runtimeStatus = typeof output.runtime_status === 'string' ? output.runtime_status : null;
    const artifactUri = typeof output.artifact_uri === 'string' ? output.artifact_uri : null;
    const summaryText = typeof output.summary_text === 'string' ? output.summary_text : null;
    if (!runtimeStatus) {
      errors.push({
        code: 'WORKFLOW_OUTPUT_INVALID',
        output_key: key,
        message: `workflow output ${key} is missing runtime_status`,
      });
      continue;
    }
    if (!ownsWorkflowOutput(state, key)) continue;
    picked[key] = {
      status: runtimeStatus,
      artifact_path: artifactUri ? artifactPathFromUri(artifactUri, state.run_id) : null,
      artifact_uri: artifactUri,
      summary: summaryText,
      reason_code: typeof output.reason_code === 'string' ? output.reason_code : null,
      recoverable: output.recoverable === true,
    };
  }

  const stateError = errors.length > 0
    ? {
        code: 'CURRENT_RUN_WORKFLOW_OUTPUTS_PARTIAL',
        message: `Built current_run_workflow_outputs with ${errors.length} invalid output entr${errors.length === 1 ? 'y' : 'ies'}.`,
        curated_output_keys: [...CURATED_WORKFLOW_OUTPUT_KEYS],
        workflow_output_keys: entries.map(([key]) => key),
        output_errors: errors,
      }
    : null;
  if (Object.keys(picked).length > 0) {
    return {
      current_run_workflow_outputs: picked,
      current_run_workflow_outputs_error: stateError,
      current_run_workflow_outputs_source: 'state',
      legacy_workflow_projection: null,
    };
  }

  const legacy = readLegacyWorkflowOutputsView(projectRoot, state, ledgerSnapshot);
  if (legacy.current_run_workflow_outputs) {
    const mergedErrors = [
      ...(stateError?.output_errors as Record<string, unknown>[] | undefined ?? []),
      ...(legacy.current_run_workflow_outputs_error && Array.isArray((legacy.current_run_workflow_outputs_error as Record<string, unknown>).output_errors)
        ? (legacy.current_run_workflow_outputs_error as Record<string, unknown>).output_errors as Record<string, unknown>[]
        : []),
    ];
    return {
      current_run_workflow_outputs: legacy.current_run_workflow_outputs,
      current_run_workflow_outputs_error: mergedErrors.length > 0
        ? {
            code: 'CURRENT_RUN_WORKFLOW_OUTPUTS_PARTIAL',
            message: `Fell back to legacy workflow projection after ${mergedErrors.length} workflow output issue(s).`,
            curated_output_keys: [...CURATED_WORKFLOW_OUTPUT_KEYS],
            output_errors: mergedErrors,
            fallback_source: 'legacy_workflow_projection',
          }
        : stateError,
      current_run_workflow_outputs_source: legacy.current_run_workflow_outputs_source,
      legacy_workflow_projection: legacy.legacy_workflow_projection,
    };
  }

  return {
    current_run_workflow_outputs: null,
    current_run_workflow_outputs_error: stateError ?? legacy.current_run_workflow_outputs_error,
    current_run_workflow_outputs_source: null,
    legacy_workflow_projection: null,
  };
}

function readWorkflowArtifactRecord(filePath: string): {
  summary: string | null;
  reasonCode: string | null;
  recoverable: boolean;
  error: Record<string, unknown> | null;
} {
  try {
    const parsed = readJson(filePath) as Record<string, unknown>;
    const summary = typeof parsed.summary === 'string'
      ? parsed.summary
      : (typeof parsed.message === 'string' ? parsed.message : null);
    const reasonCode = typeof parsed.reason === 'string' ? parsed.reason : null;
    const status = typeof parsed.status === 'string' ? parsed.status : null;
    return {
      summary,
      reasonCode,
      recoverable: status === 'skipped' && reasonCode === 'no_input_recids',
      error: null,
    };
  } catch (error) {
    return {
      summary: null,
      reasonCode: null,
      recoverable: false,
      error: {
        code: 'LEGACY_WORKFLOW_ARTIFACT_INVALID',
        message: error instanceof Error ? error.message : String(error),
        artifact_path: filePath,
      },
    };
  }
}

function stepArtifactKeyMap(state: RunState): Map<string, string> {
  const map = new Map<string, string>();
  const steps = Array.isArray(state.plan?.steps) ? state.plan.steps : [];
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
    const step = rawStep as Record<string, unknown>;
    const stepId = typeof step.step_id === 'string' ? step.step_id : null;
    const execution = step.execution && typeof step.execution === 'object' && !Array.isArray(step.execution)
      ? step.execution as Record<string, unknown>
      : null;
    const consumerHints = execution?.consumer_hints && typeof execution.consumer_hints === 'object' && !Array.isArray(execution.consumer_hints)
      ? execution.consumer_hints as Record<string, unknown>
      : null;
    const artifactKey = typeof consumerHints?.artifact === 'string' && consumerHints.artifact.trim()
      ? consumerHints.artifact.trim()
      : stepId;
    if (stepId && artifactKey) {
      map.set(stepId, artifactKey);
    }
  }
  return map;
}

function readLegacyWorkflowOutputsView(projectRoot: string, state: RunState, ledgerSnapshot = readLedgerSnapshot(projectRoot)): {
  current_run_workflow_outputs: Record<string, unknown> | null;
  current_run_workflow_outputs_error: Record<string, unknown> | null;
  current_run_workflow_outputs_source: WorkflowOutputSource | null;
  legacy_workflow_projection: Record<string, unknown> | null;
} {
  const runId = typeof state.run_id === 'string' ? state.run_id : null;
  if (!runId) {
    return {
      current_run_workflow_outputs: null,
      current_run_workflow_outputs_error: null,
      current_run_workflow_outputs_source: null,
      legacy_workflow_projection: null,
    };
  }

  const artifactKeyByStepId = stepArtifactKeyMap(state);
  const legacyOutputs = new Map<string, Record<string, unknown>>();
  const errors: Record<string, unknown>[] = [];
  for (const event of ledgerSnapshot.events) {
    if (event.run_id !== runId || !state.workflow_id || event.workflow_id !== state.workflow_id) continue;
    const eventType = typeof event.event_type === 'string' ? event.event_type : '';
    if (eventType === 'workflow_plan_resolved' || eventType === 'initialized') {
      legacyOutputs.clear();
      continue;
    }
    if (!['workflow_step_completed', 'workflow_step_skipped', 'workflow_step_failed'].includes(eventType)) continue;
    const details = event.details && typeof event.details === 'object' && !Array.isArray(event.details)
      ? event.details as Record<string, unknown>
      : {};
    const stepId = typeof event.step_id === 'string' ? event.step_id : null;
    const artifactKey = typeof details.artifact_key === 'string'
      ? details.artifact_key
      : (stepId ? artifactKeyByStepId.get(stepId) ?? stepId : null);
    if (!artifactKey) continue;

    const runtimeStatus = typeof details.runtime_status === 'string'
      ? details.runtime_status
      : (eventType === 'workflow_step_completed'
        ? 'completed'
        : (eventType === 'workflow_step_skipped' ? 'skipped' : 'failed'));
    let artifactUri = typeof details.artifact_uri === 'string' ? details.artifact_uri : null;
    let artifactPath = artifactUri ? artifactPathFromUri(artifactUri, runId) : null;
    let summary = typeof details.error === 'string'
      ? details.error
      : `legacy projection rebuilt from ${eventType}`;
    let reasonCode = typeof details.reason_code === 'string' ? details.reason_code : null;
    let recoverable = details.recoverable === true;

    const runDir = readRunDirFor(projectRoot, runId);
    const candidates = artifactPath ? [artifactPath]
      : !artifactUri && path.basename(artifactKey) === artifactKey && stepId && path.basename(stepId) === stepId
        ? [`workflow_steps/${stepId}.json`, `${artifactKey}.json`] : [];
    let existingArtifactPath: string | undefined;
    try {
      existingArtifactPath = candidates.map(file => resolveEvidencePath(runDir, file)).find(file => fs.existsSync(file));
    } catch (error) {
      errors.push({ code: 'WORKFLOW_ARTIFACT_UNAVAILABLE', message: String(error), output_key: artifactKey });
    }
    if (!artifactUri && existingArtifactPath) {
      artifactPath = relativeArtifactPathForRun(projectRoot, runId, existingArtifactPath);
      artifactUri = `orch://runs/${runId}/artifact/${artifactPath}`;
    }
    if (existingArtifactPath && existingArtifactPath.endsWith('.json')) {
      const artifactRecord = readWorkflowArtifactRecord(existingArtifactPath);
      if (artifactRecord.summary) summary = artifactRecord.summary;
      if (artifactRecord.reasonCode) reasonCode = artifactRecord.reasonCode;
      if (artifactRecord.recoverable) recoverable = true;
      if (artifactRecord.error) errors.push(artifactRecord.error);
    }
    legacyOutputs.set(artifactKey, {
      status: runtimeStatus,
      artifact_path: artifactPath,
      artifact_uri: artifactUri,
      summary,
      reason_code: reasonCode,
      recoverable,
    });
  }

  const legacyEntries = [...legacyOutputs.entries()];
  const orderedKeys = [
    ...CURATED_WORKFLOW_OUTPUT_KEYS.filter(key => legacyOutputs.has(key)),
    ...legacyEntries
      .map(([key]) => key)
      .filter(key => !(CURATED_WORKFLOW_OUTPUT_KEYS as readonly string[]).includes(key)),
  ];
  const outputs = Object.fromEntries(orderedKeys.map(key => [key, legacyOutputs.get(key)]));
  if (Object.keys(outputs).length === 0) {
    return {
      current_run_workflow_outputs: null,
      current_run_workflow_outputs_error: errors.length > 0
        ? {
            code: 'LEGACY_WORKFLOW_PROJECTION_PARTIAL',
            message: `Legacy workflow projection encountered ${errors.length} artifact read error(s).`,
            output_errors: errors,
          }
        : null,
      current_run_workflow_outputs_source: null,
      legacy_workflow_projection: null,
    };
  }
  return {
    current_run_workflow_outputs: outputs,
    current_run_workflow_outputs_error: errors.length > 0
      ? {
          code: 'LEGACY_WORKFLOW_PROJECTION_PARTIAL',
          message: `Legacy workflow projection encountered ${errors.length} artifact read error(s).`,
          output_errors: errors,
        }
      : null,
    current_run_workflow_outputs_source: 'legacy_workflow_projection',
    legacy_workflow_projection: {
      run_id: runId,
      rebuilt_from: ['ledger', 'artifacts/runs/<run_id>'],
      outputs,
    },
  };
}

function relativeArtifactPathForRun(projectRoot: string, runId: string, filePath: string): string {
  return path.relative(readRunDirFor(projectRoot, runId), filePath).split(path.sep).join('/');
}

function readResumeContextView(projectRoot: string, state: RunState, workflowOutputKeys: string[]): Record<string, unknown> {
  // Startup navigation is deliberately small. Available source documents are
  // candidates for the current task, not instructions to preload every file.
  const readOrder = [...RECOVERY_STARTUP_READ_ORDER];
  const recommendedFiles = readRecoveryRecommendedFiles(projectRoot);
  return {
    read_order: readOrder,
    context_selection: RECOVERY_CONTEXT_SELECTION,
    status_command: 'nullius status --json',
    current_run_id: state.run_id,
    run_status: state.run_status,
    plan_md_path: state.plan_md_path,
    workflow_output_keys: workflowOutputKeys,
    curated_workflow_output_keys: [...CURATED_WORKFLOW_OUTPUT_KEYS],
    workflow_handoff_contracts: readWorkflowHandoffContracts(state),
    human_status_entry: HUMAN_STATUS_ENTRY,
    recommended_files: recommendedFiles,
  };
}

function readWorkflowHandoffContracts(state: RunState): Record<string, unknown> {
  const steps = Array.isArray(state.plan?.steps) ? state.plan.steps : [];
  const contracts: Record<string, unknown> = {};
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
    const step = rawStep as Record<string, unknown>;
    const stepId = typeof step.step_id === 'string' && step.step_id.trim()
      ? step.step_id.trim()
      : null;
    const execution = step.execution && typeof step.execution === 'object' && !Array.isArray(step.execution)
      ? step.execution as Record<string, unknown>
      : null;
    const consumerHints = execution?.consumer_hints && typeof execution.consumer_hints === 'object' && !Array.isArray(execution.consumer_hints)
      ? execution.consumer_hints as Record<string, unknown>
      : null;
    if (!stepId || !consumerHints) continue;

    const searchDepthContract = consumerHints.search_depth_contract && typeof consumerHints.search_depth_contract === 'object' && !Array.isArray(consumerHints.search_depth_contract)
      ? consumerHints.search_depth_contract as Record<string, unknown>
      : null;
    const readingHandoffContract = consumerHints.reading_handoff_contract && typeof consumerHints.reading_handoff_contract === 'object' && !Array.isArray(consumerHints.reading_handoff_contract)
      ? consumerHints.reading_handoff_contract as Record<string, unknown>
      : null;
    const literatureSaturationContract = consumerHints.literature_saturation_contract && typeof consumerHints.literature_saturation_contract === 'object' && !Array.isArray(consumerHints.literature_saturation_contract)
      ? consumerHints.literature_saturation_contract as Record<string, unknown>
      : null;
    if (!searchDepthContract && !readingHandoffContract && !literatureSaturationContract) continue;

    const artifactKey = typeof consumerHints.artifact === 'string' && consumerHints.artifact.trim()
      ? consumerHints.artifact.trim()
      : stepId;
    contracts[artifactKey] = {
      step_id: stepId,
      artifact_key: artifactKey,
      ...(searchDepthContract ? { search_depth_contract: searchDepthContract } : {}),
      ...(literatureSaturationContract ? { literature_saturation_contract: literatureSaturationContract } : {}),
      ...(readingHandoffContract ? { reading_handoff_contract: readingHandoffContract } : {}),
    };
  }
  return contracts;
}

function normalizeProjectDate(raw: string): string | null {
  const match = raw.match(PROJECT_DATE_PATTERN);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function artifactRunDateFromId(runId: string): string | null {
  const match = runId.match(ARTIFACT_RUN_DATE_PATTERN);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function latestIsoDate(values: Array<string | null>): string | null {
  const dates = values.filter((value): value is string => Boolean(value));
  return dates.length > 0 ? dates.sort().at(-1) ?? null : null;
}

function datedRunDirectories(projectRoot: string): Array<{ run_id: string; date: string; rel_dir: string }> {
  const runs = listRunDirectories(projectRoot).flatMap(entry => {
    const date = artifactRunDateFromId(entry.run_id);
    return date ? [{ run_id: entry.run_id, date, rel_dir: entry.relative_path }] : [];
  });
  return runs.sort((a, b) => a.date === b.date ? a.run_id.localeCompare(b.run_id) : a.date.localeCompare(b.date));
}

function researchPlanLastUpdatedIssue(projectRoot: string): Record<string, unknown> | null {
  const researchPlanPath = path.join(projectRoot, 'research_plan.md');
  if (!fs.existsSync(researchPlanPath)) return null;
  const text = fs.readFileSync(researchPlanPath, 'utf-8');
  const lastUpdatedLine = text.split('\n').find(line => /^Last updated:/i.test(line.trim()));
  const lastUpdated = lastUpdatedLine ? normalizeProjectDate(lastUpdatedLine) : null;
  if (!lastUpdated) return null;

  const progressDates = [...text.matchAll(/^\s*-\s*(\d{4}-\d{2}-\d{2})\b/gm)].map(match => match[1] ?? null);
  const latestProgressDate = latestIsoDate(progressDates);
  const latestRun = datedRunDirectories(projectRoot).at(-1) ?? null;
  const latestObservedDate = latestIsoDate([latestProgressDate, latestRun?.date ?? null]);
  if (!latestObservedDate || latestObservedDate <= lastUpdated) return null;

  return {
    code: 'RESEARCH_PLAN_LAST_UPDATED_STALE',
    path: 'research_plan.md',
    message: 'research_plan.md has a Last updated date older than dated progress or run evidence, so reconnecting agents may under-trust or misread the current project state.',
    recommended_action: 'refresh_current_status_and_last_updated',
    evidence: {
      last_updated: lastUpdated,
      latest_observed_date: latestObservedDate,
      latest_progress_log_date: latestProgressDate,
      latest_run_id: latestRun?.run_id ?? null,
      latest_run_dir: latestRun?.rel_dir ?? null,
    },
  };
}

// Filename shapes that count as verification evidence inside a run directory.
// Deliberately broad: any of the standing verification workflows leaves at
// least one of these (verification/reliability matrices, integrity M1-M7
// records, reviewer verdicts, derivation-verify outputs).
const VERIFICATION_EVIDENCE_PATTERN = /verif|reliab|integrity|verdict|review|convergence/i;
// A run is only flagged when it holds enough non-hidden files to plausibly
// carry results worth verifying; tiny bookkeeping-only runs stay silent.
const VERIFICATION_HINT_MIN_FILES = 3;
const VERIFICATION_HINT_RECENT_RUNS = 5;
const VERIFICATION_HINT_MAX_DEPTH = 3;

// One bounded walk per run directory: counts non-hidden files and stops the
// moment any file OR directory name matches the verification pattern. Loop
// accumulation (no spread), early exit on evidence, and per-directory read
// errors are skipped rather than collapsing the whole drift view — status is
// fetched on every reconnect, and run directories can be arbitrarily large.
function scanRunForVerificationEvidence(
  absDir: string,
  depth: number,
  state: { fileCount: number; evidence: boolean },
): void {
  if (state.evidence || depth > VERIFICATION_HINT_MAX_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (state.evidence) return;
    if (entry.name.startsWith('.')) continue;
    if (VERIFICATION_EVIDENCE_PATTERN.test(entry.name)) {
      state.evidence = true;
      return;
    }
    if (entry.isDirectory()) {
      scanRunForVerificationEvidence(path.join(absDir, entry.name), depth + 1, state);
    } else {
      state.fileCount += 1;
    }
  }
}

function recentRunsWithoutVerificationIssue(projectRoot: string): Record<string, unknown> | null {
  const recentRuns = datedRunDirectories(projectRoot).slice(-VERIFICATION_HINT_RECENT_RUNS);
  if (recentRuns.length === 0) return null;
  const unverified: string[] = [];
  for (const run of recentRuns) {
    const state = { fileCount: 0, evidence: false };
    scanRunForVerificationEvidence(path.join(projectRoot, run.rel_dir), 1, state);
    if (state.evidence) continue;
    if (state.fileCount < VERIFICATION_HINT_MIN_FILES) continue;
    unverified.push(run.rel_dir);
  }
  if (unverified.length === 0) return null;

  return {
    code: 'RECENT_RUNS_WITHOUT_VERIFICATION_EVIDENCE',
    path: unverified[0] ?? '.',
    message: 'Recent run directories hold results but no verification evidence alongside them. '
      + 'Before these results are folded into durable artifacts, run the matching gate: '
      + 'derivation-verify for symbolic claims, numerical-reliability-gate for computed numbers, '
      + 'review-swarm for an independent review, research-integrity (M1-M7) before conclusions — '
      + 'and record the outcome next to the run.',
    recommended_action: 'run_matching_verification_gate_or_record_existing_evidence',
    evidence: {
      unverified_run_dirs: unverified,
      recent_runs_checked: recentRuns.length,
    },
  };
}

// Fires only for projects that never declared an execution mode while every
// observable signal says the engine is unused and the file surfaces carry the
// real work: engine state frozen at its init values, yet dated run evidence
// keeps accumulating. This is the pattern of real file-mode projects whose
// state.json stayed byte-identical from init onward while decisions and
// results lived in hand-maintained markdown. A declaration (either value)
// silences it permanently — the hint exists to prompt the declaration, never
// to guess a mode and act on it. The evidence block also answers "the HARNESS
// declares a milestone executor; did it ever run?" (team_run_dirs_observed),
// which is only surfaced here because outside this frozen-engine situation an
// unused executor is a preference, not drift.
function executionModeUndeclaredIssue(projectRoot: string, state: RunState | null): Record<string, unknown> | null {
  // No state file, no verdict: "frozen at init values" is only assertable
  // about a state that exists (export can reach this with a stateless root).
  if (!state) return null;
  if (state.execution_mode === 'engine' || state.execution_mode === 'file') return null;
  // A pause sentinel means someone drove the engine; that is not frozen.
  if (fs.existsSync(pauseFilePath(projectRoot))) return null;
  // Frozen = every engine-activity field still at its init value. Any single
  // touched field (a run, a step, a plan, an approval, a gate, an output, an
  // artifact pointer) disqualifies the hint — under-firing is fine, a wrong
  // "this project never used the engine" is not.
  const engineFrozen = state.run_id === null
    && state.run_status === 'idle'
    && !state.current_step
    && !state.plan
    && (state.approval_history ?? []).length === 0
    && Object.keys(state.gate_satisfied ?? {}).length === 0
    && !state.pending_approval
    && Object.keys(state.workflow_outputs ?? {}).length === 0
    && Object.keys(state.artifacts ?? {}).length === 0;
  if (!engineFrozen) return null;
  const runs = datedRunDirectories(projectRoot);
  if (runs.length === 0) return null;
  const teamRunCount = runs.filter(run => run.rel_dir.startsWith('team/runs/') || fs.existsSync(path.join(projectRoot, run.rel_dir, 'research_team'))).length;
  const harnessSentinel = readNulliusHarnessSentinelHealth(projectRoot);
  // Control-dir aware: with NULLIUS_CONTROL_DIR set, .nullius/state.json
  // would name a file that does not exist.
  const absoluteStatePath = new StateManager(projectRoot).statePath;
  const relativeStatePath = path.relative(projectRoot, absoluteStatePath);
  const statePathDisplay = escapesBase(relativeStatePath)
    ? absoluteStatePath
    : relativeStatePath.split(path.sep).join('/');
  return {
    code: 'EXECUTION_MODE_UNDECLARED_LOOKS_FILE_MODE',
    path: statePathDisplay,
    message: 'Engine state has stayed at its init values while dated run evidence accumulates, so this looks like a file-mode project that never declared it. '
      + 'Declare the mode so reconnecting agents read the right truth surface: '
      + '`nullius init --mode=file` if work is executed by hand or external runners '
      + '(durable truth in research_plan.md / research_contract.md and run directories), '
      + 'or `nullius init --mode=engine` if the run/approve lifecycle is still intended to drive this project.',
    recommended_action: 'declare_execution_mode',
    evidence: {
      dated_run_dirs_observed: runs.length,
      latest_run_dir: runs.at(-1)?.rel_dir ?? null,
      harness_milestone_executor: harnessSentinel.valid && harnessSentinel.payload
        ? harnessSentinel.payload.milestone_executor
        : null,
      team_run_dirs_observed: teamRunCount,
    },
  };
}

function directoryHasRecoveryManifest(runDir: string): boolean {
  return RECOVERY_MANIFEST_FILENAMES.some(fileName => fs.existsSync(path.join(runDir, fileName)));
}

function directoryHasContent(runDir: string): boolean {
  return fs.readdirSync(runDir).some(entry => !entry.startsWith('.'));
}

function artifactRunManifestIssue(projectRoot: string): Record<string, unknown> | null {
  const artifactRunsDir = path.join(projectRoot, 'artifacts', 'runs');
  if (!fs.existsSync(artifactRunsDir)) return null;
  const missingManifestRunIds = fs.readdirSync(artifactRunsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(runId => {
      const runDir = path.join(artifactRunsDir, runId);
      return directoryHasContent(runDir) && !directoryHasRecoveryManifest(runDir);
    })
    .sort();
  if (missingManifestRunIds.length === 0) return null;

  return {
    code: 'ARTIFACT_RUNS_MISSING_RECOVERY_MANIFEST',
    path: 'artifacts/runs',
    message: 'One or more artifact run directories contain outputs but no manifest.json, summary.json, or final conclusions file, making future recovery depend on ad-hoc file reading.',
    recommended_action: 'add_minimal_run_manifest_or_summary',
    evidence: {
      missing_count: missingManifestRunIds.length,
      sample_run_ids: missingManifestRunIds.slice(0, 5),
      accepted_files: [...RECOVERY_MANIFEST_FILENAMES],
    },
  };
}

export function readProjectSurfaceDriftView(projectRoot: string, state: RunState | null): {
  project_surface_drift: Record<string, unknown> | null;
  project_surface_drift_error: Record<string, unknown> | null;
} {
  try {
    const issues: Record<string, unknown>[] = [];
    const executionModeIssue = executionModeUndeclaredIssue(projectRoot, state);
    if (executionModeIssue) issues.push(executionModeIssue);

    const mcpTemplatePath = path.join(projectRoot, '.mcp.template.json');
    const mcpConfigPath = path.join(projectRoot, '.mcp.json');
    if (fs.existsSync(mcpTemplatePath) && !fs.existsSync(mcpConfigPath)) {
      issues.push({
        code: 'LEGACY_MCP_TEMPLATE_NO_ACTIVE_CONFIG',
        path: '.mcp.template.json',
        message: 'Found stale optional provider config template without an active .mcp.json; the canonical scaffold does not create this support file by default.',
        recommended_action: 'review_and_remove_if_unused',
        evidence: {
          active_config_present: false,
          canonical_scaffold_creates_file: false,
        },
      });
    }

    const planSchemaPath = path.join(projectRoot, 'specs', 'plan.schema.json');
    if (fs.existsSync(planSchemaPath)) {
      issues.push({
        code: 'LEGACY_PLAN_SCHEMA_IN_CANONICAL_ROOT',
        path: 'specs/plan.schema.json',
        message: 'Found stale optional schema file; the canonical scaffold does not create root specs/plan.schema.json by default.',
        recommended_action: 'review_and_remove_if_unused',
        evidence: {
          canonical_scaffold_creates_file: false,
        },
      });
    }

    const optionalHostEvidence = OPTIONAL_HOST_SURFACE_GUIDANCE_FILES.flatMap((relativePath) => {
      const absolutePath = path.join(projectRoot, relativePath);
      if (!fs.existsSync(absolutePath)) return [];
      const text = fs.readFileSync(absolutePath, 'utf-8');
      return OPTIONAL_HOST_SURFACE_PATTERNS
        .filter(surface => text.includes(surface.marker) && !fs.existsSync(path.join(projectRoot, surface.path)))
        .map(surface => ({
          guidance_file: relativePath,
          missing_path: surface.path,
        }));
    });
    if (optionalHostEvidence.length > 0) {
      const missingPaths = [...new Set(optionalHostEvidence.map(item => item.missing_path))];
      issues.push({
        code: 'OPTIONAL_HOST_SURFACE_MENTION_MISSING',
        path: '.',
        message: 'Top-level guidance still points to optional host-local surfaces that are not present in this canonical project root.',
        recommended_action: 'trim_stale_guidance_or_add_host_surface',
        evidence: {
          missing_paths: missingPaths,
          matched_files: [...new Set(optionalHostEvidence.map(item => item.guidance_file))],
        },
      });
    }

    const researchContractPath = path.join(projectRoot, 'research_contract.md');
    if (fs.existsSync(researchContractPath)) {
      const text = fs.readFileSync(researchContractPath, 'utf-8');
      const markers = RESEARCH_CONTRACT_RESIDUE_MARKERS.filter(marker => text.includes(marker));
      if (markers.length > 0) {
        issues.push({
          code: 'RESEARCH_CONTRACT_TEMPLATE_RESIDUE',
          path: 'research_contract.md',
          message: 'research_contract.md still contains legacy scaffold residue that no longer belongs to the canonical scaffold truth.',
          recommended_action: 'specialize_or_trim',
          evidence: {
            residue_markers: markers,
          },
        });
      }
    }

    const researchPlanIssue = researchPlanLastUpdatedIssue(projectRoot);
    if (researchPlanIssue) issues.push(researchPlanIssue);

    const artifactManifestIssue = artifactRunManifestIssue(projectRoot);
    if (artifactManifestIssue) issues.push(artifactManifestIssue);

    const verificationHintIssue = recentRunsWithoutVerificationIssue(projectRoot);
    if (verificationHintIssue) issues.push(verificationHintIssue);

    return {
      project_surface_drift: {
        status: issues.length > 0 ? 'warning_only' : 'clean',
        warning_count: issues.length,
        issues: markAdvisory(issues),
      },
      project_surface_drift_error: null,
    };
  } catch (error) {
    return {
      project_surface_drift: null,
      project_surface_drift_error: {
        code: 'PROJECT_SURFACE_DRIFT_READ_ERROR',
        message: error instanceof Error
          ? `Failed to build project_surface_drift: ${error.message}`
          : 'Failed to build project_surface_drift.',
      },
    };
  }
}

function readPlanView(projectRoot: string, state: RunState): {
  plan_view: Record<string, unknown> | null;
  plan_view_warning: Record<string, unknown> | null;
} {
  const plan = state.plan;
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { plan_view: null, plan_view_warning: null };
  }
  const steps = Array.isArray(plan.steps)
    ? (plan.steps as unknown[])
      .filter((step): step is Record<string, unknown> => Boolean(step) && typeof step === 'object' && !Array.isArray(step))
      .map(step => ({
        step_id: typeof step.step_id === 'string' ? step.step_id : null,
        status: typeof step.status === 'string' ? step.status : null,
        description: typeof step.description === 'string' ? step.description : null,
      }))
    : [];

  const view = {
    plan_id: typeof plan.plan_id === 'string' ? plan.plan_id : null,
    workflow_id: typeof plan.workflow_id === 'string' ? plan.workflow_id : state.workflow_id ?? null,
    plan_md_path: state.plan_md_path,
    plan_current_step_id: typeof plan.current_step_id === 'string' ? plan.current_step_id : null,
    step_count: steps.length,
    steps,
  };

  const planMdPath = typeof state.plan_md_path === 'string' && state.plan_md_path.length > 0
    ? path.resolve(projectRoot, state.plan_md_path)
    : null;
  if (!planMdPath) {
    return {
      plan_view: view,
      plan_view_warning: {
        code: 'PLAN_VIEW_REBUILT_FROM_STATE',
        message: 'Plan view was rebuilt from state.plan because plan_md_path is unavailable.',
      },
    };
  }

  try {
    const expected = new StateManager(projectRoot).renderPlanMd(plan);
    if (!fs.existsSync(planMdPath)) {
      return {
        plan_view: view,
        plan_view_warning: {
          code: 'PLAN_VIEW_REBUILT_FROM_STATE',
          message: `Plan view was rebuilt from state.plan because derived plan view is missing at ${state.plan_md_path}.`,
        },
      };
    }
    const onDisk = fs.readFileSync(planMdPath, 'utf-8');
    if (onDisk !== expected) {
      return {
        plan_view: view,
        plan_view_warning: {
          code: 'PLAN_VIEW_REBUILT_FROM_STATE',
          message: `Plan view was rebuilt from state.plan because derived plan view at ${state.plan_md_path} is stale.`,
        },
      };
    }
  } catch (error) {
    return {
      plan_view: view,
      plan_view_warning: {
        code: 'PLAN_VIEW_REBUILT_FROM_STATE',
        message: error instanceof Error
          ? `Plan view was rebuilt from state.plan because derived plan view could not be trusted: ${error.message}`
          : 'Plan view was rebuilt from state.plan because derived plan view could not be trusted.',
      },
    };
  }

  return { plan_view: view, plan_view_warning: null };
}

function pushDigestError(
  errors: Record<string, unknown>[],
  seen: Set<string>,
  error: Record<string, unknown>,
): void {
  const key = JSON.stringify(error);
  if (seen.has(key)) return;
  seen.add(key);
  errors.push(error);
}

function summarizeDigestProposal(kind: DigestProposalKind, proposal: MutationProposalV1 | SkillProposalV2): string {
  switch (kind) {
    case 'repair':
      return 'Repeated failed compute signals matched the same repair-worthy pattern more than once.';
    case 'skill': {
      const patternKind = 'trigger' in proposal ? proposal.trigger.pattern_kind ?? null : null;
      if (patternKind === 'package_usage_pattern') {
        return 'The same declared package/workflow pattern recurred in completed runs. Actual package use and reuse benefits are unknown.';
      }
      if (patternKind === 'methodology_pattern') {
        return 'Review the reported methodology pattern and check whether it transfers.';
      }
      return 'The same agent-trace pattern repeated enough times to justify a reusable skill suggestion.';
    }
    case 'optimize':
      return 'Repeated completed executions suggest an optimization opportunity to investigate.';
    case 'innovate':
      return 'Repeated executions declaring multiple ecosystems suggest an innovation opportunity to investigate.';
  }
}

function readLatestProposalForRun(params: {
  projectRoot: string;
  runId: string;
  kind: DigestProposalKind;
  observations: ReturnType<typeof executionHistoryReader>;
}): {
  entry: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
} {
  try {
    const key = proposalArtifactKey(params.kind);
    const pointer = path.join(readRunDirFor(params.projectRoot, params.runId), key + '.json');
    const current = readCurrentProposal(params.projectRoot, {
      run_id: params.runId, artifacts: { [key]: pointer },
    }, params.kind, params.observations);
    if (!current) return { entry: null, error: null };
    const parsed = current.proposal;
    const proposalId = parsed.proposal_id;
    const overlay = params.kind === 'skill'
      ? decisionOverlayForFingerprint({
          projectRoot: params.projectRoot,
          proposalKind: 'skill',
          proposalId,
          contentHash: current.support?.proposal_sha256,
          proposalFingerprint: skillProposalFingerprint(parsed as SkillProposalV2),
        })
      : decisionOverlayForFingerprint({
          projectRoot: params.projectRoot,
          proposalKind: params.kind,
          proposalId,
          contentHash: current.support?.proposal_sha256,
          proposalFingerprint: mutationProposalFingerprint(parsed as MutationProposalV1),
        });
    return {
      entry: {
        run_id: params.runId,
        proposal_id: proposalId,
        evidence_status: current.support ? 'current' : 'historical_unbound',
        summary: current.support ? summarizeDigestProposal(params.kind, parsed) : 'Historical record. Check original evidence before reuse.',
        decision: overlay.decision,
        decision_ts: overlay.decision_ts,
      },
      error: overlay.error && overlay.error.code !== 'PROPOSAL_DECISION_STORE_MISSING'
        ? {
            ...overlay.error,
            run_id: params.runId,
            proposal_kind: params.kind,
          }
        : null,
    };
  } catch (error) {
    return {
      entry: null,
      error: {
        code: `${params.kind.toUpperCase()}_PROPOSAL_INVALID`,
        run_id: params.runId,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function readActiveTeamRunForDigest(projectRoot: string, runId: string, runStatus: string): {
  entry: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
} {
  const manager = new TeamExecutionStateManager(projectRoot);
  const filePath = manager.pathFor(runId);
  if (!fs.existsSync(filePath)) {
    return { entry: null, error: null };
  }
  try {
    const loaded = manager.load(runId);
    if (!loaded) {
      throw new Error(`expected team state is missing at ${path.relative(projectRoot, filePath).split(path.sep).join('/')}.`);
    }
    const live = buildTeamLiveStatusView(loaded);
    return {
      entry: {
        run_id: runId,
        run_status: runStatus,
        blocked_stage: live.blocked_stage,
        active_assignment_count: live.active_assignments.length,
        pending_approval_count: live.pending_approvals.length,
      },
      error: null,
    };
  } catch (error) {
    return {
      entry: null,
      error: {
        code: 'TEAM_SUMMARY_INVALID',
        run_id: runId,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function readDecisionLedgerView(projectRoot: string): {
  decision_ledger: Record<string, unknown> | null;
  decision_ledger_error: Record<string, unknown> | null;
} {
  try {
    const snapshot = readDecisionsLedger(projectRoot);
    const chronological = sortDecisionsByTimestamp(snapshot.records);
    const open = sortDecisionsByTimestamp(openDecisions(snapshot.records));
    const latestDecided = [...chronological].reverse().find(record => record.kind === 'decided') ?? null;
    return {
      decision_ledger: {
        path: snapshot.path,
        exists: snapshot.exists,
        decided_count: snapshot.records.filter(record => record.kind === 'decided').length,
        pending_count: snapshot.records.filter(record => record.kind === 'pending').length,
        open_count: open.length,
        // Oldest first, bounded: open items are the receipt's "still needs the
        // user's decision" list, not a full ledger dump (`decision list` is).
        // open_count is always exact; open_items_omitted says how many open
        // entries the bound cut, so truncation is explicit, never silent.
        open_items: open.slice(0, 10).map(record => ({
          id: record.id,
          ...(record.provisional_id ? { provisional_id: record.provisional_id } : {}),
          ts: record.ts,
          text: record.text,
          by: record.by,
        })),
        open_items_omitted: Math.max(0, open.length - 10),
        latest_decided: latestDecided
          ? {
            id: latestDecided.id,
            ...(latestDecided.provisional_id ? { provisional_id: latestDecided.provisional_id } : {}),
            ts: latestDecided.ts,
            text: latestDecided.text,
            by: latestDecided.by,
            resolves: latestDecided.resolves,
            relates: latestDecided.relates,
            ...(latestDecided.source_kind ? { source_kind: latestDecided.source_kind } : {}),
          }
          : null,
        invalid_lines: snapshot.invalid_lines,
        // Relation defects degrade independently: the containing record stays
        // visible and counted, while the link has no effect on the open set.
        unrecognized_relation_count: snapshot.unrecognized_relations.length,
        unrecognized_relations: snapshot.unrecognized_relations.slice(0, 10),
        unrecognized_relations_omitted: Math.max(
          0,
          snapshot.unrecognized_relations.length - 10,
        ),
        // Persisted legacy/unknown string kinds remain readable. Only exact
        // `pending` can create an open obligation; all others normalize to a
        // current decided entry and expose their source spelling here.
        normalized_kind_count: snapshot.normalized_kinds.length,
        normalized_kinds: snapshot.normalized_kinds.slice(0, 10),
        normalized_kinds_omitted: Math.max(0, snapshot.normalized_kinds.length - 10),
        // One id on two entries makes any relation targeting it ambiguous.
        // Reported here, never gating: the receipt states the collision and
        // `decision list` is what refuses to treat the ledger as sound.
        duplicate_id_count: snapshot.duplicate_ids.length,
        duplicate_ids: snapshot.duplicate_ids.slice(0, 10),
        duplicate_ids_omitted: Math.max(0, snapshot.duplicate_ids.length - 10),
        // A retained branch identity must map to exactly one durable entry
        // and must not be reused as another entry's current id. Otherwise an
        // old branch relation cannot name one target.
        ambiguous_provisional_id_count: snapshot.ambiguous_provisional_ids.length,
        ambiguous_provisional_ids: snapshot.ambiguous_provisional_ids.slice(0, 10),
        ambiguous_provisional_ids_omitted: Math.max(
          0,
          snapshot.ambiguous_provisional_ids.length - 10,
        ),
        // Provisional ids are valid and fully counted, but they are not durable
        // prose citations until an explicit trunk-side landing assigns D<n>.
        unlanded_count: snapshot.unlanded_ids.length,
        unlanded_ids: snapshot.unlanded_ids.slice(0, 10),
        unlanded_ids_omitted: Math.max(0, snapshot.unlanded_ids.length - 10),
      },
      decision_ledger_error: null,
    };
  } catch (error) {
    return {
      decision_ledger: null,
      decision_ledger_error: {
        code: 'DECISION_LEDGER_INVALID',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function readNativeExecutionView(projectRoot: string, state: RunState) {
  const reference = state.artifacts?.native_execution_status;
  if (!reference) return null;
  try {
    const execution = readJson(resolveEvidencePath(projectRoot, reference)) as Record<string, any>;
    if (execution.run_id !== state.run_id) return { error: 'native execution identity mismatch' };
    const paused = state.run_status === 'paused' || fs.existsSync(pauseFilePath(projectRoot));
    return { status: execution.status, deadline_at: execution.deadline_at ?? null, active_child: execution.active_child ?? null,
      continuation_supported: false,
      approval: execution.approval ?? { decision: 'unknown' },
      ...(execution.preflight_failure ? { preflight_failure: execution.preflight_failure } : {}),
      message: execution.status === 'failed' && execution.preflight_failure ? state.notes
        : state.run_status === 'rejected' && execution.status === 'paused'
        ? 'Abandoned. Paused evidence retained. Start a fresh run.' : paused && execution.active_child
        ? 'Pause requested; last recorded step was executing. Current liveness is unverified.'
        : execution.status === 'paused' ? 'Paused; native continuation in place is unsupported. Use nullius abandon --run-id <run_id> after the child returns.' : null };
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

export function buildRunStatusView(
  projectRoot: string,
  state: RunState,
  options: { skipWorkingTreeChecks?: boolean } = {},
  observations = executionHistoryReader(projectRoot),
) {
  const ledgerSnapshot = readLedgerSnapshot(projectRoot);
  const paused = fs.existsSync(pauseFilePath(projectRoot));
  const finalConclusions = readFinalConclusionsView(projectRoot, state, ledgerSnapshot);
  const researchOutcomeProjection = readResearchOutcomeProjectionView(projectRoot, state, finalConclusions);
  const planView = readPlanView(projectRoot, state);
  const workflowOutputs = readCurrentRunWorkflowOutputsView(projectRoot, state, ledgerSnapshot);
  const resumeContext = readResumeContextView(
    projectRoot,
    state,
    workflowOutputs.current_run_workflow_outputs ? Object.keys(workflowOutputs.current_run_workflow_outputs) : [],
  );
  const recoveryContext = readRecoveryContextView(projectRoot, state, ledgerSnapshot, options);
  const taskBrief = readTaskBriefNavigation(projectRoot);
  const { repairProposal, optimizeProposal, innovateProposal, skillProposal, learningSummary } = readLearningViews(projectRoot, state, observations);
  const teamSummary = readTeamSummaryView(projectRoot, state);
  const projectRecentDigest = readProjectRecentDigestView(projectRoot, ledgerSnapshot, observations, { runId: state.run_id, view: finalConclusions });
  const projectSurfaceDrift = readProjectSurfaceDriftView(projectRoot, state);
  const decisionLedger = readDecisionLedgerView(projectRoot);
  // Result-traceability block: the SAME read model `nullius current` renders
  // as prose, embedded here so the mandated reconnect command carries run
  // validity, origin-stamp coverage, and honest-unanswerable clauses without
  // anyone learning a new command. Best-effort: a traceability read failure
  // degrades to an error field, never the whole status receipt.
  let traceability: Record<string, unknown> | null = null;
  let traceabilityError: Record<string, unknown> | null = null;
  try {
    traceability = buildTraceabilityView(projectRoot) as unknown as Record<string, unknown>;
  } catch (error) {
    traceabilityError = {
      code: 'TRACEABILITY_VIEW_UNAVAILABLE',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    run_id: state.run_id,
    run_status: paused ? 'paused' : state.run_status,
    execution_mode: state.execution_mode === 'engine' || state.execution_mode === 'file' ? state.execution_mode : null,
    workflow_id: state.workflow_id ?? null,
    current_step: state.current_step ?? null,
    pending_approval: state.pending_approval
      ? {
          ...state.pending_approval,
          agent_id: 'root',
          assignment_id: null,
          session_id: null,
        }
      : null,
    gate_satisfied: state.gate_satisfied ?? {},
    ...workflowOutputInventory(state),
    workflow_acceptance: readWorkflowAcceptance(projectRoot, state),
    current_run_workflow_outputs: workflowOutputs.current_run_workflow_outputs,
    current_run_workflow_outputs_error: workflowOutputs.current_run_workflow_outputs_error,
    current_run_workflow_outputs_source: workflowOutputs.current_run_workflow_outputs_source,
    legacy_workflow_projection: workflowOutputs.legacy_workflow_projection,
    resume_context: { ...resumeContext, task_brief: taskBrief },
    recovery_context: {
      ...recoveryContext,
      task_brief: taskBrief,
      current_run: recoveryContext.current_run && typeof recoveryContext.current_run === 'object'
        ? {
            ...(recoveryContext.current_run as Record<string, unknown>),
            run_status: paused
              ? 'paused'
              : (recoveryContext.current_run as Record<string, unknown>).run_status ?? null,
          }
        : recoveryContext.current_run,
    },
    notes: state.notes ?? '',
    uri: state.run_id ? `orch://runs/${state.run_id}` : null,
    is_paused: paused,
    native_execution: readNativeExecutionView(projectRoot, state),
    plan_view: planView.plan_view,
    plan_view_warning: planView.plan_view_warning,
    final_conclusions: finalConclusions.final_conclusions,
    final_conclusions_error: finalConclusions.final_conclusions_error,
    research_outcome_projection: researchOutcomeProjection.research_outcome_projection,
    research_outcome_projection_error: researchOutcomeProjection.research_outcome_projection_error,
    repair_mutation_proposal: repairProposal.repair_mutation_proposal,
    repair_mutation_proposal_error: repairProposal.repair_mutation_proposal_error,
    optimize_mutation_proposal: optimizeProposal.optimize_mutation_proposal,
    optimize_mutation_proposal_error: optimizeProposal.optimize_mutation_proposal_error,
    innovate_mutation_proposal: innovateProposal.innovate_mutation_proposal,
    innovate_mutation_proposal_error: innovateProposal.innovate_mutation_proposal_error,
    skill_proposal: skillProposal.skill_proposal,
    skill_proposal_error: skillProposal.skill_proposal_error,
    learning_summary: learningSummary.learning_summary,
    learning_summary_error: learningSummary.learning_summary_error,
    team_summary: teamSummary.team_summary,
    team_summary_error: teamSummary.team_summary_error,
    project_recent_digest: projectRecentDigest.project_recent_digest,
    project_recent_digest_error: projectRecentDigest.project_recent_digest_error,
    project_surface_drift: projectSurfaceDrift.project_surface_drift,
    project_surface_drift_error: projectSurfaceDrift.project_surface_drift_error,
    decision_ledger: decisionLedger.decision_ledger,
    decision_ledger_error: decisionLedger.decision_ledger_error,
    traceability,
    traceability_error: traceabilityError,
  };
}

export function readRunListView(
  manager: StateManager,
  params: { limit: number; status_filter: VisibleRunStatusFilter },
  ledgerSnapshot = readLedgerSnapshotFromPath(manager.ledgerPath),
): { runs: RunListEntry[]; total: number; returned: number; errors: ReadModelError[] } {
  const runMap = new Map<string, RunListEntry>();
  const unmappedEvents = new Map<string, number>();
  for (const event of ledgerSnapshot.events) {
    const runId = typeof event.run_id === 'string' ? event.run_id : null;
    if (!runId) continue;
    const eventType = typeof event.event_type === 'string' ? event.event_type : '';
    const timestamp = typeof event.ts === 'string'
      ? event.ts
      : (typeof event.timestamp_utc === 'string' ? event.timestamp_utc : '');
    const details = event.details && typeof event.details === 'object'
      ? event.details as Record<string, unknown>
      : {};
    const previous = runMap.get(runId)?.last_status ?? 'unknown';
    const { status, unmappedEvent } = deriveLedgerStatusFromOperatorEvent(eventType, details, previous);
    if (unmappedEvent) {
      unmappedEvents.set(unmappedEvent, (unmappedEvents.get(unmappedEvent) ?? 0) + 1);
    }
    runMap.set(runId, {
      run_id: runId,
      last_event: eventType,
      last_status: status,
      timestamp_utc: timestamp,
      uri: `orch://runs/${runId}`,
    });
  }

  const projectRoot = manager.projectRoot;
  const inventory = readRunDirectoryInventory(projectRoot);
  const errors: ReadModelError[] = [...inventory.issues];
  if (!ledgerSnapshot.exists) errors.push({ code: 'LEDGER_MISSING', message: `No ledger found at ${manager.ledgerPath}; directory-only runs have unknown execution status.` });
  const directoryIds = new Set(inventory.runs.map(run => run.run_id));
  const directoryRuns = inventory.runs.map(run => ({
    ...(run.ambiguous ? undefined : runMap.get(run.run_id)),
    run_id: run.run_id,
    last_event: run.ambiguous ? '' : (runMap.get(run.run_id)?.last_event ?? ''),
    last_status: run.ambiguous ? 'unknown' : (runMap.get(run.run_id)?.last_status ?? 'unknown'),
    timestamp_utc: run.ambiguous ? '' : (runMap.get(run.run_id)?.timestamp_utc ?? ''),
    uri: `orch://runs/${run.run_id}`,
    relative_path: run.relative_path,
    historical_read_only: run.historical,
    ambiguous: run.ambiguous,
  }));
  let runs: RunListEntry[] = [...directoryRuns, ...[...runMap.values()].filter(run => !directoryIds.has(run.run_id))]
    .sort((left, right) => right.timestamp_utc.localeCompare(left.timestamp_utc) || right.run_id.localeCompare(left.run_id));
  const total = runs.length;
  if (params.status_filter !== 'all') runs = runs.filter(run => run.last_status === params.status_filter);
  const limited = runs.slice(0, params.limit);
  if (ledgerSnapshot.invalidLines > 0) {
    errors.push({ code: 'LEDGER_PARSE_ERROR', message: `Skipped ${ledgerSnapshot.invalidLines} invalid ledger line(s) in ${manager.ledgerPath}.` });
  }
  if (unmappedEvents.size > 0) {
    const summary = [...unmappedEvents.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([eventType, count]) => `${eventType} x${count}`)
      .join(', ');
    errors.push({
      code: 'LEDGER_EVENT_UNMAPPED',
      message: `Preserved previous status for ${[...unmappedEvents.values()].reduce((sum, count) => sum + count, 0)} ledger event(s) with no read-model mapping in ${manager.ledgerPath}: ${summary}.`,
    });
  }
  return {
    runs: limited,
    total,
    returned: limited.length,
    errors,
  };
}

export function readProjectRecentDigestView(projectRoot: string, ledgerSnapshot = readLedgerSnapshot(projectRoot), observations = executionHistoryReader(projectRoot),
  current?: { runId: string | null; view: ReturnType<typeof readRunConclusion> }): {
  project_recent_digest: Record<string, unknown> | null;
  project_recent_digest_error: Record<string, unknown> | null;
} {
  const manager = new StateManager(projectRoot);
  const runList = readRunListView(manager, { limit: Number.MAX_SAFE_INTEGER, status_filter: 'all' }, ledgerSnapshot);
  const ledgerMissing = runList.errors.find(error => error.code === 'LEDGER_MISSING');
  if (ledgerMissing && runList.runs.length === 0) {
    return {
      project_recent_digest: null,
      project_recent_digest_error: {
        code: 'PROJECT_RECENT_DIGEST_LEDGER_MISSING',
        message: ledgerMissing.message,
      },
    };
  }

  const errors: Record<string, unknown>[] = [];
  const seenErrors = new Set<string>();
  for (const error of runList.errors) {
    if (error.code === 'LEDGER_EVENT_UNMAPPED') continue;
    pushDigestError(errors, seenErrors, error);
  }

  // B-6: digest reliability flag.
  //
  // The underlying ledger.jsonl may contain malformed lines from a
  // torn-stream write that crashed mid-append. The digest is still
  // derivable from the parseable lines, but downstream consumers must
  // be told the digest is computed over a partial ledger so they don't
  // trust e.g. "no recent failure" as authoritative when an unparseable
  // failure line was silently skipped.
  //
  // Reliability requires an available parseable ledger and readable scanned evidence.
  // `invalid_lines` exposes the count for diagnosability.
  const isReliable = ledgerSnapshot.exists && ledgerSnapshot.invalidLines === 0
    && !runList.errors.some(error => error.code !== 'LEDGER_EVENT_UNMAPPED');
  const digest: Record<string, unknown> = {
    reliable: isReliable,
    ledger_available: ledgerSnapshot.exists,
    ...(ledgerSnapshot.invalidLines > 0 ? { invalid_lines: ledgerSnapshot.invalidLines } : {}),
    recent_runs: runList.runs.slice(0, PROJECT_RECENT_RUN_LIMIT).map(run => ({
      run_id: run.run_id,
      last_status: run.last_status,
      timestamp_utc: run.timestamp_utc,
      uri: run.uri,
    })),
    latest_final_conclusions: null,
    latest_proposals: {
      repair: null,
      skill: null,
      optimize: null,
      innovate: null,
    },
    active_team_run: null,
  };
  const recentRunIds = new Set(
    (digest.recent_runs as Array<Record<string, unknown>>)
      .map(run => typeof run.run_id === 'string' ? run.run_id : '')
      .filter(runId => runId.length > 0),
  );
  let uncheckedRecentRuns = recentRunIds.size;
  const hasActiveTeamRunCandidate = runList.runs.some(run => ACTIVE_DIGEST_RUN_STATUSES.has(run.last_status));
  let inspectedRunCount = 0;

  for (const run of runList.runs) {
    const inspectRecentErrors = recentRunIds.has(run.run_id);
    if (!inspectRecentErrors && inspectedRunCount >= PROJECT_RECENT_DIGEST_SCAN_LIMIT) {
      break;
    }
    inspectedRunCount += 1;
    const latestProposals = digest.latest_proposals as Record<DigestProposalKind, Record<string, unknown> | null>;
    const missingProposalKinds = (['repair', 'skill', 'optimize', 'innovate'] as const).filter(kind => !latestProposals[kind]);
    const needsFinalConclusions = !digest.latest_final_conclusions || inspectRecentErrors;
    const needsAnyTeamRun = !digest.active_team_run && hasActiveTeamRunCandidate;
    if (!inspectRecentErrors && !needsFinalConclusions && missingProposalKinds.length === 0 && !needsAnyTeamRun) {
      break;
    }

    if (run.ambiguous) continue;
    let runArtifactDirExists = false;
    try { runArtifactDirExists = fs.existsSync(readRunDirFor(projectRoot, run.run_id)); } catch (error) {
      pushDigestError(errors, seenErrors, { code: 'RUN_EVIDENCE_UNAVAILABLE', run_id: run.run_id, message: String(error) });
      continue;
    }
    if (inspectRecentErrors) {
      uncheckedRecentRuns -= 1;
    }
    if (!runArtifactDirExists) {
      continue;
    }

    if (!digest.latest_final_conclusions || inspectRecentErrors) {
      const { final_conclusions: entry, final_conclusions_error: error } = current?.runId === run.run_id
        ? current.view : readRunConclusion(projectRoot, run.run_id, undefined, ledgerSnapshot);
      const finalConclusions = { entry, error };
      if (finalConclusions.entry && !digest.latest_final_conclusions) {
        digest.latest_final_conclusions = finalConclusions.entry;
      } else if (finalConclusions.error) {
        pushDigestError(errors, seenErrors, finalConclusions.error);
      }
    }

    for (const kind of missingProposalKinds) {
      if (latestProposals[kind] && !inspectRecentErrors) continue;
      const proposal = readLatestProposalForRun({ projectRoot, runId: run.run_id, kind, observations });
      if (proposal.entry && !latestProposals[kind]) {
        latestProposals[kind] = proposal.entry;
      }
      if (proposal.error) {
        pushDigestError(errors, seenErrors, proposal.error);
      }
    }

    if (!digest.active_team_run && ACTIVE_DIGEST_RUN_STATUSES.has(run.last_status)) {
      const team = readActiveTeamRunForDigest(projectRoot, run.run_id, run.last_status);
      if (team.entry) {
        digest.active_team_run = team.entry;
      } else if (team.error) {
        pushDigestError(errors, seenErrors, team.error);
      }
    }
    if (
      uncheckedRecentRuns <= 0
      && digest.latest_final_conclusions
      && Object.values(latestProposals).every(Boolean)
      && (!hasActiveTeamRunCandidate || digest.active_team_run)
    ) {
      break;
    }
  }

  return {
    project_recent_digest: { ...digest, reliable: isReliable && errors.length === 0 },
    project_recent_digest_error: errors.length > 0
      ? {
          code: 'PROJECT_RECENT_DIGEST_PARTIAL',
          message: `Built project_recent_digest with ${errors.length} read error(s).`,
          read_errors: errors,
        }
      : null,
  };
}

export function readApprovalsView(
  projectRoot: string,
  state: RunState,
  params: {
    run_id?: string;
    gate_filter: ApprovalGateFilter;
    include_history: boolean;
  },
): { run_id: string; approvals: ApprovalEntry[]; total: number; errors: ReadModelError[] } {
  const runId = params.run_id ?? state.run_id;
  if (!runId) {
    throw invalidParams('No run_id in state and none provided.', {});
  }

  const approvals: ApprovalEntry[] = [];
  const errors: ReadModelError[] = [];
  const byApprovalId = new Map<string, ApprovalEntry>();
  const ledger = readLedgerSnapshot(projectRoot);
  const decisions = ledger.events.filter(row =>
    row.run_id === runId && (row.event_type === 'approval_approved' || row.event_type === 'approval_rejected'
      || (row.event_type === 'approval_timeout' && (row.details as ApprovalEntry)?.policy_action === 'reject')));
  const upsert = (entry: ApprovalEntry) => {
    const approvalId = typeof entry.approval_id === 'string' ? entry.approval_id : null;
    if (!approvalId) {
      approvals.push(entry);
      return;
    }
    const existing = byApprovalId.get(approvalId);
    if (existing) {
      Object.assign(existing, entry);
      return;
    }
    byApprovalId.set(approvalId, entry);
    approvals.push(entry);
  };

  if (state.run_id === runId && state.pending_approval) {
    const category = typeof state.pending_approval.category === 'string' ? state.pending_approval.category : '';
    if (params.gate_filter === 'all' || category === params.gate_filter) {
      upsert({
        ...state.pending_approval,
        agent_id: 'root',
        assignment_id: null,
        session_id: null,
        status: 'pending',
      });
    }
  }

  let approvalsDir: string;
  try { approvalsDir = path.join(readRunDirFor(projectRoot, runId), 'approvals'); } catch (error) {
    errors.push({ code: 'RUN_EVIDENCE_UNAVAILABLE', message: String(error) });
    return { run_id: runId, approvals, total: approvals.length, errors };
  }
  if (!fs.existsSync(approvalsDir)) {
    return { run_id: runId, approvals, total: approvals.length, errors };
  }

  for (const dirName of fs.readdirSync(approvalsDir).sort()) {
    const dirPath = path.join(approvalsDir, dirName);
    if (!fs.statSync(dirPath).isDirectory()) continue;
    const gatePrefix = dirName.slice(0, 2);
    if (params.gate_filter !== 'all' && gatePrefix !== params.gate_filter) continue;
    const jsonPath = path.join(dirPath, 'approval_packet_v1.json');
    const entry: ApprovalEntry = { dir: dirName, approval_id: dirName };
    let bound = false;
    if (fs.existsSync(jsonPath)) {
      try {
        const bytes = fs.readFileSync(resolveEvidencePath(projectRoot, jsonPath));
        const packet = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
        if (gatePrefix === 'A5' && (packet.run_id !== runId || packet.approval_id !== dirName || packet.gate_id !== gatePrefix)) {
          throw invalidParams('A5 packet does not match its run and request.');
        }
        bound = gatePrefix === 'A5' && !!packet.execution_binding;
        entry.approval_id = packet.approval_id;
        entry.gate_id = packet.gate_id;
        entry.requested_at = packet.requested_at;
        entry.approval_packet_sha256 = createHash('sha256').update(bytes).digest('hex');
        entry.uri = `orch://runs/${runId}/approvals/${dirName}`;
        entry.packet_short_uri = path.join(dirPath, 'packet_short.md');
      } catch (error) {
        entry.parse_error = true;
        errors.push({ code: 'APPROVAL_PACKET_PARSE_ERROR', message: `Failed to read ${jsonPath}: ${String(error)}` });
      }
    } else {
      errors.push({ code: 'APPROVAL_PACKET_MISSING', message: `Missing approval_packet_v1.json in ${dirPath}.` });
    }

    const matches = decisions.filter(row => {
      const details = row.details as ApprovalEntry;
      return entry.approval_id === dirName && details?.approval_id === dirName
        && typeof details.packet_sha256 === 'string' && details.packet_sha256 === entry.approval_packet_sha256
        && details.category === entry.gate_id;
    });
    const pending = state.run_id === runId && state.pending_approval?.approval_id === dirName;
    let conflict = false;
    let expired = false;
    if (gatePrefix === 'A5') {
      try {
        const rows = ledger.events.filter(row => row.run_id === runId && (row.details as ApprovalEntry)?.approval_id === dirName);
        const history = conclusionHistory(rows, runId);
        if (ledger.invalidLines || matches.length > 1 || !entry.approval_packet_sha256
          || (bound && !history.pending && !matches.length)
          || (history.pending && (!pending || history.pending.packet_sha256 !== entry.approval_packet_sha256))
          || (pending && (!history.pending || state.pending_approval?.packet_sha256 !== entry.approval_packet_sha256))
          || rows.some(row => (row.details as ApprovalEntry).packet_sha256
            && (row.details as ApprovalEntry).packet_sha256 !== entry.approval_packet_sha256)) {
          throw invalidParams('Incomplete or conflicting A5 evidence.');
        }
        expired = history.expired || (pending && new StateManager(projectRoot).isApprovalTimedOut(state));
      } catch (error) {
        conflict = true;
        errors.push({ code: 'APPROVAL_HISTORY_INVALID', message: dirName + ': ' + String(error) });
      }
    }
    const event = !conflict && matches.length === 1 && matches[0];
    const historyEntry = event ? {
      decision: event.event_type === 'approval_approved' ? 'approved' : 'rejected',
      ts: event.ts, note: (event.details as ApprovalEntry).note,
    } : gatePrefix !== 'A5' && state.run_id === runId && state.approval_history?.find(item =>
      item.approval_id === entry.approval_id && (!item.packet_sha256 || item.packet_sha256 === entry.approval_packet_sha256));
    if (historyEntry) {
      entry.status = historyEntry.decision === 'approved' ? 'approved' : 'rejected';
      entry.resolved_at = historyEntry.ts;
      entry.note = historyEntry.note;
      if (!params.include_history) continue;
    } else {
      entry.status = conflict || !pending ? 'unknown' : expired ? 'expired' : 'pending';
    }
    entry.agent_id = 'root';
    entry.assignment_id = null;
    entry.session_id = null;
    upsert(entry);
  }

  return { run_id: runId, approvals, total: approvals.length, errors };
}

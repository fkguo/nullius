import { StateManager } from './state-manager.js';
import { assertWritableRunId } from './run-paths.js';
import { RUNS_ROOT_RELATIVE } from './run-paths.js';
import { assertNoSymlinkComponents, resolveUnderRoot } from './computation/path-safety.js';
import { fileArgumentCandidates, portableFileKey, stepOutputNames } from './computation/production-evidence.js';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RunOriginV1, ValidityEventV1 } from '@nullius/shared';
import {
  fsyncParentDirectoryDurable, mintUlid, moveEntryDurable, unlinkIfSameFile, withLedgerLock, ULID_PATTERN,
  writeBytesAtomicDurable, type FileIdentity,
} from '@nullius/shared';
import { createHash } from 'node:crypto';
import { appendValidityEvent, buildValidityEvent, readValidityLedger, type ValidityLedgerView } from './validity-ledger.js';
import { captureRunOrigin, isControlPlanePath, isTraceabilityArtifactPath } from './run-origin.js';
import { validateResultRegistry } from './result-registry.js';
import { textOutsideNotebookCurrentState } from './notebook-current-state.js';
import { refreshRunIndexBlock, textOutsideRunIndex } from './run-index.js';
import { readTaskBriefNavigation } from './task-brief-navigation.js';

/** The actor recorded on ledger events when the caller has no better name:
 *  the OS user, matching what the hand-invoked CLI has always written. */
export function defaultStampActor(): string {
  try {
    return os.userInfo().username || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The full origin-stamp write flow, shared by every stamp entrance: the
 *  `nullius trace stamp` CLI verb and the computation front door's automatic
 *  launch stamp. One implementation so the containment rules (run-root
 *  membership, canonical-root containment, symlink refusal), the event-id
 *  idempotency contract, and the mirror-rollback discipline cannot drift
 *  between the hand-invoked and machine-invoked paths.
 *
 *  Results are structured, not printed: callers own their rendering. A
 *  `rejected` outcome carries the exact operator-facing sentence the CLI
 *  historically printed, so the CLI wrapper stays byte-identical. */

export type StampRunOptions = {
  actor: string;
  /** Crash-recovery retry of the SAME logical stamp: when set, the ledger is
   *  the retry entrance (was this event recorded?), never a payload compare. */
  eventId?: string | null;
  /** Dependency repositories to record, keyed by a caller-chosen name. */
  deps?: Record<string, string>;
};

export type StampRunResult =
  /** Preflight refused; `message` is the operator-facing reason. */
  | { kind: 'rejected'; message: string }
  /** --event-id preflight found the event already recorded for this run. */
  | { kind: 'already_recorded'; runId: string; eventId: string }
  /** A stamp for this run (under a DIFFERENT event id) is already on the
   *  ledger — one run id carries one stamp, so nothing was appended.
   *  `recordedOrigin` is the authoritative stamp payload (null only when
   *  the ledger line lacks one), for the caller to grade the current tree
   *  against (same tree → benign no-op; different tree → stale). */
  | { kind: 'run_already_stamped'; runId: string; recordedOrigin: RunOriginV1 | null }
  /** Capture ran and the ledger append completed (or found the identical
   *  line already present under the lock). */
  | {
    kind: 'stamped';
    runId: string;
    eventId: string;
    origin: RunOriginV1;
    mirrorWritten: boolean;
    appendOutcome: 'appended' | 'already_present';
  };

/** Resolve a stamp target the way the CLI always has: absolute paths stand,
 *  relative paths resolve against the PROJECT ROOT (not the shell cwd). */
export function resolveStampTarget(projectRoot: string, target: string): string {
  return path.isAbsolute(target) ? target : path.resolve(projectRoot, target);
}

/** True when `runDir` sits DIRECTLY under one of the canonical stampable run
 *  roots. Symlink-resolved on BOTH sides — every root-membership decision
 *  (the stamp containment below AND the front door's identity check) must
 *  share this one predicate: two callers answering "inside a run root?"
 *  with different resolution semantics is how a symlinked project root
 *  makes one of them stamp what the other refused to bind. A path that
 *  cannot be resolved is not inside any root. */
export function isInsideStampableRoot(projectRoot: string, runDir: string): boolean {
  let resolvedRunDir: string;
  try {
    resolvedRunDir = fs.realpathSync(runDir);
  } catch {
    return false;
  }
  return [RUNS_ROOT_RELATIVE].some((relRoot) => {
    const root = path.resolve(projectRoot, relRoot);
    if (!fs.existsSync(root)) return false;
    try {
      return path.dirname(resolvedRunDir) === fs.realpathSync(root);
    } catch {
      return false;
    }
  });
}

/** The commit whose TREE is the code a stamp describes: snapshot when
 *  tracked files were dirty, else the baseline. Null for aligned/unbound
 *  stamps (no exact identity to compare against). */
export function stampedCodeCommit(origin: unknown): string | null {
  const record = origin as Record<string, unknown> | null;
  if (!record) return null;
  if (record.binding_quality === 'aligned_heuristic' || record.binding_quality === 'unbound') return null;
  const snapshot = typeof record.snapshot_commit === 'string' ? record.snapshot_commit : null;
  const baseline = typeof record.baseline_commit === 'string' ? record.baseline_commit : null;
  return snapshot ?? baseline;
}

/** True when two stamped code identities differ ONLY in control-plane
 *  bookkeeping — i.e. the RESEARCH code is the same tree. Throws when git
 *  cannot compare the objects (e.g. a recorded commit missing from this
 *  repository); callers map that to an explicit failure, never to "same". */
export function sameResearchCode(projectRoot: string, commitA: string, commitB: string): boolean {
  if (commitA === commitB) return true;
  const diff = execFileSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', projectRoot, 'diff', '--name-only', '-z', commitA, commitB],
    { encoding: 'utf-8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return diff
    .split('\0')
    .filter(line => line.length > 0)
    .every(line => {
      if (isControlPlanePath(line) || isTraceabilityArtifactPath(line)) return true;
      const outside = line === 'project_index.md' ? textOutsideRunIndex
        : line === 'research_notebook.md' ? textOutsideNotebookCurrentState : null;
      if (!outside) return false;
      const git = (args: string[]) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', projectRoot, ...args],
        { encoding: 'utf-8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
      const modeA = git(['ls-tree', commitA, '--', line]).split(' ')[0];
      const modeB = git(['ls-tree', commitB, '--', line]).split(' ')[0];
      if (!modeA || modeA !== modeB) return false;
      const a = outside(git(['show', `${commitA}:${line}`]));
      const b = outside(git(['show', `${commitB}:${line}`]));
      return a !== null && b !== null && a === b;
    });
}

/** Initial and retrospective records share the same create-only publication.
 * The ledger remains authoritative when the directory is read-only. */
export function publishInitialMirror(file: string, origin: unknown) {
  let directory: string | undefined;
  let identity: FileIdentity | undefined;
  const rollback = () => unlinkIfSameFile(file, identity);
  try {
    directory = fs.mkdtempSync(path.join(path.dirname(file), '.origin-'));
    const staged = path.join(directory, 'run_origin.json');
    writeBytesAtomicDurable(staged, `${JSON.stringify(origin, null, 2)}\n`);
    identity = fs.statSync(staged, { bigint: true });
    fs.linkSync(staged, file);
    fsyncParentDirectoryDurable(file);
    return { state: 'written', rollback } as const;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { state: 'existing' } as const;
    rollback();
    return { state: 'unwritable', rollback } as const;
  } finally {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** What a stamp rollback may do to the mirror file: undo only what THIS
 *  invocation wrote. Between our mirror write and the rollback a concurrent
 *  stamper may have won the ledger race and written ITS mirror — removing
 *  or overwriting the winner's file would orphan a successful stamp that
 *  just reported its mirror written. So: bytes on disk are ours → restore
 *  whatever preceded us (previous content, or remove what we created);
 *  bytes are anyone else's (or the file is gone) → leave it alone. */
export function mirrorRollbackAction(
  currentBytes: string | null,
  ourBytes: string,
  previousBytes: string | null,
): 'restore_previous' | 'remove' | 'leave' {
  if (currentBytes !== ourBytes) return 'leave';
  return previousBytes !== null ? 'restore_previous' : 'remove';
}

export type ExistingStampGrade =
  | { grade: 'unbound'; bindingQuality: 'unbound' }
  | { grade: 'same_tree'; bindingQuality: string }
  | { grade: 'untracked_delta'; bindingQuality: string; signalUntracked: number }
  | { grade: 'different_tree' };

/** Grade an already-recorded stamp against the CURRENT tree.
 *
 *  - unbound: neither capture identifies a tree. Equality is unknown.
 *  - same_tree: the tracked research code is the same AND no new
 *    code-bearing untracked paths appeared — a benign re-entry.
 *  - untracked_delta: the tracked tree is unchanged, but the recorded
 *    stamp claims an EXACT grade while the probe now sees SIGNAL
 *    untracked paths (the run's own directory, or outside the run roots).
 *    The recorded exactness no longer describes what a relaunch would
 *    execute; commit the new files or use a fresh run id. The signal
 *    scope is deliberate: FOREIGN runs' accumulation (which the honesty
 *    grade conservatively keeps counting) must not trip this, or every
 *    re-entry in a busy project would false-alarm — quality asks "how
 *    certain is this stamp" (full set), re-entry asks "did code RELEVANT
 *    TO THIS RUN change" (signal set).
 *  - different_tree: the tracked code itself changed — the honest
 *    response is a fresh run id, never a silent rebind.
 *
 *  The identity probe refreshes the git stat cache and may create
 *  dangling snapshot objects (pin:false — no ref is created). */
export function gradeExistingStamp(
  projectRoot: string,
  runId: string,
  recordedOrigin: RunOriginV1 | null,
): ExistingStampGrade {
  const probe = captureRunOrigin(projectRoot, runId, { pin: false });
  const knownCommit = stampedCodeCommit(recordedOrigin);
  const probeCommit = stampedCodeCommit(probe);
  if (recordedOrigin?.binding_quality === 'unbound' && probe.binding_quality === 'unbound') {
    return { grade: 'unbound', bindingQuality: 'unbound' };
  }
  if (!knownCommit || !probeCommit || !sameResearchCode(projectRoot, knownCommit, probeCommit)) {
    return { grade: 'different_tree' };
  }
  const recordedRecord = recordedOrigin as unknown as Record<string, unknown> | null;
  const recordedQuality = typeof recordedRecord?.binding_quality === 'string'
    ? recordedRecord.binding_quality
    : 'unknown';
  if (recordedQuality === 'exact_clean' || recordedQuality === 'exact_tracked_snapshot') {
    const signalUntracked = countCodeBearingUntracked(projectRoot, runId);
    if (signalUntracked > 0) {
      return { grade: 'untracked_delta', bindingQuality: recordedQuality, signalUntracked };
    }
  }
  return { grade: 'same_tree', bindingQuality: recordedQuality };
}

/** The run's declared OUTPUT paths, workspace-relative, read from its own
 *  manifest. A manifest may declare outputs anywhere inside the workspace
 *  (including under scripts/), so metabolism-vs-code cannot be decided by
 *  location alone — the declaration decides. Unreadable or malformed
 *  manifest → empty set (conservative: nothing gets excluded on its say-so). */
function declaredOutputPaths(
  projectRoot: string,
  ownRunPrefix: string,
  workspaces = findComputationWorkspaces(path.join(projectRoot, ownRunPrefix)),
): Set<string> {
  const declared = new Set<string>();
  for (const workspace of workspaces) {
    if (!workspace.manifestPath) continue;
    const workspacePrefix = workspace.workspaceRel === ''
      ? ownRunPrefix
      : path.posix.join(ownRunPrefix, workspace.workspaceRel);
    try {
      const parsed = JSON.parse(fs.readFileSync(workspace.manifestPath, 'utf-8')) as {
        outputs?: string[];
        steps?: Array<{ expected_outputs?: string[] }>;
      };
      for (const step of parsed.steps ?? []) {
        for (const output of stepOutputNames(parsed, step)) {
          if (typeof output === 'string' && output.length > 0) {
            declared.add(path.posix.join(workspacePrefix, output.split('\\').join('/')));
          }
        }
      }
    } catch {
      // Conservative: an unreadable manifest excludes nothing.
    }
  }
  return declared;
}

/** The runner's own write surface inside a run directory — files the
 *  execution machinery itself produces on every launch. Counting these as
 *  code deltas would flag every same-tree relaunch of a completed run. */
type ContainedRunDir =
  | { kind: 'ok'; runDir: string; runId: string }
  | { kind: 'rejected'; message: string };

/** Run writers use the canonical run root and refuse retired roots or aliases. */
function resolveContainedRunDirectory(
  projectRoot: string,
  target: string,
  verb: string,
): ContainedRunDir {
  // The caller may spell the run directory through the alias it used for the
  // project root; respell it under the admitted root so every later relative
  // reading (the historical-root check, the tracked-file listing) sees it.
  const spelled = resolveStampTarget(projectRoot, target);
  const contained = resolveUnderRoot(projectRoot, spelled);
  const runDir = contained ?? spelled;
  const targetRelative = path.relative(projectRoot, runDir).split(path.sep).join('/');
  if (targetRelative === 'team/runs' || targetRelative.startsWith('team/runs/')) {
    return { kind: 'rejected', message: `${verb}: team/runs is historical read-only evidence; use a distinct run id under artifacts/runs for new execution.` };
  }
  try { assertWritableRunId(projectRoot, path.basename(runDir)); } catch (error) {
    return { kind: 'rejected', message: `${verb}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) {
    return { kind: 'rejected', message: `${verb}: run directory not found: ${runDir}` };
  }
  if (fs.lstatSync(runDir).isSymbolicLink()) {
    return {
      kind: 'rejected',
      message: `${verb}: ${target} is a symlink; run directories must be real directories under a run root`,
    };
  }
  // Every directory between the project root and the run must be real as
  // well: the run inventory never follows an alias inside a run root, so a
  // run reached through one would be stamped where no reader looks.
  let cursor = path.resolve(projectRoot);
  for (const segment of contained === null ? [] : path.relative(cursor, contained).split(path.sep)) {
    cursor = path.join(cursor, segment);
    if (fs.lstatSync(cursor).isSymbolicLink()) {
      return {
        kind: 'rejected',
        message: `${verb}: ${target} passes through the symlink ${cursor}; run directories must be real directories under a run root`,
      };
    }
  }
  if (contained === null || !isInsideStampableRoot(projectRoot, runDir)) {
    return {
      kind: 'rejected',
      message: `${verb}: run directories live directly under artifacts/runs/; `
        + `${target} is outside the run root and would be invisible to the read model`,
    };
  }
  const runId = path.basename(runDir);
  return { kind: 'ok', runDir, runId };
}

function isRunnerWriteSurface(insideOwnRun: string, workspaceRels: string[]): boolean {
  // Prior attempts' archived residue: quarantined by the retry entrance,
  // never deleted; counting it as "unknown code delta" would demote every
  // post-retry stamp for bookkeeping the machinery itself created.
  if (insideOwnRun.startsWith('attempts/') || insideOwnRun.startsWith('artifacts/')) return true;
  // Executor payloads are run-produced evidence. This only narrows the re-entry
  // code-delta signal; captureRunOrigin still counts all untracked bytes.
  if (insideOwnRun.startsWith('research_team/')) return true;
  return isWorkspaceProduct(insideOwnRun, workspaceRels);
}

function isWorkspaceProduct(insideOwnRun: string, workspaceRels: string[]): boolean {
  // The runner's own entries under WHATEVER directory the manifest made
  // the workspace ('computation' is the convention, not a guarantee).
  const roots = workspaceRels.length > 0 ? workspaceRels : ['computation'];
  return roots.some((workspaceRel) => {
    const prefix = workspaceRel === '' ? '' : `${workspaceRel}/`;
    return insideOwnRun === `${prefix}execution_status.json`
      || insideOwnRun.startsWith(`${prefix}logs/`)
      || insideOwnRun.startsWith(`${prefix}outputs/`)
      || insideOwnRun.startsWith(`${prefix}workspace/`);
  });
}

/** Untracked paths that bear on THIS run's code identity, for re-entry
 *  grading. Signal = everything untracked EXCEPT (a) control-plane and
 *  traceability bookkeeping, (b) OTHER runs' directories (their
 *  accumulation is not this run's code — the honesty GRADE still counts
 *  them conservatively; this narrower scope answers a different question:
 *  did code relevant to this run change), (c) stray files directly ON a
 *  run root (indistinguishable from machine-maintained files — stated
 *  limit), and (d) inside the run's OWN directory, the runner's write
 *  surface plus the manifest's DECLARED expected outputs. Everything else
 *  in the own directory — a helper module, an undeclared file, the
 *  manifest itself — is conservatively signal: manifests may reference
 *  scripts anywhere in the workspace, so no location whitelist can clear
 *  a file as non-code, and an undeclared output SHOULD have been declared
 *  (the manifest contract) — its one-line fix is to declare or commit it. */
function countCodeBearingUntracked(projectRoot: string, runId: string): number {
  const output = execFileSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', projectRoot, 'ls-files', '--others', '--exclude-standard'],
    { encoding: 'utf-8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const ownRunPrefixes = [RUNS_ROOT_RELATIVE].map(root => `${root}/${runId}`);
  const declaredOutputs = new Set<string>(
    ownRunPrefixes.flatMap(prefix => [...declaredOutputPaths(projectRoot, prefix)]),
  );
  const workspaceRelsByPrefix = new Map<string, string[]>(
    ownRunPrefixes.map(prefix => [
      prefix,
      findComputationWorkspaces(path.join(projectRoot, prefix)).map(workspace => workspace.workspaceRel),
    ]),
  );
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .filter(line => !isTraceabilityArtifactPath(line))
    .filter(line => !isControlPlanePath(line))
    .filter((line) => {
      const own = ownRunPrefixes.find(prefix => line.startsWith(`${prefix}/`));
      if (own) {
        const inside = line.slice(own.length + 1);
        if (isRunnerWriteSurface(inside, workspaceRelsByPrefix.get(own) ?? [])) return false;
        if (declaredOutputs.has(line)) return false;
        return true;
      }
      // Inside a run root but another run's directory, or a stray file
      // directly on the root: not this run's code signal.
      if (line.startsWith('artifacts/runs/')) return false;
      return true;
    })
    .length;
}

export function stampRunDirectory(
  projectRoot: string,
  target: string,
  options: StampRunOptions,
): StampRunResult {
  const contained = resolveContainedRunDirectory(projectRoot, target, 'trace stamp');
  if (contained.kind === 'rejected') return contained;
  const { runDir, runId } = contained;
  // One logical stamp = one ULID for life: with --event-id the retry
  // entrance is the LEDGER (was this event already recorded?), not a
  // payload comparison — a re-capture would legitimately differ (time
  // moved, the tree may have moved) and must not read as divergence.
  // The short-circuit accepts ONLY a stamp event for THIS run: reusing
  // an id that belongs to any other event must fail loudly, never
  // report a stamp that was not taken. Validation happens BEFORE any
  // mirror write so a rejected id leaves no half-state behind.
  if (options.eventId) {
    if (!ULID_PATTERN.test(options.eventId)) {
      return {
        kind: 'rejected',
        message: `trace stamp: --event-id ${JSON.stringify(options.eventId)} is not a ULID`,
      };
    }
    const ledgerView = readValidityLedger(projectRoot);
    // Divergent ids are excluded from `events` by the reader's dedup —
    // check the defect list too, or a divergent id would sail past this
    // preflight into a mirror write before the append rejects it.
    if (ledgerView.integrity_defects.some(defect => defect.event_id === options.eventId)) {
      return {
        kind: 'rejected',
        message: `trace stamp: event ${options.eventId} is a ledger-integrity defect (divergent payloads); `
          + 'repair the ledger and mint a fresh event id',
      };
    }
    const existing = ledgerView.events.find(event => event.event_id === options.eventId);
    if (existing) {
      if (existing.event !== 'stamp' || existing.run_id !== runId) {
        return {
          kind: 'rejected',
          message: `trace stamp: event ${options.eventId} is already recorded as a ${existing.event} `
            + `for ${existing.run_id}; it cannot identify a stamp of ${runId}`,
        };
      }
      return { kind: 'already_recorded', runId: existing.run_id, eventId: options.eventId };
    }
  }
  // One run id, one stamp: a stamp already on the ledger (under another
  // event id) short-circuits before any capture or write. This unlocked
  // pre-read serves the common re-entry case; the race two concurrent
  // stampers would run past it is closed by the same predicate evaluated
  // INSIDE the append lock below.
  const preRead = readValidityLedger(projectRoot);
  const refusal = existingLaunchRefusal(projectRoot, runId, runDir, preRead);
  if (refusal) return { kind: 'rejected', message: refusal };
  const preKnown = preRead.runs.get(runId);
  if (preKnown?.stamped) {
    return { kind: 'run_already_stamped', runId, recordedOrigin: preKnown.origin };
  }
  const eventId = options.eventId ?? mintUlid();
  const origin = captureRunOrigin(projectRoot, runId, {
    deps: options.deps ?? {},
    eventId,
  });
  // Mirror attempted before the append so its outcome is recorded in the
  // authoritative event; AUTHORITY stays with the ledger regardless of
  // write order (all consumers read the ledger, D2).
  const mirror = publishInitialMirror(path.join(runDir, 'run_origin.json'), origin);
  if (mirror.state === 'existing') {
    return { kind: 'rejected', message: 'An origin appeared during capture. Recheck this run before proceeding.' };
  }
  const mirrorWritten = mirror.state === 'written';
  const payload = {
    ...(origin as unknown as Record<string, unknown>),
    ...(mirrorWritten ? {} : { run_dir_unwritable: true }),
  };
  const event = buildValidityEvent({
    event: 'stamp',
    run_id: runId,
    actor: options.actor,
    reason: null,
    stamp: payload as ValidityEventV1['stamp'],
    event_id: eventId,
    ts_utc: (payload as { captured_at_utc: string }).captured_at_utc,
  });
  let appendOutcome;
  try {
    appendOutcome = appendValidityEvent(projectRoot, event, { onlyIfRunUnstamped: true });
  } catch (error) {
    mirror.rollback();
    throw error;
  }
  if (appendOutcome === 'skipped_run_already_stamped') {
    // A concurrent stamper won the race between our pre-read and the lock:
    // their stamp is the record, our capture and mirror are not. Roll the
    // mirror back and report theirs.
    mirror.rollback();
    const postRead = readValidityLedger(projectRoot);
    return {
      kind: 'run_already_stamped',
      runId,
      recordedOrigin: postRead.runs.get(runId)?.origin ?? null,
    };
  }
  if (appendOutcome === 'skipped_attempt_not_chain_head') {
    // Plain stamps never pass onlyIfAttemptChainHead; reaching this arm
    // would mean the option object above changed without this fork.
    mirror.rollback();
    throw new Error('unreachable: plain stamp append reported an attempt-chain skip');
  }
  // Keep the project index current without changing the user's notebook.
  if (appendOutcome === 'appended') {
    try {
      // The run INDEX changes on every new stamp by design (its whole
      // purpose is to show every run) — no registry gate here.
      refreshRunIndexBlock(projectRoot, { insertIfMissing: false });
    } catch {
      // surfaced on the next status/current read as out-of-sync
    }
  }
  return {
    kind: 'stamped',
    runId,
    eventId: event.event_id,
    origin: payload as unknown as RunOriginV1,
    mirrorWritten,
    appendOutcome,
  };
}

/** ---- Attempt–run separation: the retry entrance -------------------------
 *
 *  A run id names one EXPERIMENT SLOT; each execution of it is an ATTEMPT
 *  with its own launch-time code capture. A crash that provably (or, for
 *  hand runs, declaredly) produced no retained result is retriable under
 *  the SAME id at near-zero ceremony: one atomic `attempt` ledger event
 *  closes the failed ordinal (typed outcome + machine evidence + quarantine
 *  record) and embeds the NEXT attempt's fresh origin — a silent rebind is
 *  unrepresentable because a new binding can only ride inside a closure.
 *  Content-wrong results NEVER pass here: they keep the full supersede/void
 *  ceremony and a fresh id.
 */

export type RetryEvidence = {
  method: 'execution_status' | 'outputs_scan' | 'declared';
  detail: string;
  execution_status_sha256?: string;
  exit_code?: number;
  quarantined_paths_count?: number;
};

export type OpenRetryResult =
  | { kind: 'rejected'; message: string }
  | { kind: 'already_recorded'; runId: string; eventId: string }
  | { kind: 'attempt_conflict'; runId: string; message: string }
  | {
    kind: 'retried';
    runId: string;
    eventId: string;
    closedOrdinal: number;
    openedOrdinal: number | null; // null = record-only closure
    previousOutcome: 'failed' | 'missing' | 'stalled' | 'declared_no_result';
    evidence: RetryEvidence;
    quarantinedTo: string | null;
    origin: RunOriginV1 | null;
    mirrorWritten: boolean;
  };

/** Where a run's computation actually lives. `nullius run --manifest`
 *  accepts a manifest ANYWHERE inside the run directory and derives the
 *  workspace (and the runner's execution_status.json) from the manifest's
 *  own directory — so every boundary that hardcoded computation/ was blind
 *  to a relocated manifest. This discovery is the one shared answer:
 *  directories (bounded depth, attempts/ excluded — quarantined residue
 *  must never read as a live workspace) that hold a manifest or a status
 *  file. */
export type ComputationWorkspace = {
  /** Run-relative posix path ('' = the run root itself). */
  workspaceRel: string;
  manifestPath: string | null;
  statusPath: string | null;
};

export function findComputationWorkspaces(
  runDir: string,
  stats?: { truncated: boolean },
): ComputationWorkspace[] {
  const found: ComputationWorkspace[] = [];
  // The manifest may sit at ANY depth (prepareManifest only requires
  // containment in the run directory), so discovery has no depth cap — a
  // capped walk would leave every boundary blind to a deep workspace. The
  // walk stays cheap by pruning a discovered workspace's own product
  // subtrees (logs/outputs/workspace — a manifest planted inside runner
  // products is not an execution surface), never following directory
  // symlinks, and bounding pathological trees by visited-directory count.
  // Hitting the bound is REPORTED via `stats.truncated` — a truncated walk
  // may have missed a workspace, and every boundary consuming this must
  // refuse to rule rather than rule on a partial survey.
  let visited = 0;
  const walk = (rel: string): void => {
    if (visited >= 10_000) {
      if (stats) stats.truncated = true;
      return;
    }
    visited += 1;
    const abs = rel === '' ? runDir : path.join(runDir, rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    const fileNames = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    const isWorkspace = fileNames.has('manifest.json') || fileNames.has('execution_status.json');
    if (isWorkspace) {
      const statusPath = fileNames.has('execution_status.json') ? path.join(abs, 'execution_status.json') : null;
      let manifestPath = fileNames.has('manifest.json') ? path.join(abs, 'manifest.json') : null;
      if (statusPath) {
        try {
          // A native status names the exact run-relative manifest. A decoy
          // manifest.json beside it must not change the budget or input set.
          const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
          if (Object.hasOwn(status, 'manifest_path')) {
            const name = typeof status.manifest_path === 'string' ? path.posix.basename(status.manifest_path) : '';
            manifestPath = fileNames.has(name) && path.posix.join(rel, name) === status.manifest_path
              ? path.join(abs, name) : null;
          }
        } catch {
          // The retry entrance refuses unreadable status before any move.
        }
      }
      found.push({
        workspaceRel: rel,
        manifestPath,
        statusPath,
      });
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      // Manifest preparation accepts dot-prefixed directories, so discovery
      // must walk them too — only .git (never an execution surface) stays
      // out. Staging directories live under attempts/, excluded at the
      // root.
      if (entry.name === '.git') continue;
      if (rel === '' && (entry.name === 'attempts' || entry.name === 'artifacts')) continue;
      if (isWorkspace && (entry.name === 'logs' || entry.name === 'outputs' || entry.name === 'workspace')) continue;
      walk(rel === '' ? entry.name : path.posix.join(rel, entry.name));
    }
  };
  walk('');
  return found;
}

/** Every INPUT path a manifest declares, workspace-relative → run-relative:
 *  the manifest itself, the scripts it names, and the declared dependency
 *  surface (lock files, data files, external dependency refs) — all of
 *  which the relaunch requires in place. Malformed entries (absolute,
 *  dot-dot, URI-schemed) are simply not credited — conservative toward the
 *  product side. */
function manifestInputPaths(workspace: ComputationWorkspace, runDir: string): Set<string> {
  const inputs = new Set<string>();
  if (!workspace.manifestPath) return inputs;
  const prefix = workspace.workspaceRel;
  const toRunRel = (wsRel: string): string => (prefix === '' ? wsRel : path.posix.join(prefix, wsRel));
  inputs.add(toRunRel(path.basename(workspace.manifestPath)));
  const directory = path.dirname(workspace.manifestPath);
  const outputs = new Set<string>();
  const credit = (declared: unknown, argument = false): void => {
    if (typeof declared !== 'string' || declared.length === 0) return;
    const file = resolveUnderRoot(directory, declared);
    if (!file || (argument && outputs.has(file)) || !fs.existsSync(file) || !fs.lstatSync(file).isFile()) return;
    const name = path.relative(directory, file).split(path.sep).join('/');
    if (name !== 'execution_status.json' && !name.startsWith('logs/')) inputs.add(toRunRel(name));
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(workspace.manifestPath, 'utf-8')) as {
      entry_point?: { script?: string };
      outputs?: string[];
      steps?: Array<{ script?: string; args?: string[]; expected_outputs?: string[] }>;
      preflight?: string[];
      dependencies?: {
        lock_files?: string[];
        data_files?: string[];
        external_dependency_refs?: Array<{ path?: string }>;
      };
    };
    for (const step of parsed.steps ?? []) {
      for (const output of stepOutputNames(parsed, step)) outputs.add(path.resolve(directory, output));
    }
    credit(parsed.entry_point?.script?.trim());
    for (const step of parsed.steps ?? []) {
      credit(step.script?.trim());
      for (const arg of fileArgumentCandidates(step.args)) credit(arg, true);
    }
    for (const arg of fileArgumentCandidates(parsed.preflight)) credit(arg, true);
    for (const lockFile of parsed.dependencies?.lock_files ?? []) credit(lockFile);
    for (const dataFile of parsed.dependencies?.data_files ?? []) credit(dataFile);
    // An external dependency can live outside this workspace but still
    // inside the run. It must not move into its own attempt archive.
    for (const ref of parsed.dependencies?.external_dependency_refs ?? []) {
      if (typeof ref?.path !== 'string' || !path.isAbsolute(ref.path)) continue;
      const file = resolveUnderRoot(runDir, ref.path);
      if (file && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
        inputs.add(path.relative(runDir, file).split(path.sep).join('/'));
      }
    }
  } catch {
    // Unreadable manifest credits nothing as input beyond itself.
  }
  return inputs;
}

/** Run-relative paths of files git tracks inside this run directory.
 *  Tracked files are part of the captured tree by definition — moving one
 *  would DIRTY the very tree the fresh capture is about to bind, so they
 *  are residue (they exist) but never movable. An unbound project can
 *  operate without Git. A bound run must not silently lose this protection. */
function trackedPathsUnder(projectRoot: string, runDir: string, bound: boolean): Set<string> {
  const tracked = new Set<string>();
  const contained = resolveUnderRoot(projectRoot, runDir);
  if (contained === null) return tracked;
  const rel = path.relative(path.resolve(projectRoot), contained);
  try {
    const output = execFileSync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', projectRoot, 'ls-files', '-z', '--', rel],
      { encoding: 'utf-8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const prefix = `${rel.split(path.sep).join('/')}/`;
    for (const line of output.split('\0')) {
      if (line.startsWith(prefix)) tracked.add(line.slice(prefix.length));
    }
  } catch (error) {
    if (bound) throw error;
  }
  return tracked;
}

/** A stow record and its ignored bytes are a single, run-relative unit.
 * Keep status reads cheap. Only the write preflight needs to look for
 * historical manifests below the current run. */
export function hasStoredRunOutputs(runDir: string): boolean {
  try {
    return !!fs.lstatSync(path.join(runDir, 'bulk_manifest.json'), { throwIfNoEntry: false });
  } catch {
    return true;
  }
}

function retryStorageRefusal(runDir: string): string | null {
  const refusal = 'bulk_manifest.json binds stored output paths. Keep the recorded run intact and use a fresh run id';
  // Older storage policies could record several runs in one manifest.
  // Do not move one of its entries, or block an unrelated sibling.
  const shared = path.join(path.dirname(runDir), 'bulk_manifest.json');
  const info = fs.lstatSync(shared, { throwIfNoEntry: false });
  if (info) {
    if (!info.isFile()) return refusal;
    try {
      const manifest = JSON.parse(fs.readFileSync(shared, 'utf8'));
      const prefix = path.basename(runDir) + '/';
      if (manifest.entries.some((entry: { path: string }) => entry.path.startsWith(prefix))) return refusal;
    } catch {
      return refusal;
    }
  }
  const pending = [runDir];
  let visited = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    if (++visited > 10_000) return 'storage scan truncated; preserve the existing evidence and use a fresh run id';
    if (hasStoredRunOutputs(dir)) return refusal;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.git' || (dir === runDir && entry.name === 'attempts')) continue;
      pending.push(path.join(dir, entry.name));
    }
  }
  return null;
}

/** The PRODUCT surface of the current attempt, one enumeration shared by
 *  the residue check (is there anything a resultless crash left behind?)
 *  and the quarantine (what must move aside so attempt N's bytes cannot
 *  ride into attempt N+1's binding). Sharing one walk is the point — the
 *  two consumers drifting apart is exactly how a checkpoint file stayed
 *  live while the residue check reported the surface handled.
 *
 *  Classification, walking from the run root:
 *  - bookkeeping at the root (run_origin.json, attempts/, a root-level
 *    manifest.json) is neither residue nor movable;
 *  - manifest-credited inputs (each workspace's manifest + the scripts it
 *    names) stay;
 *  - a root-level computation/ WITHOUT a workspace anywhere under it keeps the
 *    legacy convention: it is an input-staging area, and only the runner's
 *    own four entries under it count (a launch that dies before its first
 *    product must still heal as `missing`);
 *  - everything else — runner write surface, declared outputs, terminal
 *    artifacts/, checkpoints, ANY undeclared write — is residue; the
 *    movable subset excludes git-tracked files (part of the captured tree)
 *    and recurses into directories that mix inputs or tracked files with
 *    products. */
function enumerateAttemptProducts(
  projectRoot: string,
  runDir: string,
  bound: boolean,
): { workspaces: ComputationWorkspace[]; residue: string[]; movable: string[]; truncated: boolean; conflict?: string } {
  const discovery = { truncated: false };
  const workspaces = findComputationWorkspaces(runDir, discovery);
  const inputs = new Set<string>();
  for (const workspace of workspaces) {
    for (const input of manifestInputPaths(workspace, runDir)) inputs.add(input);
  }
  const tracked = trackedPathsUnder(projectRoot, runDir, bound);
  const residue: string[] = [];
  const movable: string[] = [];
  const runPrefix = path.relative(projectRoot, runDir).split(path.sep).join('/') + '/';
  const declared = declaredOutputPaths(projectRoot, runPrefix, workspaces);
  const workspaceRels = workspaces.map(workspace => workspace.workspaceRel);
  const product = (name: string) => declared.has(runPrefix + name)
    || name === 'artifacts/computation_result_v1.json' || isWorkspaceProduct(name, workspaceRels);
  // A brief guides later reads of the run even when it is untracked. A
  // declared output cannot also be kept live under the guise of a brief.
  const brief = readTaskBriefNavigation(projectRoot);
  // A historical conflict cannot be resolved by moving a required input.
  const outputKeys = new Set([...declared].map(portableFileKey));
  let conflict = [...inputs].find(name => outputKeys.has(portableFileKey(runPrefix + name)));
  const briefs = ['task_brief.md'];
  if (brief.status === 'available' && brief.path?.startsWith(runPrefix)) briefs.push(brief.path.slice(runPrefix.length));
  for (const name of briefs) {
    if (!fs.lstatSync(path.join(runDir, name), { throwIfNoEntry: false })?.isFile()) continue;
    if (product(name)) conflict = name;
    else inputs.add(name);
  }
  for (const name of tracked) {
    if (!inputs.has(name) && product(name) && fs.existsSync(path.join(runDir, name))) {
      conflict = name;
      break;
    }
  }
  const hasPrefixIn = (set: Set<string>, rel: string): boolean => {
    const prefix = `${rel}/`;
    for (const candidate of set) {
      if (candidate.startsWith(prefix)) return true;
    }
    return false;
  };
  const hasComputationWorkspace = workspaceRels.some(rel => rel === 'computation' || rel.startsWith('computation/'));
  const classify = (rel: string): void => {
    const abs = rel === '' ? runDir : path.join(runDir, rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : path.posix.join(rel, entry.name);
      // Root-level bookkeeping is neither residue nor movable: the mirror,
      // the attempt archives, a root-level manifest, and the A3 approval
      // audit trail (approvals/ holds the packets pending approvals are
      // read back from — archiving it would sever a pending approval).
      if (rel === '' && (entry.name === 'run_origin.json' || entry.name === 'attempts'
        || entry.name === 'manifest.json' || entry.name === 'approvals')) {
        continue;
      }
      if (inputs.has(childRel)) continue;
      if (entry.isDirectory()) {
        if (rel === '' && entry.name === 'computation' && !hasComputationWorkspace) {
          // Legacy input-staging convention: only the runner's entries count.
          for (const runnerEntry of RUNNER_PRODUCT_ENTRIES) {
            const runnerRel = path.posix.join('computation', runnerEntry);
            if (!fs.existsSync(path.join(runDir, runnerRel))) continue;
            residue.push(runnerRel);
            if (!tracked.has(runnerRel) && !hasPrefixIn(tracked, runnerRel)) movable.push(runnerRel);
          }
          continue;
        }
        if (hasPrefixIn(inputs, childRel) || hasPrefixIn(tracked, childRel)) {
          classify(childRel);
          continue;
        }
        residue.push(childRel);
        movable.push(childRel);
      } else {
        residue.push(childRel);
        if (!tracked.has(childRel)) movable.push(childRel);
      }
    }
  };
  classify('');
  return { workspaces, residue, movable, truncated: discovery.truncated, conflict };
}

/** The terminal result artifact a COMPLETED front-door run writes. The
 *  status file is runner-owned but mutable on disk; the terminal artifact
 *  is a second, independent completion witness — a retry that trusted the
 *  status file alone could be laundered by hand-editing one JSON field. */
export type TerminalResultWitness = 'completed' | 'absent' | 'unreadable' | 'other';

export function readTerminalResultWitness(runDir: string, runId?: string, originEventId?: string): TerminalResultWitness {
  const artifactPath = path.join(runDir, 'artifacts', 'computation_result_v1.json');
  // Existence is judged by the ENTRY (lstat), not by what it resolves to:
  // existsSync follows symlinks, so a dangling symlink planted where the
  // artifact lived would read as 'absent' — reopening exactly the
  // laundering path the witness closes. An entry that exists but cannot
  // be read (dangling link, permission, truncation) is 'unreadable' — and
  // so is an entry whose EXISTENCE cannot be determined (an unsearchable
  // parent directory): only "provably no entry" (ENOENT/ENOTDIR) may say
  // 'absent'.
  try {
    if (!fs.lstatSync(artifactPath).isFile()) return 'unreadable';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable';
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(artifactPath, 'utf-8')) as {
      execution_status?: string;
      status?: string;
      ok?: boolean;
      run_id?: string;
      origin_event_id?: string;
    };
    if (runId && ((parsed.run_id !== undefined && parsed.run_id !== runId)
      || (parsed.origin_event_id !== undefined && parsed.origin_event_id !== originEventId))) return 'unreadable';
    // The canonical artifact (computation/result.ts) records
    // `execution_status`; the extra spellings keep hand-written or older
    // artifacts conservative.
    if (parsed.execution_status === 'completed' || parsed.status === 'completed' || parsed.ok === true) {
      return 'completed';
    }
    return 'other';
  } catch {
    // An UNREADABLE witness is fail-closed at every consumer: a truncated
    // or corrupted artifact plus a removed status file must never read as
    // "nothing completed here" — that is precisely the laundering shape
    // the witness exists to block.
    return 'unreadable';
  }
}

/** The runner's own write entries under a workspace directory. */
const RUNNER_PRODUCT_ENTRIES = ['execution_status.json', 'logs', 'outputs', 'workspace'];

/** Recursively merge-move the contents of `fromDir` into `toDir`,
 *  preserving relative structure. A child whose destination already exists
 *  as a non-directory (or whose rename fails) is left in place — visible,
 *  never lost, never overwritten. Returns the number of renames performed. */
function moveTreeMerge(fromDir: string, toDir: string): number {
  let moved = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(fromDir, { withFileTypes: true });
  } catch {
    return moved;
  }
  for (const entry of entries) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (fs.existsSync(to)) {
      if (entry.isDirectory() && fs.statSync(to).isDirectory()) {
        moved += moveTreeMerge(from, to);
      }
      // Non-directory collision: leave staged, visible.
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      moveEntryDurable(from, to);
      moved += 1;
    } catch {
      // leave in place; visible, never lost
    }
  }
  try {
    fs.rmdirSync(fromDir);
  } catch {
    // non-empty leftovers stay visible
  }
  return moved;
}

/** Quarantine the failed attempt's PRODUCTS (the shared enumeration's
 *  movable set — runner write surface, declared outputs, terminal
 *  artifacts/, checkpoints, undeclared writes; git-tracked files and
 *  manifest-credited inputs stay) into a PRIVATE staging directory first;
 *  only the appended winner promotes it to the canonical
 *  attempts/attempt-<N>/ name. Two concurrent retries therefore never
 *  share an archive: each stages its own moves, the race loser restores
 *  from ITS OWN staging only, and the winner's products are untouchable by
 *  the loser's rollback. Structure inside staging mirrors the run-relative
 *  layout, so promote and restore are the same generic merge-move. */
function quarantineFailedAttempt(
  runDir: string,
  eventId: string,
  closedOrdinal: number,
  movable: string[],
): { staging: string | null; moved: number; failed: string[] } {
  // The staging name carries the ordinal the products BELONG to, so a
  // later recovery can decide their rightful place (the ordinal's
  // canonical archive if someone else closed it, the live surface if the
  // chain never moved) instead of blindly restoring attempt N's bytes
  // onto a surface already bound to attempt N+1.
  const stagingRel = path.join('attempts', `.staging-${eventId}-o${closedOrdinal}`);
  const stagingAbs = path.join(runDir, stagingRel);
  let moved = 0;
  const failed: string[] = [];
  for (const rel of movable) {
    const from = path.join(runDir, rel);
    if (!fs.existsSync(from)) continue;
    const to = path.join(stagingAbs, rel);
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      moveEntryDurable(from, to);
      moved += 1;
    } catch {
      // A product that CANNOT move is a product that would stay live under
      // the next attempt's binding — the caller must refuse, not proceed.
      failed.push(rel);
    }
  }
  if (moved === 0) {
    // Nothing of ours is inside; the mkdir skeleton left by failed renames
    // must not survive — an empty .staging-* would lock every later retry
    // behind the in-flight refusal while promising a self-heal that has
    // nothing to heal. EMPTY directories only, never a recursive delete: a
    // caller-supplied --event-id can make two invocations share this
    // staging name, and a recursive remove would erase the sibling's
    // staged products.
    removeEmptyDirTree(stagingAbs);
  }
  return { staging: moved > 0 ? stagingRel : null, moved, failed };
}

/** Remove a directory tree that consists ONLY of empty directories,
 *  bottom-up; any file (or unremovable entry) stops that branch. Exported
 *  for its negative control — the semantics (skeleton dies, content
 *  survives) are load-bearing for concurrent stagings sharing a name. */
export function removeEmptyDirTree(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeEmptyDirTree(path.join(dir, entry.name));
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    // non-empty (or protected) stays visible
  }
}

/** Move whatever remains of a staging directory to the visible
 *  attempts/unattributed-* parking name. Nothing may survive under the
 *  retry-blocking .staging-* name once its invocation is over. */
function parkStagingRemainder(runDir: string, stagingRel: string, eventId: string): void {
  const from = path.join(runDir, stagingRel);
  if (!fs.existsSync(from)) return;
  const dest = path.join(runDir, 'attempts', `unattributed-${eventId}`);
  try {
    if (!fs.existsSync(dest)) moveEntryDurable(from, dest);
    else moveTreeMerge(from, dest);
  } catch {
    // deepest fallback: stays visible under the staging name
  }
}

/** Promote this invocation's staging to the canonical archive name. If the
 *  canonical name already exists (a prior attempt archived there — one
 *  canonical dir per ordinal), merge by moving staging entries under it. */
function promoteQuarantine(runDir: string, stagingRel: string, closedOrdinal: number): string {
  const destRel = path.join('attempts', `attempt-${closedOrdinal}`);
  const destAbs = path.join(runDir, destRel);
  const stagingAbs = path.join(runDir, stagingRel);
  if (!fs.existsSync(destAbs)) {
    moveEntryDurable(stagingAbs, destAbs);
    return destRel;
  }
  moveTreeMerge(stagingAbs, destAbs);
  return destRel;
}

function restoreQuarantine(runDir: string, stagingRel: string): void {
  // Rollback for the lost race — restores ONLY this invocation's staged
  // moves; the winner's archive is a different directory by construction.
  // Staging mirrors run-relative structure, so restoring is merging the
  // staging tree back onto the run root.
  const stagingAbs = path.join(runDir, stagingRel);
  if (!fs.existsSync(stagingAbs)) return;
  moveTreeMerge(stagingAbs, runDir);
}

/** How long a staging directory may sit before a later retry treats it as
 *  the debris of a CRASHED invocation (rather than a concurrent one still
 *  in flight) and recovers it. In-flight retries hold staging for seconds. */
const STALE_STAGING_MS = 10 * 60_000;

/** Parse a staging directory name: `.staging-<eventId>-o<ordinal>` (the
 *  ordinal the staged products belong to), tolerating the earlier
 *  ordinal-less form. Null for anything else. */
function parseStagingName(name: string): { eventId: string; ordinal: number | null } | null {
  if (!name.startsWith('.staging-')) return null;
  const rest = name.slice('.staging-'.length);
  const match = /^([0-9A-HJKMNP-TV-Z]{26})(?:-o([1-9]\d*))?$/.exec(rest);
  if (!match) return null;
  if (!ULID_PATTERN.test(match[1]!)) return null;
  return { eventId: match[1]!, ordinal: match[2] ? Number(match[2]) : null };
}

/** Staging directories whose event id the ledger does NOT know: either a
 *  retry in flight right now or one that crashed inside the recovery
 *  window. Their contents are part of the surface being judged, so while
 *  one exists no honest evidence reading is possible. */
function listUnrecordedStagings(runDir: string, view: ValidityLedgerView): string[] {
  const attemptsDir = path.join(runDir, 'attempts');
  let entries: string[];
  try {
    entries = fs.readdirSync(attemptsDir);
  } catch {
    return [];
  }
  const unrecorded: string[] = [];
  for (const name of entries) {
    const parsed = parseStagingName(name);
    if (!parsed) continue;
    if (!view.events.some(event => event.event_id === parsed.eventId)) unrecorded.push(name);
  }
  return unrecorded;
}

/** Crash recovery for the two windows a prior retry can die in:
 *  - staged but never appended (event id absent from the ledger) → the
 *    products belong back on the live surface;
 *  - appended but never promoted (closure recorded, archive still under
 *    the private staging name) → finish the promotion.
 *  Age-gated so a CONCURRENT retry's live staging is never touched. */
function recoverOrphanStagings(runDir: string, view: ValidityLedgerView, runId: string): void {
  const attemptsDir = path.join(runDir, 'attempts');
  let entries: string[];
  try {
    entries = fs.readdirSync(attemptsDir);
  } catch {
    return;
  }
  const entry = view.runs.get(runId);
  const closureOrdinals = new Set((entry?.attempts.closures ?? []).map(closure => closure.ordinal));
  // Whatever a recovery pass could not place (a file-vs-file collision
  // with the recreated live surface, a permission failure) must not stay
  // under the .staging-* name — that name blocks every future retry with
  // a promise of self-healing it can no longer keep; parkStagingRemainder
  // moves it to the visible attempts/unattributed-* name.
  for (const name of entries) {
    const parsed = parseStagingName(name);
    if (!parsed) continue;
    const rel = path.join('attempts', name);
    try {
      if (Date.now() - fs.statSync(path.join(runDir, rel)).mtimeMs < STALE_STAGING_MS) continue;
    } catch {
      continue;
    }
    const recorded = view.events.find(event => event.event_id === parsed.eventId);
    if (recorded) {
      // Appended but never promoted: finish the promotion under the
      // ordinal the EVENT says it closed.
      if (recorded.event === 'attempt' && recorded.run_id === runId) {
        const closes = (recorded as { attempt?: { closes_ordinal?: number } }).attempt?.closes_ordinal;
        if (typeof closes === 'number') {
          try {
            promoteQuarantine(runDir, rel, closes);
          } catch {
            // parked below
          }
          parkStagingRemainder(runDir, rel, parsed.eventId);
        }
      }
      continue;
    }
    // Unrecorded: the append never landed. The products belong to the
    // ordinal the staging name carries — where they go depends on what the
    // chain did since:
    //  - that ordinal is CLOSED now (a sibling won) → they are that closed
    //    attempt's residue; promote into its canonical archive. Restoring
    //    them live would hand attempt N's bytes to attempt N+1's binding.
    //  - the chain never moved (head still that ordinal, unclosed) → the
    //    live surface is still theirs; restore for honest re-evidence.
    //  - anything else (legacy nameless ordinal on an advanced chain,
    //    inconsistent state) → park visibly under attempts/unattributed-*,
    //    never guessed onto the live surface.
    const ordinal = parsed.ordinal;
    if (ordinal !== null && closureOrdinals.has(ordinal)) {
      try {
        promoteQuarantine(runDir, rel, ordinal);
      } catch {
        // parked below
      }
    } else if (
      (ordinal !== null && entry?.attempts.latest_ordinal === ordinal)
      || (ordinal === null && (entry?.attempts.latest_ordinal ?? 1) === 1 && closureOrdinals.size === 0)
    ) {
      restoreQuarantine(runDir, rel);
    }
    // Whether promoted, restored, or unattributable: nothing may remain
    // under the blocking .staging-* name after a recovery pass.
    parkStagingRemainder(runDir, rel, parsed.eventId);
  }
}

function retryBinding(projectRoot: string, runId: string, view: ValidityLedgerView) {
  const entry = view.runs.get(runId);
  if (!entry || !entry.stamped || entry.attempts.latest_ordinal < 1) {
    return {
      kind: 'rejected' as const,
      message: `trace retry: ${runId} carries no origin binding — stamp the first attempt with \`nullius trace stamp\`, `
        + 'then retry only after a resultless crash',
    };
  }
  if (entry.validity !== 'active') {
    return {
      kind: 'rejected' as const,
      message: `trace retry: ${runId} is ${entry.validity} — a DECIDED run is content territory; `
        + 'reinstate first if the decision was wrong, or open a fresh run id',
    };
  }
  if (entry.conflicting_stamps || entry.attempts.conflicting_attempts || entry.no_authoritative_identity
    || entry.attempts.chain_defect) {
    return {
      kind: 'rejected' as const,
      message: `trace retry: ${runId} has ledger integrity or attempt-chain defects; repair the record first — `
        + 'a retry must chain from an unambiguous binding',
    };
  }
  const bindingQuality = (entry.origin as { binding_quality?: string } | null)?.binding_quality ?? null;
  if (entry.backfilled || bindingQuality === 'aligned_heuristic') {
    return {
      kind: 'rejected' as const,
      message: `trace retry: ${runId}'s ${bindingQuality} origin was reconstructed after the fact; use a fresh run id`,
    };
  }
  const registry = validateResultRegistry(projectRoot, view);
  if (registry.rows.some(row => row.run_id === runId || row.source?.run_id === runId)) {
    return {
      kind: 'rejected' as const,
      message: `trace retry: ${runId} is named by the results registry — a consumed result never takes the `
        + 'cheap path; supersede or void it (full ceremony) and open a fresh run id',
    };
  }
  return { kind: 'eligible' as const, entry };
}

/** A manually stamped first launch has no native status yet. It still owns
 * its identity, including any withdrawal, closure or recorded consumption. */
function existingLaunchRefusal(projectRoot: string, runId: string, runDir: string, view: ValidityLedgerView): string | null {
  const entry = view.runs.get(runId);
  if (!entry?.stamped) {
    if (entry && (entry.validity !== 'active' || entry.no_authoritative_identity)) {
      return `Cannot launch ${runId} with a decided or conflicting identity. Use a fresh run id.`;
    }
    if (fs.lstatSync(path.join(runDir, 'run_origin.json'), { throwIfNoEntry: false })) {
      return `Preserve the existing run_origin.json for ${runId} without a matching ledger record. Use a fresh run id.`;
    }
    return null;
  }
  const permission = retryBinding(projectRoot, runId, view);
  if (permission.kind === 'rejected') return permission.message;
  if (entry.attempts.latest_failed) return 'The latest attempt was closed without opening a retry. Use a fresh run id.';
  return null;
}

type RetryStatus = {
  run_id?: string;
  started_at?: string;
  status?: string;
  errors?: string[];
  manifest_path?: string;
  manifest_sha256?: string;
  origin_event_id?: string;
  deadline_at?: string | null;
};

/** The manifest that incurred the failure supplies the cap. If status
 * names a manifest, its disappearance or replacement cannot relax it. */
function retryBudgetRefusal(
  status: RetryStatus, manifest: string | null, attempts: number,
): string | null {
  if (!manifest) return status.manifest_path !== undefined ? 'the recorded manifest is unavailable' : null;
  try {
    const bytes = fs.readFileSync(manifest);
    if (status.manifest_sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== status.manifest_sha256) {
      return 'the recorded manifest changed; use a fresh run id';
    }
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (status.manifest_path && parsed.computation_budget?.max_runtime_minutes !== undefined && status.deadline_at == null) {
      return 'the prior execution has no anchored deadline; use a fresh run id';
    }
    const cap = parsed.max_attempts;
    if (cap === undefined) return null;
    if (!Number.isSafeInteger(cap) || cap < 1) return 'invalid manifest crash budget';
    return attempts >= cap ? `has exhausted its ${cap}-attempt crash budget; use a fresh run id` : null;
  } catch {
    return 'the recorded manifest is unreadable; use a fresh run id';
  }
}

/** A failed native launch must already own an eligible binding. Check
 * before CLI reset and approval, then repeat at the retry entrance. */
export function failedLaunchRefusal(
  projectRoot: string, runDir: string, manifestPath: string, status: RetryStatus,
): string | null {
  const contained = resolveContainedRunDirectory(projectRoot, runDir, 'trace retry');
  if (contained.kind === 'rejected') return contained.message;
  const { runId } = contained;
  if (hasStoredRunOutputs(runDir)) return 'bulk_manifest.json binds stored output paths. Use a fresh run id.';
  const permission = retryBinding(projectRoot, runId, readValidityLedger(projectRoot));
  if (permission.kind === 'rejected') return permission.message;
  const { entry } = permission;
  if (!status.origin_event_id || status.origin_event_id !== entry.origin?.event_id || entry.attempts.latest_failed) {
    return 'the prior execution lacks the current attempt origin binding; use a fresh run id';
  }
  if (status.manifest_path !== path.relative(runDir, manifestPath).split(path.sep).join('/') || !status.manifest_sha256) {
    return 'the prior execution used a different or unverified manifest; use a fresh run id';
  }
  return retryBudgetRefusal(status, manifestPath, entry.attempts.crash_retry_count + 1);
}

/** Manual retry moves the last native status out of the live workspace.
 * The attempt event binds its bytes. Later empty-attempt self-heals must
 * not grant a fresh clock, or let a replacement manifest relax its cap. */
export function archivedRetryWindow(
  projectRoot: string, runId: string, runDir: string, manifestPath: string,
): { started_at: string; deadline_at: string | null } | { refusal: string } | null {
  if (!isInsideStampableRoot(projectRoot, runDir)) return null;
  let view: ValidityLedgerView;
  try {
    view = readValidityLedger(projectRoot);
  } catch (error) {
    // First launches report an unavailable ledger through the launch stamp.
    // Local evidence of a prior attempt requires an authoritative read.
    if (fs.lstatSync(path.join(runDir, 'run_origin.json'), { throwIfNoEntry: false })
      || fs.lstatSync(path.join(runDir, 'attempts'), { throwIfNoEntry: false })) throw error;
    return null;
  }
  const refusalReason = existingLaunchRefusal(projectRoot, runId, runDir, view);
  if (refusalReason) return { refusal: refusalReason };
  const origin = view.runs.get(runId)?.origin;
  if (origin) {
    const { grade } = gradeExistingStamp(projectRoot, runId, origin);
    if (grade === 'different_tree' || grade === 'untracked_delta') {
      return { refusal: 'The code has changed since this attempt was stamped. Use a fresh run id.' };
    }
  }
  const attempts = view.runs.get(runId)?.attempts;
  const closed = attempts?.closures.filter(c => c.previous_outcome === 'failed' || c.previous_outcome === 'stalled')
    .sort((a, b) => b.ordinal - a.ordinal)[0];
  if (!attempts || !closed) return null;
  const event = view.events.find(e => e.event_id === closed.event_id)?.attempt;
  const archive = path.join('attempts', `attempt-${closed.ordinal}`);
  const invalid = { refusal: 'Cannot authenticate the archived execution status for the retry. Use a fresh run id.' };
  if (closed.quarantined_to !== archive || !event?.evidence.execution_status_sha256) return invalid;
  const manifest = resolveUnderRoot(runDir, manifestPath);
  if (!manifest) return invalid;
  const name = path.relative(runDir, manifest).split(path.sep).join('/');
  const file = path.join(runDir, archive, path.dirname(name), 'execution_status.json');
  let previous: RetryStatus;
  try {
    assertNoSymlinkComponents(runDir, file, 'archived execution status');
    if (!fs.lstatSync(file).isFile()) return invalid;
    const bytes = fs.readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== event.evidence.execution_status_sha256) return invalid;
    previous = JSON.parse(bytes.toString('utf8'));
  } catch {
    return invalid;
  }
  if (!previous.manifest_path) return null; // A hand-recorded attempt has no native window.
  if (previous.run_id !== runId || previous.manifest_path !== name || !previous.manifest_sha256
    || !previous.started_at || !Number.isFinite(Date.parse(previous.started_at))) return invalid;
  const refusal = retryBudgetRefusal(previous, manifest, attempts.crash_retry_count);
  if (refusal) return { refusal };
  if (previous.deadline_at != null && !(Date.parse(previous.deadline_at) > Date.now())) {
    return { refusal: 'The archived native deadline is invalid or expired. Use a fresh run id.' };
  }
  return { started_at: previous.started_at, deadline_at: previous.deadline_at ?? null };
}

// A completion in project state or history still counts when a run loses
// both its status and its receipt. Manual and automatic retries agree.
export function recordedCompletion(projectRoot: string, runId: string): string | null {
  const manager = new StateManager(projectRoot);
  const current = manager.readState();
  if (current.run_id === runId && current.workflow_id === 'computation' && current.run_status === 'completed') {
    return 'The orchestrator records a COMPLETED execution. Use a fresh run id.';
  }
  if (fs.existsSync(manager.ledgerPath)) {
    for (const line of fs.readFileSync(manager.ledgerPath, 'utf8').split('\n')) {
      if (!line.includes('execution_completed') && !line.includes('native_execution_abandoned') && !line.includes('approval_rejected') && !line.includes('approval_timeout')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.run_id === runId && event.event_type === 'approval_timeout' && event.details?.policy_action === 'reject') {
        return 'An expired approval ended this run. Use a fresh run id.';
      }
      if (event?.run_id === runId && event.event_type === 'approval_rejected' && event.details?.terminal === true) {
        return 'This native retry was rejected. Use a fresh run id.';
      }
      if (event?.run_id === runId && event.event_type === 'native_execution_abandoned') {
        return 'This execution was abandoned. Use a fresh run id.';
      }
      if (event?.run_id === runId && event.event_type === 'execution_completed') {
        return 'The orchestrator ledger records a COMPLETED execution. Use a fresh run id.';
      }
    }
  }
  return null;
}

type RetryOptions = {
  actor?: string;
  reason?: string;
  recordOnly?: boolean;
  eventId?: string;
  deps?: Record<string, string>;
};

export function openRetryAttempt(
  projectRoot: string, target: string, options: RetryOptions = {},
): OpenRetryResult {
  // A concurrent registration must not select a source between the
  // consumption check and moving that source to the attempt archive.
  const result = withLedgerLock(path.join(projectRoot, 'project_index.md'),
    'Inspect result registration and attempt archives after all writers have stopped.',
    () => openRetryAttemptLocked(projectRoot, target, options));
  if (result.kind === 'retried') {
    try {
      refreshRunIndexBlock(projectRoot, { insertIfMissing: false });
    } catch {
      // A stale projection is surfaced on the next status/current read.
    }
  }
  return result;
}

function openRetryAttemptLocked(projectRoot: string, target: string, options: RetryOptions): OpenRetryResult {
  const contained = resolveContainedRunDirectory(projectRoot, target, 'trace retry');
  if (contained.kind === 'rejected') return contained;
  const { runDir, runId } = contained;
  // Normalize BEFORE any side effect: the ledger schema requires a
  // non-empty actor and reason, and discovering that only at append time
  // would leave a quarantine and a pinned capture behind a validation
  // throw. Whitespace-only reasons are treated as absent.
  const actor = options.actor?.trim() || defaultStampActor();
  const declaredReason = options.reason?.trim() || undefined;

  if (options.eventId && !ULID_PATTERN.test(options.eventId)) {
    return { kind: 'rejected', message: `trace retry: --event-id ${JSON.stringify(options.eventId)} is not a ULID` };
  }
  const view = readValidityLedger(projectRoot);
  if (options.eventId) {
    if (view.integrity_defects.some(defect => defect.event_id === options.eventId)) {
      return {
        kind: 'rejected',
        message: `trace retry: event ${options.eventId} is a ledger-integrity defect (divergent payloads); `
          + 'repair the ledger and mint a fresh event id',
      };
    }
    const existing = view.events.find(event => event.event_id === options.eventId);
    if (existing) {
      if (existing.event !== 'attempt' || existing.run_id !== runId) {
        return {
          kind: 'rejected',
          message: `trace retry: event ${options.eventId} is already recorded as a ${existing.event} `
            + `for ${existing.run_id}; it cannot identify a retry of ${runId}`,
        };
      }
      return { kind: 'already_recorded', runId, eventId: options.eventId };
    }
  }

  const completion = recordedCompletion(projectRoot, runId);
  if (completion) return { kind: 'rejected', message: completion };
  const permission = retryBinding(projectRoot, runId, view);
  if (permission.kind === 'rejected') return permission;
  const { entry } = permission;
  if (!options.recordOnly) {
    const refusal = retryStorageRefusal(runDir);
    if (refusal) return { kind: 'rejected', message: `trace retry: ${refusal}` };
  }
  // Heal the debris of prior CRASHED retries first, so the boundary below
  // judges the true surface (a stranded archive would otherwise hide the
  // very residue — or terminal artifact — the checks exist to see).
  recoverOrphanStagings(runDir, view, runId);
  // Anything still staged and unrecorded after recovery is FRESH — a
  // sibling retry in flight or one that crashed moments ago. Its staging
  // holds products this boundary is about to judge (an emptied surface
  // would misread as `missing`), so the entrance waits rather than reads.
  const unrecordedStagings = listUnrecordedStagings(runDir, view);
  if (unrecordedStagings.length > 0) {
    return {
      kind: 'rejected',
      message: `trace retry: ${runId} has ${unrecordedStagings.length} in-flight or freshly crashed retry `
        + `staging director${unrecordedStagings.length === 1 ? 'y' : 'ies'} under attempts/ `
        + `(${unrecordedStagings.join(', ')}) — evidence is unreadable while products sit in staging; `
        + 'retry again shortly (stale stagings recover automatically after ~10 minutes)',
    };
  }
  const terminalWitness = readTerminalResultWitness(runDir, runId, entry.origin?.event_id);
  if (terminalWitness === 'completed') {
    return {
      kind: 'rejected',
      message: `trace retry: ${runId}'s terminal result artifact records a COMPLETED execution — a hand-edited `
        + 'status file cannot relabel it a crash; "completed but wrong" is content territory: supersede or void '
        + 'it (full ceremony) and open a fresh run id',
    };
  }
  if (terminalWitness === 'unreadable') {
    return {
      kind: 'rejected',
      message: `trace retry: ${runId}'s terminal result artifact (artifacts/computation_result_v1.json) is `
        + 'unreadable or belongs to a different attempt. Preserve it and reconcile the evidence before retrying.',
    };
  }
  const closedOrdinal = entry.attempts.latest_ordinal;
  if (entry.attempts.closures.some(closure => closure.ordinal === closedOrdinal)) {
    return {
      kind: 'rejected',
      message: `trace retry: attempt ${closedOrdinal} of ${runId} is already closed`
        + `${options.recordOnly ? '' : ' — a new attempt was not opened; retry again from the current state'}`,
    };
  }

  // Evidence: machine where the machine can see, declared (and visibly
  // second-class) where it cannot. "Completed" is content territory. The
  // status file lives wherever the manifest put the workspace — discovery,
  // not a hardcoded computation/ path, decides what the machine can see.
  const products = enumerateAttemptProducts(projectRoot, runDir, entry.origin?.binding_quality !== 'unbound');
  if (products.conflict && !options.recordOnly) {
    return {
      kind: 'rejected',
      message: `trace retry: cannot quarantine protected output ${products.conflict} without changing the existing record. Use a fresh run id.`,
    };
  }
  if (products.truncated) {
    return {
      kind: 'rejected',
      message: `trace retry: ${runId}'s directory is too large to enumerate (workspace discovery truncated at its `
        + 'safety bound) — the boundary cannot certify what the surface holds; relocate bulk subdirectories '
        + '(tool caches and dot-directories inside the run dir count too) and retry',
    };
  }
  const statusWorkspaces = products.workspaces.filter(workspace => workspace.statusPath !== null);
  if (statusWorkspaces.length > 1) {
    return {
      kind: 'rejected',
      message: `trace retry: ${runId} carries ${statusWorkspaces.length} execution status files `
        + `(${statusWorkspaces.map(workspace => workspace.workspaceRel || '.').join(', ')}) — ambiguous evidence; `
        + 'remove or archive the stale workspace before retrying',
    };
  }
  const statusPath = statusWorkspaces[0]?.statusPath ?? null;
  let outcome: 'failed' | 'missing' | 'stalled' | 'declared_no_result';
  const evidence: RetryEvidence = { method: 'declared', detail: '' };
  let status: RetryStatus = {};
  if (statusPath !== null) {
    let statusRaw: string;
    try {
      statusRaw = fs.readFileSync(statusPath, 'utf-8');
      status = JSON.parse(statusRaw) as RetryStatus;
    } catch {
      return { kind: 'rejected', message: `trace retry: ${runId}'s execution status file is unreadable; repair or remove it first` };
    }
    // Hand-written status may omit identifiers. An explicit contradiction
    // cannot witness a failure or stall of this attempt, even for record-only.
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      return { kind: 'rejected', message: `trace retry: ${runId}'s execution status must be an object` };
    }
    if (status.run_id !== undefined && status.run_id !== runId) {
      return { kind: 'rejected', message: `trace retry: execution status run_id does not match ${runId}` };
    }
    if (status.origin_event_id !== undefined && status.origin_event_id !== entry.origin?.event_id) {
      return { kind: 'rejected', message: `trace retry: execution status origin_event_id does not match the current attempt of ${runId}` };
    }
    if (status.status === 'completed') {
      return {
        kind: 'rejected',
        message: `trace retry: ${runId} recorded a COMPLETED execution — "completed but wrong" is content `
          + 'territory: supersede or void it (full ceremony) and open a fresh run id',
      };
    }
    if (status.status === 'failed') {
      outcome = 'failed';
      evidence.method = 'execution_status';
      evidence.detail = ((status.errors ?? [])[0] ?? '').trim() || 'execution status records failure';
      evidence.execution_status_sha256 = createHash('sha256').update(statusRaw!, 'utf-8').digest('hex');
    } else if (status.status === 'running') {
      if (!declaredReason) {
        return {
          kind: 'rejected',
          message: `trace retry: ${runId}'s execution status still says running — declaring it stalled requires `
            + '--reason (the declaration is recorded as such)',
        };
      }
      outcome = 'stalled';
      evidence.method = 'declared';
      evidence.detail = declaredReason;
      evidence.execution_status_sha256 = createHash('sha256').update(statusRaw!, 'utf-8').digest('hex');
    } else {
      return { kind: 'rejected', message: `trace retry: ${runId}'s execution status is unrecognized (${String(status.status)})` };
    }
  } else {
    if (products.residue.length === 0) {
      // Nothing was ever produced — the stamp-predates-source class heals
      // as an honest chain advance; never counts against attempt budgets.
      outcome = 'missing';
      evidence.method = 'outputs_scan';
      evidence.detail = 'product surface empty: no execution products ever materialized';
    } else {
      if (!declaredReason) {
        return {
          kind: 'rejected',
          message: `trace retry: ${runId} has ${products.residue.length} product path(s) on its surface and no execution status — `
            + 'retrying a hand run requires --reason declaring the execution produced no retained result '
            + '(recorded as a declaration, visibly second-class)',
        };
      }
      outcome = 'declared_no_result';
      evidence.method = 'declared';
      evidence.detail = declaredReason;
    }
  }
  // The zero-ceremony self-heal is for the OCCASIONAL early crash. A run
  // id that keeps advancing its chain without ever producing a byte is
  // churning — after a handful of heals the honest move is a fresh id.
  if (outcome === 'missing') {
    const missingHeals = entry.attempts.closures.filter(closure => closure.previous_outcome === 'missing').length;
    if (missingHeals >= 5) {
      return {
        kind: 'rejected',
        message: `trace retry: ${runId} already carries ${missingHeals} missing-source self-heals — this id is `
          + 'churning without ever executing; open a fresh run id (the zero-ceremony heal is for the occasional '
          + 'early crash, not a loop)',
      };
    }
  }
  // Manifest-declared crash budget: total executions allowed, counting the
  // initial attempt and every CRASH retry (missing self-heals excluded).
  // Exhaustion restores the full ceremony; record-only closures stay
  // available so an abandoned run is still cheap to book. The budget reads
  // from the evidence workspace's manifest (or the single manifest when no
  // status file exists).
  if (outcome !== 'missing' && !options.recordOnly) {
    const manifestWorkspaces = products.workspaces.filter(workspace => workspace.manifestPath !== null);
    const budgetManifestPath = statusWorkspaces[0]?.manifestPath
      ?? (status.manifest_path === undefined && manifestWorkspaces.length === 1 ? manifestWorkspaces[0]!.manifestPath : null);
    const reason = retryBudgetRefusal(status, budgetManifestPath, entry.attempts.crash_retry_count + 1);
    if (reason) return { kind: 'rejected', message: `trace retry: ${runId} ${reason}` };
    if (status.deadline_at != null && !(Date.parse(status.deadline_at) > Date.now())) {
      return { kind: 'rejected', message: `trace retry: ${runId} has an invalid or expired native deadline; use a fresh run id` };
    }
  }

  // Skew-immune predecessor, resolved BEFORE any side effect: the event
  // that OPENED the ordinal being closed — the initial stamp for ordinal 1,
  // else the attempt event whose embedded origin bound this ordinal.
  const supersedesEvent = closedOrdinal === 1
    ? view.events.find(event => event.event === 'stamp' && event.run_id === runId)?.event_id ?? null
    : view.events.find(event => event.event === 'attempt' && event.run_id === runId
      && ((event as { attempt?: { origin?: { attempt_ordinal?: number } | null } }).attempt?.origin?.attempt_ordinal
        === closedOrdinal))?.event_id ?? null;
  if (supersedesEvent === null) {
    return {
      kind: 'rejected',
      message: `trace retry: cannot identify the event that opened attempt ${closedOrdinal} of ${runId}; `
        + 'the chain is unreadable — repair the ledger before retrying',
    };
  }

  // Bracket the evidence window: every reading above (product enumeration,
  // status parse) is trusted ONLY if no sibling retry was mid-quarantine
  // while we read. A sibling creates its staging directory before its
  // first move, so any move that emptied the surface under us left its
  // staging visible here — refusing now is what makes an empty-residue
  // conclusion honest rather than a misread of a freshly emptied surface.
  if (listUnrecordedStagings(runDir, view).length > 0) {
    return {
      kind: 'attempt_conflict',
      runId,
      message: `trace retry: a concurrent retry of ${runId} began quarantining while this one read the surface; `
        + 're-read and retry from the new state',
    };
  }

  const eventId = options.eventId ?? mintUlid();
  // Stage the archive under this invocation's own name; the canonical
  // attempts/attempt-N destination is claimed only AFTER the append wins.
  let staging: string | null = null;
  let quarantinedTo: string | null = null;
  if (!options.recordOnly) {
    const quarantine = quarantineFailedAttempt(runDir, eventId, closedOrdinal, products.movable);
    staging = quarantine.staging;
    if (quarantine.failed.length > 0) {
      // A product left live would ride into the next attempt's binding —
      // refuse admission entirely, put back what did move, and leave
      // NOTHING under the .staging-* name (a leftover would lock the very
      // "fix and retry" this message advises behind the in-flight refusal).
      if (staging) {
        restoreQuarantine(runDir, staging);
        parkStagingRemainder(runDir, staging, eventId);
      }
      return {
        kind: 'rejected',
        message: `trace retry: cannot quarantine ${quarantine.failed.length} product path(s) of ${runId} `
          + `(${quarantine.failed.slice(0, 3).join(', ')}${quarantine.failed.length > 3 ? ', …' : ''}) — `
          + 'a product left on the live surface would ride into the next attempt\'s binding; '
          + 'fix permissions (or archive it by hand) and retry',
      };
    }
    if (quarantine.moved > 0) {
      evidence.quarantined_paths_count = quarantine.moved;
      quarantinedTo = path.join('attempts', `attempt-${closedOrdinal}`);
    }
  }
  // Where OUR staged products go if this invocation does not win the
  // append: they belong to `closedOrdinal`, so if someone else closed that
  // ordinal meanwhile they go to its canonical archive (restoring them
  // live would hand attempt N's bytes to attempt N+1's binding); if the
  // chain never moved, the live surface is still theirs.
  const rollbackStaging = (): void => {
    if (!staging) return;
    try {
      const fresh = readValidityLedger(projectRoot).runs.get(runId);
      const closedNow = fresh?.attempts.closures.some(closure => closure.ordinal === closedOrdinal) ?? false;
      if (closedNow) promoteQuarantine(runDir, staging, closedOrdinal);
      else restoreQuarantine(runDir, staging);
    } catch {
      // Leave staged; the age-gated recovery attributes it by its
      // ordinal-carrying name.
    }
  };

  let origin: RunOriginV1 | null = null;
  let mirrorWritten = true;
  const mirrorPath = path.join(runDir, 'run_origin.json');
  const previousMirror = fs.existsSync(mirrorPath) ? fs.readFileSync(mirrorPath, 'utf-8') : null;
  let writtenMirrorBytes: string | null = null;
  if (!options.recordOnly) {
    try {
      origin = captureRunOrigin(projectRoot, runId, {
        deps: options.deps ?? {},
        eventId,
        attemptOrdinal: closedOrdinal + 1,
      });
    } catch (error) {
      // The capture failed AFTER products moved into staging; put them
      // back — a throw must not strand the live surface in the archive.
      rollbackStaging();
      throw error;
    }
    try {
      writtenMirrorBytes = `${JSON.stringify(origin, null, 2)}\n`;
      writeBytesAtomicDurable(mirrorPath, writtenMirrorBytes);
    } catch {
      mirrorWritten = false;
      // Same commit-uncertain restore as the stamp path: the atomic helper
      // renames before its final durability step, so the destination may
      // already hold the new bytes.
      try {
        if (previousMirror !== null) writeBytesAtomicDurable(mirrorPath, previousMirror);
        else fs.rmSync(mirrorPath, { force: true });
      } catch {
        // Restore is best-effort; the divergence scan surfaces leftovers.
      }
    }
  }
  // The mirror outcome is recorded IN the authoritative event, exactly as
  // the initial stamp records it — a read-only run directory is a
  // legitimate, visible state, not a silent divergence.
  const originPayload = origin === null ? null : {
    ...(origin as unknown as Record<string, unknown>),
    ...(mirrorWritten ? {} : { run_dir_unwritable: true }),
  };
  const event = buildValidityEvent({
    event: 'attempt',
    run_id: runId,
    actor,
    reason: declaredReason ?? evidence.detail,
    attempt: {
      closes_ordinal: closedOrdinal,
      previous_outcome: outcome,
      evidence,
      quarantined_to: quarantinedTo,
      supersedes_attempt_event: supersedesEvent,
      origin: originPayload as ValidityEventV1['stamp'] | null,
    },
    event_id: eventId,
    ...(origin ? { ts_utc: (origin as unknown as { captured_at_utc: string }).captured_at_utc } : {}),
  } as Omit<ValidityEventV1, 'schema_id' | 'event_id' | 'ts_utc'> & { event_id?: string; ts_utc?: string });

  // Rollback discipline shared with the stamp path: undo only what THIS
  // invocation wrote — a concurrent winner's mirror is left alone, and a
  // mirror WE created (no predecessor) is removed, not orphaned.
  const rollbackMirror = (): void => {
    if (options.recordOnly || !mirrorWritten || writtenMirrorBytes === null) return;
    try {
      const current = fs.existsSync(mirrorPath) ? fs.readFileSync(mirrorPath, 'utf-8') : null;
      const action = mirrorRollbackAction(current, writtenMirrorBytes, previousMirror);
      if (action === 'restore_previous') writeBytesAtomicDurable(mirrorPath, previousMirror!);
      else if (action === 'remove') fs.rmSync(mirrorPath, { force: true });
    } catch {
      // A failing restore must not mask the primary outcome; the
      // divergence scan surfaces the leftover mirror on the next read.
    }
  };

  let appendOutcome;
  try {
    appendOutcome = appendValidityEvent(projectRoot, event, { onlyIfAttemptChainHead: true });
  } catch (error) {
    rollbackStaging();
    rollbackMirror();
    throw error;
  }
  if (appendOutcome === 'skipped_attempt_not_chain_head') {
    rollbackStaging();
    rollbackMirror();
    return {
      kind: 'attempt_conflict',
      runId,
      message: `trace retry: a concurrent retry advanced ${runId}'s attempt chain first; re-read and retry from the new state`,
    };
  }
  // The append is the record; promote this invocation's staging to the
  // canonical archive name (merge-tolerant, never deletes).
  if (staging) {
    try {
      promoteQuarantine(runDir, staging, closedOrdinal);
    } catch {
      // staged files stay visible under attempts/.staging-<event>; the
      // event's quarantined_to names the canonical intent
    }
  }
  return {
    kind: 'retried',
    runId,
    eventId: event.event_id,
    closedOrdinal,
    openedOrdinal: options.recordOnly ? null : closedOrdinal + 1,
    previousOutcome: outcome,
    evidence,
    quarantinedTo,
    origin,
    mirrorWritten,
  };
}

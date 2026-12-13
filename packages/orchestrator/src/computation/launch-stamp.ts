import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  archivedRetryWindow,
  recordedCompletion,
  readTerminalResultWitness,
  defaultStampActor,
  failedLaunchRefusal,
  findComputationWorkspaces,
  gradeExistingStamp,
  isInsideStampableRoot,
  openRetryAttempt,
  stampRunDirectory,
} from '../run-stamp.js';
import { StateManager } from '../state-manager.js';
import { readValidityLedger } from '../validity-ledger.js';
import { sha256Text, toPosixRelative } from './io.js';
import { invalidParams } from '@nullius/shared';
import { assertComputationResultValid } from './result-schema.js';
import type { ExecutionOriginStampOutcome } from './types.js';

type AttemptInspection = { refusal: string } | { priorStatus: string | null };

export function inspectAttempt(runDir: string, workspaceDir?: string, runId?: string): AttemptInspection {
  // A terminal receipt and the runner's status are independent witnesses.
  // Neither git availability nor equality of tracked trees grants a rewrite.
  const file = path.join(runDir, 'artifacts/computation_result_v1.json');
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return { refusal: 'The terminal result artifact is unreadable or not a regular file. Use a fresh run id.' };
  } catch {
    return { refusal: 'The terminal result artifact is unreadable. Preserve it and use a fresh run id.' };
  }
  const terminal = readTerminalResultWitness(runDir);
  if (terminal === 'completed') {
    return { refusal: 'The terminal result artifact records a COMPLETED execution. A correction is content territory: supersede or void it and use a fresh run id.' };
  }
  if (terminal === 'unreadable') {
    return { refusal: 'The terminal result artifact is unreadable. Preserve it for inspection and use a fresh run id.' };
  }
  if (terminal === 'other') {
    try {
      const result = assertComputationResultValid(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (result.execution_status !== 'failed' || (runId && result.run_id !== runId)) {
        return { refusal: 'The terminal result artifact cannot identify a failed attempt. Use a fresh run id.' };
      }
    } catch {
      return { refusal: 'The terminal result artifact is unreadable or invalid. Preserve it and use a fresh run id.' };
    }
  }
  const discovery = { truncated: false };
  const paths = new Set<string>();
  for (const workspace of findComputationWorkspaces(runDir, discovery)) {
    if (workspace.statusPath) paths.add(path.resolve(workspace.statusPath));
  }
  if (discovery.truncated) return { refusal: 'Workspace discovery truncated. Cannot rule out prior execution. Use a fresh run id.' };
  if (workspaceDir) paths.add(path.resolve(workspaceDir, 'execution_status.json'));
  let priorStatus: string | null = null;
  for (const file of paths) {
    try {
      const info = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isFile()) return { refusal: 'Execution status is not a regular file. Use a fresh run id.' };
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed.status === 'completed') {
        return { refusal: 'The execution status records a COMPLETED execution. A correction is content territory: supersede or void it and use a fresh run id.' };
      }
      if (parsed.status === 'awaiting_approval' && (!Array.isArray(parsed.steps)
        || parsed.steps.some((step: { completed_at?: string; post_snapshot_sha256?: string }) => step.completed_at || step.post_snapshot_sha256))) {
        return { refusal: 'A previous approval interruption has executed steps. Preserve the evidence and use a fresh run id.' };
      }
      if (runId && parsed.run_id !== runId) return { refusal: 'execution status run identity mismatch' };
      if (!['running', 'failed', 'awaiting_approval', 'paused'].includes(parsed.status)) {
        return { refusal: 'Execution status is unreadable or unrecognized. Use a fresh run id.' };
      }
      if (workspaceDir && fs.realpathSync(path.dirname(file)) !== fs.realpathSync(workspaceDir)) {
        return { refusal: 'A previous execution used a different workspace. Use a fresh run id.' };
      }
      if (priorStatus) return { refusal: 'Ambiguous execution status across workspaces. Use a fresh run id.' };
      priorStatus = parsed.status;
    } catch {
      return { refusal: 'Execution status is unreadable. Preserve it and use a fresh run id.' };
    }
  }
  if (terminal === 'other' && priorStatus !== 'failed') {
    return { refusal: 'The failed terminal result lacks matching execution status. Preserve it and use a fresh run id.' };
  }
  return { priorStatus };
}

/** Check even before the CLI resets the active state. A prior completion
 * remains authoritative after another run becomes active or a workspace
 * moves. Missing evidence never erases a recorded completion. */
export function assertComputationReentry(
  projectRoot: string, runId: string, runDir: string, manifestPath: string,
): { started_at: string; deadline_at: string | null; preflight_source_sha256?: string } | null {
  const workspaceDir = path.dirname(manifestPath);
  const refuse = (message: string): never => {
    throw invalidParams(message, { validation_layer: 'attempt_boundary', run_id: runId });
  };
  const inspection = inspectAttempt(runDir, workspaceDir, runId);
  if ('refusal' in inspection) return refuse(inspection.refusal);
  const completion = recordedCompletion(projectRoot, runId);
  if (completion) return refuse(completion);
  if (inspection.priorStatus === 'failed') {
    const statusPath = path.join(workspaceDir, 'execution_status.json');
    const raw = fs.readFileSync(statusPath, 'utf8');
    const status = JSON.parse(raw);
    if (status.preflight_failure) {
      // A genuine refusal precedes production. A hand-edited failed status
      // must never bypass the ordinary retry boundary or reset its budget.
      const ledger = new StateManager(projectRoot).ledgerPath;
      const lastFailure = fs.readFileSync(ledger, 'utf8').split('\n').reverse()
        .filter(line => line.includes('native_preflight_failed'))
        .map(line => JSON.parse(line))
        .find(event => event.run_id === runId && event.event_type === 'native_preflight_failed');
      if (lastFailure?.details?.execution_status_sha256 !== sha256Text(raw)
        || lastFailure.details.execution_status !== toPosixRelative(projectRoot, statusPath)
        || status.origin_event_id || readTerminalResultWitness(runDir) !== 'absent'
        || readValidityLedger(projectRoot).runs.get(runId)?.origin
        || status.manifest_path !== toPosixRelative(runDir, manifestPath)
        || !status.steps.every((step: {status: string}) => step.status === 'pending')
        || !status.preflight_failure.source_sha256) {
        return refuse('Unverified preflight refusal or conflicting production evidence. Use a fresh run id.');
      }
      if (status.deadline_at != null && !(Date.parse(status.deadline_at) > Date.now())) {
        return refuse('The preflight deadline expired. Use a fresh run id.');
      }
      return { started_at: status.started_at, deadline_at: status.deadline_at, preflight_source_sha256: status.preflight_failure.source_sha256 };
    }
    if (status.deadline_at != null && !(Date.parse(status.deadline_at) > Date.now())) {
      if (readTerminalResultWitness(runDir) !== 'other') refuse('Missing failure receipt for an expired native deadline. Use a fresh run id.');
    } else {
      const reason = failedLaunchRefusal(projectRoot, runDir, manifestPath, status);
      if (reason) refuse(reason);
    }
  }
  if (inspection.priorStatus === 'running') {
    refuse('Execution status still says RUNNING. Wait for the process or declare a confirmed stall with nullius trace retry.');
  }
  if (inspection.priorStatus === 'failed') return null;
  const window = archivedRetryWindow(projectRoot, runId, runDir, manifestPath);
  if (window && 'refusal' in window) return refuse(window.refusal);
  return window;
}

/** Automatic origin stamp at the computation front door.
 *
 *  The stamp happens at LAUNCH — after approval clears, before the first
 *  step runs — because that is the moment the tree state and the results
 *  are the same fact. Measured adoption showed the alternative: hundreds of
 *  runs whose origin had to be reconstructed heuristically because stamping
 *  relied on an agent remembering a second command. The front door is a
 *  mandatory machine moment, so the binding happens here by construction.
 *
 *  One path: everything goes through the shared writer
 *  (`stampRunDirectory`), whose containment preflight runs BEFORE any
 *  ledger read — a run directory outside the stampable roots is `skipped`
 *  and never consults (or pollutes) the ledger under a colliding basename.
 *  One-stamp-per-run is enforced atomically inside the ledger lock, so a
 *  concurrent double launch cannot manufacture a conflicting-stamps defect.
 *
 *  A bookkeeping failure on a first launch is visible but non-blocking.
 *  Completed or ambiguous prior executions always refuse re-entry.
 *  - `stamped`: origin recorded on the ledger, exact-at-launch.
 *  - `already_stamped`: a recorded stamp already binds the SAME research
 *    tree (a same-tree relaunch); no duplicate ledger event exists or was
 *    written.
 *  - `stale_stamp`: refuse launch against a DIFFERENT research tree.
 *    Deliberately NOT auto-restamped — the snapshot ref
 *    is create-if-absent by contract (a run id never silently rebinds), and
 *    the honest fix is a fresh run id (the round-suffix convention).
 *  - `skipped`: the run directory failed the stamp preflight (outside the
 *    stampable run roots, a symlink, …); the reason names the rule.
 *  - `failed`: capture, comparison, or ledger append threw (git errors —
 *    including a recorded commit missing from this repository — ledger I/O,
 *    lock contention); the error is carried, the computation proceeds, and
 *    the run surfaces as unstamped in the read model until stamped by
 *    hand. */
export type ExecutionOriginStamp = ExecutionOriginStampOutcome;

export function stampComputationLaunch(projectRoot: string, runDir: string, reentry = false): ExecutionOriginStamp {
  try {
    const inspection = inspectAttempt(runDir);
    if ('refusal' in inspection) return { status: 'refused_relaunch', detail: inspection.refusal };
    const executionStatus = inspection.priorStatus;
    // Failed evidence must go through the retry entrance even when a
    // stamp would otherwise be skipped or created for the first time.
    if (executionStatus === 'failed') {
      let retry: ReturnType<typeof openRetryAttempt>;
      try {
        retry = openRetryAttempt(projectRoot, runDir, {
          actor: defaultStampActor(),
          reason: 'front-door relaunch after a failed execution (auto-recorded)',
        });
      } catch (error) {
        return {
          status: 'refused_relaunch',
          detail: `the attempt boundary could not rule (${error instanceof Error ? error.message : String(error)}) `
            + '— executing without a ruling would overwrite what the boundary protects; retry shortly or run '
            + '`nullius trace retry` by hand.',
        };
      }
      if (retry.kind === 'retried' && retry.origin) {
        const origin = retry.origin as unknown as Record<string, unknown>;
        return {
          status: 'retried',
          event_id: retry.eventId,
          closed_ordinal: retry.closedOrdinal,
          opened_ordinal: retry.openedOrdinal ?? retry.closedOrdinal + 1,
          previous_outcome: retry.previousOutcome,
          binding_quality: String(origin.binding_quality ?? 'unknown'),
        };
      }
      // A LOST RACE is transient, not a boundary verdict: a concurrent
      // retry advanced the chain first, and the honest response is to
      // re-enter the whole decision once against the new state (the
      // winner may have bound exactly our tree, making this launch a
      // benign already-stamped re-entry). One bounded re-entry — a
      // second conflict in the same window is refused like any other
      // unresolved ambiguity.
      if (retry.kind === 'attempt_conflict' && !reentry) {
        return stampComputationLaunch(projectRoot, runDir, true);
      }
      // Machine boundary said no (registry-named, decided, chain
      // defect, cap exhausted …). Executing anyway would overwrite
      // exactly what the refusal protects — so the launch is REFUSED,
      // carrying the entrance's own sentence.
      const detail = retry.kind === 'rejected' ? retry.message
        : retry.kind === 'attempt_conflict' ? retry.message
          : 'retry entrance did not open a new attempt';
      return {
        status: 'refused_relaunch',
        detail: `${detail} — executing would overwrite what this refusal protects.`,
      };
    }
    const result = stampRunDirectory(projectRoot, runDir, { actor: defaultStampActor() });
    switch (result.kind) {
      case 'rejected':
        return isInsideStampableRoot(projectRoot, runDir)
          ? { status: 'refused_relaunch', detail: result.message }
          : { status: 'skipped', reason: result.message };
      case 'already_recorded':
        // Unreachable without an eventId option, but map it honestly.
        return {
          status: 'already_stamped',
          event_id: result.eventId,
          binding_quality: 'unknown',
          detail: 'stamp event already recorded on the ledger',
        };
      case 'run_already_stamped': {
        // A RELAUNCH of an already-stamped run is fail-closed END TO END:
        // any throw inside this case (the grading probe's `git stash
        // create` under a held index.lock, a recorded snapshot commit
        // missing after a re-clone, the ledger lock, a pin conflict) means
        // the machine cannot say what this launch would overwrite — and
        // executing without that answer is exactly the overwrite the fork
        // exists to prevent. The general never-blocks doctrine applies
        // only to the FIRST stamp of a run, where there is nothing
        // recorded to overwrite. The inner try's refusals return through
        // here untouched; only genuine exceptions convert.
        try {
          if (readValidityLedger(projectRoot).runs.get(result.runId)?.backfilled) {
            return { status: 'refused_relaunch', detail: 'A backfilled origin is historical. Use a fresh run id.' };
          }
          const graded = gradeExistingStamp(projectRoot, result.runId, result.recordedOrigin);
          if (graded.grade === 'unbound') {
            return {
              status: 'already_stamped', event_id: result.recordedOrigin?.event_id,
              binding_quality: 'unbound', detail: 'Origin recorded without Git. Code equality was not checked.',
            };
          }
          if (graded.grade === 'same_tree') {
            return {
              status: 'already_stamped',
              event_id: result.recordedOrigin?.event_id,
              binding_quality: graded.bindingQuality,
              detail: 'an origin stamp for this run already binds the same tracked code tree; not re-stamped',
            };
          }
          if (executionStatus === 'running') {
            // The archetypal resultless-crash shape: a SIGKILL/OOM/reboot
            // leaves `running` on disk forever. Executing would let the
            // runner overwrite that status and bind new outputs to the OLD
            // attempt's origin — and the machine cannot auto-declare a stall
            // (the process may genuinely be alive). Refuse; the operator
            // declares the stall or waits for the live sibling.
            return {
              status: 'refused_relaunch',
              detail: 'this run\'s execution status still says RUNNING while the tree has changed since its stamp. '
                + 'If the process is dead, declare the stall with `nullius trace retry <run_dir> --reason "..."` '
                + '(recorded as a declaration) and relaunch; if it may still be alive, wait for it.',
            };
          }
          if (graded.grade === 'untracked_delta') {
            return {
              status: 'stale_stamp',
              detail: `the recorded stamp claims ${graded.bindingQuality}, but ${graded.signalUntracked} `
                + 'new untracked path(s) bearing on this run have appeared since (its own directory or outside '
                + 'the run roots); the recorded exactness no longer describes what this relaunch executes. '
                + 'Commit the new files or use a fresh run id.',
            };
          }
          return {
            status: 'stale_stamp',
            detail: 'this run already carries an origin stamp bound to a DIFFERENT tracked code tree; '
              + 'launch refused to preserve the recorded evidence. '
              + 'Use a fresh run id for the changed code (round-suffix convention) — or, if the prior '
              + 'execution crashed with no retained result, `nullius trace retry` chains the next attempt '
              + 'under this same id.',
          };
        } catch (error) {
          return {
            status: 'refused_relaunch',
            detail: `the relaunch boundary could not grade this already-stamped run `
              + `(${error instanceof Error ? error.message : String(error)}) — executing without knowing what `
              + 'this launch would overwrite is refused; repair the git/ledger state or use a fresh run id.',
          };
        }
      }
      case 'stamped': {
        const origin = result.origin as unknown as Record<string, unknown>;
        return {
          status: 'stamped',
          event_id: result.eventId,
          binding_quality: String(origin.binding_quality ?? 'unknown'),
          baseline_commit: typeof origin.baseline_commit === 'string' ? origin.baseline_commit : null,
        };
      }
    }
  } catch (error) {
    // The ledger read that DECIDES whether this run is already stamped can
    // itself throw (unreadable file, replaced by a directory) — before the
    // fail-closed case is ever entered. The run's own LOCAL witnesses of a
    // prior stamped execution — the mirror, a terminal result artifact,
    // an attempt archive — say this launch is a RELAUNCH that cannot be
    // graded, and executing blind would overwrite whatever the unreadable
    // ledger protects. (The mirror alone is not enough: a stamp recorded
    // with run_dir_unwritable has no mirror, but a completed execution
    // always leaves its terminal artifact.) No witness → first launch →
    // the never-blocks doctrine stands (a missing stamp is visible; a
    // killed run is lost science).
    // Witness reading follows the terminal witness's own rule: only
    // provable absence (ENOENT/ENOTDIR on the ENTRY) is absence — a
    // dangling symlink or an unreadable entry is evidence, not nothing.
    // The attempts/ directory counts only when NON-EMPTY (an empty
    // migrated skeleton proves no prior execution; an unreadable one
    // cannot prove emptiness and stays conservative).
    const entryPresent = (candidate: string): boolean => {
      try {
        fs.lstatSync(candidate);
        return true;
      } catch (lstatError) {
        const code = (lstatError as NodeJS.ErrnoException).code;
        return !(code === 'ENOENT' || code === 'ENOTDIR');
      }
    };
    const attemptsDir = path.join(runDir, 'attempts');
    const attemptsWitness = entryPresent(attemptsDir)
      && (() => {
        try {
          return fs.readdirSync(attemptsDir).length > 0;
        } catch {
          return true;
        }
      })();
    const priorExecutionWitness = entryPresent(path.join(runDir, 'run_origin.json'))
      || readTerminalResultWitness(runDir) !== 'absent'
      || attemptsWitness;
    if (priorExecutionWitness) {
      return {
        status: 'refused_relaunch',
        detail: `the launch boundary could not read the ledger while this run carries local evidence of a prior `
          + `execution — a stamp mirror, a terminal result artifact, or an attempt archive `
          + `(${error instanceof Error ? error.message : String(error)}) — executing without grading the relaunch `
          + 'is refused; repair the ledger and reconcile that local evidence first.',
      };
    }
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

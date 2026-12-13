import * as fs from 'node:fs';
import * as path from 'node:path';
import { withLedgerLock } from '@nullius/shared';
import { nulliusControlDir } from './state-manager.js';
import { appendValidityEvent, buildValidityEvent, readValidityLedger, resolveRunIdReference, ValidityRulingError } from './validity-ledger.js';
import { defaultStampActor, gradeExistingStamp, openRetryAttempt, stampRunDirectory } from './run-stamp.js';
import { buildTraceabilityView, renderTraceabilityProse } from './traceability-view.js';
import { backfillRunOrigins, confirmRoundChains, proposeRoundChains } from './trace-backfill.js';
import { refreshRunIndexBlock } from './run-index.js';

/** `nullius trace <stamp|supersede|void|reinstate>` — the write surface of
 *  the validity ledger and origin stamps — and `nullius current`, the human
 *  rendering of the shared traceability read model.
 *
 *  Verbs are one-liners on purpose: the measured majority of runs are
 *  created by hand-mkdir from skill instructions, so the write path has to
 *  cost one command. The consumer loop that keeps these alive is the
 *  traceability block inside `nullius status --json` (the mandated reconnect
 *  command) — not agent memory of another convention.
 */

type CliIo = {
  cwd: string;
  stderr: (text: string) => void;
  stdout: (text: string) => void;
};

export type TraceParsed = {
  action: 'stamp' | 'retry' | 'supersede' | 'void' | 'reinstate' | 'backfill' | 'propose-chains' | 'confirm-chains';
  target: string;
  by: string | null;
  reason: string | null;
  scope: string | null;
  actor: string | null;
  eventId: string | null;
  recordOnly: boolean;
  deps: Record<string, string>;
};

/** Refresh only the project index after a ledger-writing command.
 * The user's scientific notebook remains authored content. */
function refreshIndexAfterWrite(projectRoot: string, io: CliIo): void {
  try {
    const indexOutcome = refreshRunIndexBlock(projectRoot, { insertIfMissing: false });
    if (indexOutcome.action === 'rewritten') {
      io.stdout('run index refreshed.\n');
    }
  } catch (error) {
    io.stderr(`note: run-index refresh failed (${error instanceof Error ? error.message : String(error)}); `
      + 'the next `nullius current` read will name the block out-of-sync.\n');
  }
}

export function runTraceCommand(projectRoot: string, parsed: TraceParsed, io: CliIo): number {
  const actor = parsed.actor ?? defaultStampActor();
  switch (parsed.action) {
    case 'backfill': {
      const result = backfillRunOrigins(projectRoot);
      for (const outcome of result.outcomes) {
        if (outcome.action === 'already_stamped') continue;
        io.stdout(`${outcome.action === 'stamped_aligned' ? 'aligned' : outcome.action === 'stamped_unbound' ? 'unbound' : outcome.action === 'preserved' ? 'preserved' : 'mirror-unwritable'} ${outcome.run_id}: ${outcome.detail}\n`);
      }
      io.stdout(
        `backfill: ${result.aligned} aligned (heuristic — never exact), ${result.unbound} unbound, `
        + `${result.skipped} skipped. Validity was NOT backfilled; run \`nullius trace propose-chains\` next.\n`,
      );
      refreshIndexAfterWrite(projectRoot, io);
      return 0;
    }
    case 'propose-chains': {
      const { proposals, path: proposalPath } = proposeRoundChains(projectRoot);
      const pairs = proposals.reduce((sum, proposal) => sum + proposal.supersede.length, 0);
      io.stdout(
        `proposed ${pairs} round-chain supersession(s) across ${proposals.length} slug(s) → ${proposalPath}\n`
        + 'PROPOSAL ONLY: review the file (delete pairs you reject), then `nullius trace confirm-chains`.\n',
      );
      return 0;
    }
    case 'confirm-chains': {
      const { appended, already, skippedDecided } = confirmRoundChains(projectRoot, actor);
      io.stdout(
        `confirmed: ${appended} supersede event(s) appended, ${already} already recorded`
        + `${skippedDecided > 0 ? `, ${skippedDecided} skipped (decided since the proposal — not relitigated)` : ''}.\n`,
      );
      // The batch writer bypasses stampRunDirectory — without this hook a
      // confirmed chain touching a registered run would leave the block
      // silently behind (judge-verified miss).
      if (appended > 0) refreshIndexAfterWrite(projectRoot, io);
      return 0;
    }
    case 'stamp': {
      // Full flow (containment, event-id idempotency, mirror rollback) lives
      // in stampRunDirectory, shared with the computation front door's
      // automatic launch stamp; this case only renders the outcome.
      const result = stampRunDirectory(projectRoot, parsed.target, {
        actor,
        eventId: parsed.eventId,
        deps: parsed.deps,
      });
      if (result.kind === 'rejected') {
        io.stderr(`${result.message}\n`);
        return 1;
      }
      if (result.kind === 'already_recorded') {
        io.stdout(`already stamped ${result.runId} (event ${result.eventId} recorded)\n`);
        return 0;
      }
      if (result.kind === 'run_already_stamped') {
        // One run id, one stamp. Same research tree → benign no-op (an
        // agent following "stamp at launch" after the front door already
        // stamped must not manufacture a conflicting-stamps defect);
        // different tree → refuse and name the honest fix.
        const graded = gradeExistingStamp(projectRoot, result.runId, result.recordedOrigin);
        if (graded.grade === 'unbound') {
          io.stdout(`already stamped ${result.runId}: unbound (no Git revision, code equality not checked)\n`);
          return 0;
        }
        if (graded.grade === 'same_tree') {
          io.stdout(
            `already stamped ${result.runId}: ${graded.bindingQuality} (existing stamp binds the same tracked code tree)\n`,
          );
          return 0;
        }
        if (graded.grade === 'untracked_delta') {
          io.stderr(
            `trace stamp: ${result.runId} carries a ${graded.bindingQuality} stamp, but ${graded.signalUntracked} `
            + 'new untracked path(s) bearing on this run have appeared since; the recorded exactness no longer '
            + 'describes the tree. Commit the new files, use a fresh run id for content follow-ups, or — after a '
            + 'resultless crash — `nullius trace retry` chains the next attempt under this id.\n',
          );
          return 1;
        }
        io.stderr(
          `trace stamp: ${result.runId} already carries an origin stamp bound to a DIFFERENT tracked code tree; `
          + 'a run id never silently rebinds. Use a fresh run id for content follow-ups (round-suffix convention), '
          + 'or — after a resultless crash — `nullius trace retry` chains the next attempt under this id.\n',
        );
        return 1;
      }
      const record = result.origin as unknown as { binding_quality?: string; baseline_commit?: string | null };
      io.stdout(
        `${result.appendOutcome === 'appended' ? 'stamped' : 'already stamped'} ${result.runId}: `
        + `${record.binding_quality}${record.baseline_commit ? ` @ ${record.baseline_commit.slice(0, 12)}` : ''}`
        + `${result.mirrorWritten ? '' : ' (run directory unwritable; ledger event is the record)'}\n`
        + `event ${result.eventId}\n`,
      );
      return 0;
    }
    case 'retry': {
      const retry = () => openRetryAttempt(projectRoot, parsed.target!, {
        actor,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        recordOnly: parsed.recordOnly,
        ...(parsed.eventId ? { eventId: parsed.eventId } : {}),
        deps: parsed.deps,
      });
      const control = nulliusControlDir(projectRoot);
      const result = fs.existsSync(control)
        ? withLedgerLock(path.join(control, 'native-execution'),
          'Check the native execution owner and all child processes before repairing a stale lock.', retry)
        : retry();
      if (result.kind === 'rejected') {
        io.stderr(`${result.message}\n`);
        return 1;
      }
      if (result.kind === 'already_recorded') {
        io.stdout(`already recorded retry of ${result.runId} (event ${result.eventId})\n`);
        return 0;
      }
      if (result.kind === 'attempt_conflict') {
        io.stderr(`${result.message}\n`);
        return 1;
      }
      const originRecord = result.origin as unknown as { binding_quality?: string; baseline_commit?: string | null } | null;
      io.stdout(
        `${result.openedOrdinal === null
          ? `recorded attempt ${result.closedOrdinal} of ${result.runId} as ${result.previousOutcome} (record-only; no new attempt opened)`
          : `retried ${result.runId}: attempt ${result.closedOrdinal} closed as ${result.previousOutcome} `
          + `(${result.evidence.method}), attempt ${result.openedOrdinal} opened`
          + `${originRecord?.binding_quality ? `: ${originRecord.binding_quality}` : ''}`
          + `${originRecord?.baseline_commit ? ` @ ${originRecord.baseline_commit.slice(0, 12)}` : ''}`}`
        + `${result.quarantinedTo ? `\nprior products archived under ${result.quarantinedTo}/ (never deleted)` : ''}`
        + `\nevent ${result.eventId}\n`,
      );
      return 0;
    }
    case 'supersede':
    case 'void':
    case 'reinstate': {
      if (!parsed.reason || parsed.reason.trim().length === 0) {
        io.stderr(`trace ${parsed.action}: --reason is required (why the result ${parsed.action === 'reinstate' ? 'counts again' : 'no longer counts'})\n`);
        return 1;
      }
      if (parsed.action === 'supersede' && (!parsed.by || parsed.by.trim().length === 0)) {
        io.stderr('trace supersede: --by <new_run_id> is required (the run whose result replaces the old one)\n');
        return 1;
      }
      // Verdicts land on the BARE run id, and only on a run something
      // actually knows: tab completion hands out directory paths (stamp
      // accepts them), and the historical behavior of recording that
      // string verbatim silently stranded the verdict on a run id that
      // does not exist while the real run kept its old validity.
      const verb = `trace ${parsed.action}`;
      const preView = readValidityLedger(projectRoot);
      const targetRef = resolveRunIdReference(projectRoot, parsed.target, { verb, role: 'run id' }, preView);
      if (targetRef.kind === 'rejected') {
        io.stderr(`${targetRef.message}\n`);
        return 1;
      }
      let byRef: { runId: string; normalizedFrom: string | null } | null = null;
      if (parsed.action === 'supersede') {
        const resolved = resolveRunIdReference(projectRoot, parsed.by as string, { verb, role: '--by' }, preView);
        if (resolved.kind === 'rejected') {
          io.stderr(`${resolved.message}\n`);
          return 1;
        }
        byRef = resolved;
      }
      const event = buildValidityEvent({
        event: parsed.action,
        run_id: targetRef.runId,
        actor,
        reason: parsed.reason,
        ...(byRef ? { by_run_id: byRef.runId } : {}),
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.eventId ? { event_id: parsed.eventId } : {}),
      });
      let outcome;
      try {
        outcome = appendValidityEvent(projectRoot, event, { requireKnownRuns: true });
      } catch (error) {
        if (!(error instanceof ValidityRulingError)) throw error;
        io.stderr(`${verb}: ${error.message}\n`);
        return 1;
      }
      // Post-write receipt: re-derive and print the run's validity so the
      // operator sees the verdict LAND, not just the input echoed back —
      // seven of eight stray verdicts in the field went unnoticed exactly
      // because the echo looked like success.
      const postValidity = readValidityLedger(projectRoot).runs.get(targetRef.runId)?.validity ?? 'unclassified';
      const normalizationNotes = [
        ...(targetRef.normalizedFrom ? [`run id normalized from ${JSON.stringify(targetRef.normalizedFrom)}`] : []),
        ...(byRef?.normalizedFrom ? [`--by normalized from ${JSON.stringify(byRef.normalizedFrom)}`] : []),
      ];
      io.stdout(
        `${outcome === 'appended' ? 'recorded' : 'already recorded'} ${parsed.action} for ${targetRef.runId}`
        + `${byRef ? ` → ${byRef.runId}` : ''}`
        + `${parsed.scope && parsed.scope !== 'full' ? ` [scope: ${parsed.scope}]` : ''}`
        + ` — validity now: ${postValidity}\n`
        + `${normalizationNotes.length > 0 ? `(${normalizationNotes.join('; ')})\n` : ''}`
        + `event ${event.event_id}\n`,
      );
      if (outcome === 'appended') refreshIndexAfterWrite(projectRoot, io);
      return 0;
    }
  }
}

export function runCurrentCommand(projectRoot: string, json: boolean, io: CliIo): number {
  // Same containment as the status embedding: a traceability read failure
  // degrades to an explicit error, never a partial false picture.
  let view;
  try {
    view = buildTraceabilityView(projectRoot);
  } catch (error) {
    io.stderr(`current: traceability view unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (json) {
    io.stdout(`${JSON.stringify(view, null, 2)}\n`);
  } else {
    io.stdout(renderTraceabilityProse(view));
  }
  return 0;
}

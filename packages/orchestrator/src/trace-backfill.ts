import { publishInitialMirror } from './run-stamp.js';
import { writableRunName } from './run-paths.js';
import { projectGitScope } from './run-origin.js';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mintUlid, writeBytesAtomicDurable } from '@nullius/shared';
import type { ValidityEventV1 } from '@nullius/shared';
import {
  appendValidityEvent,
  buildValidityEvent,
  readValidityLedger,
} from './validity-ledger.js';
import { listRunDirectories, parseRunDate, readRunDirectoryInventory, splitRunRound } from './run-directories.js';

/** Retroactive origin binding for legacy runs (D8) and the round-chain
 *  supersession proposal/confirm flow (D3).
 *
 *  Backfill is a HEURISTIC and says so in every record it writes: the
 *  binding quality is `aligned_heuristic` (never anything exact-sounding),
 *  the alignment evidence (window to neighbouring commits, nominal-timestamp
 *  flag, ambiguous candidates) rides in the payload, and runs that cannot be
 *  aligned are honestly `unbound` with a named reason. Validity is NEVER
 *  backfilled automatically — round chains produce a PROPOSAL a human or
 *  agent explicitly confirms.
 *
 *  The ledger event is the truth; the run-directory mirror is best-effort
 *  (`run_dir_unwritable` on failure) so read-only legacy directories never
 *  block the record.
 */

export function runIdEpochSeconds(runId: string): { epoch: number; nominal: boolean } | null {
  const parsed = parseRunDate(runId);
  return parsed && { epoch: parsed.epoch, nominal: parsed.nominal };
}

type CommitPoint = { epoch: number; sha: string };

function readCommitTimeline(projectRoot: string): CommitPoint[] | null {
  try {
    const output = execFileSync(
      'git',
      ['--no-optional-locks', '-C', projectRoot, 'log', '--exclude=refs/nullius/*', '--exclude=refs/stash', '--all', '--format=%H %ct'],
      { encoding: 'utf-8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const points: CommitPoint[] = [];
    for (const line of output.trim().split('\n')) {
      const [sha, epochRaw] = line.split(' ');
      const epoch = Number.parseInt(epochRaw ?? '', 10);
      if (sha && /^[0-9a-f]{40}$/.test(sha) && Number.isFinite(epoch)) {
        points.push({ epoch, sha });
      }
    }
    points.sort((a, b) => a.epoch - b.epoch || (a.sha < b.sha ? -1 : 1));
    return points;
  } catch {
    return null;
  }
}

export type BackfillOutcome = {
  run_id: string;
  action: 'stamped_aligned' | 'stamped_unbound' | 'already_stamped' | 'mirror_unwritable' | 'preserved';
  detail: string;
};

export function backfillRunOrigins(projectRoot: string): {
  outcomes: BackfillOutcome[];
  aligned: number;
  unbound: number;
  skipped: number;
} {
  const timeline = projectGitScope(projectRoot) === 'project' ? readCommitTimeline(projectRoot) : null;
  const ledger = readValidityLedger(projectRoot);
  const outcomes: BackfillOutcome[] = [];
  let aligned = 0;
  let unbound = 0;
  let skipped = 0;
  for (const entry of listRunDirectories(projectRoot).filter(entry => !entry.historical && !entry.ambiguous)) {
    const known = ledger.runs.get(entry.run_id);
    if (known?.stamped) {
      skipped += 1;
      outcomes.push({ run_id: entry.run_id, action: 'already_stamped', detail: 'stamp exists in the ledger' });
      continue;
    }
    const mirrorPath = path.join(projectRoot, entry.relative_path, 'run_origin.json');
    if (!writableRunName(entry.run_id) || fs.lstatSync(mirrorPath, { throwIfNoEntry: false })) {
      skipped += 1;
      outcomes.push({ run_id: entry.run_id, action: 'preserved',
        detail: 'existing origin file or read-only run name; preserved without inferring provenance' });
      continue;
    }
    const eventId = mintUlid();
    const parsed = runIdEpochSeconds(entry.run_id);
    let payload: Record<string, unknown>;
    if (!timeline || timeline.length === 0) {
      payload = {
        schema_id: 'run_origin_v1', event_id: eventId, run_id: entry.run_id,
        captured_at_utc: new Date().toISOString(), binding_quality: 'unbound',
        baseline_commit: null, dirty: { tracked_modified: 0, untracked_count: 0 },
        no_repo_reason: 'no git history to align against (no repository or no commits)',
      };
    } else if (!parsed) {
      payload = {
        schema_id: 'run_origin_v1', event_id: eventId, run_id: entry.run_id,
        captured_at_utc: new Date().toISOString(), binding_quality: 'unbound',
        baseline_commit: null, dirty: { tracked_modified: 0, untracked_count: 0 },
        no_repo_reason: 'unparseable_run_id: no timestamp to align',
      };
    } else {
      // Latest commit at or before the run timestamp (bisect on the sorted
      // timeline). Everything about this binding is heuristic: rebased or
      // force-pushed history can make it plausible-but-wrong, which is why
      // the quality never sounds exact and the evidence rides along.
      let low = 0;
      let high = timeline.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (timeline[mid]!.epoch <= parsed.epoch) low = mid + 1;
        else high = mid;
      }
      const index = low - 1;
      if (index < 0) {
        payload = {
          schema_id: 'run_origin_v1', event_id: eventId, run_id: entry.run_id,
          captured_at_utc: new Date().toISOString(), binding_quality: 'unbound',
          baseline_commit: null, dirty: { tracked_modified: 0, untracked_count: 0 },
          no_repo_reason: 'run predates the first commit in history',
        };
      } else {
        const chosen = timeline[index]!;
        const next = timeline[index + 1] ?? null;
        const ambiguous = timeline
          .filter(point => point.epoch === chosen.epoch && point.sha !== chosen.sha)
          .map(point => point.sha);
        payload = {
          schema_id: 'run_origin_v1', event_id: eventId, run_id: entry.run_id,
          captured_at_utc: new Date().toISOString(), binding_quality: 'aligned_heuristic',
          baseline_commit: null,
          aligned_commit: chosen.sha,
          alignment: {
            window_prev_s: parsed.epoch - chosen.epoch,
            window_next_s: next ? next.epoch - parsed.epoch : null,
            nominal_timestamp: parsed.nominal,
            // The timeline scope is part of the heuristic's evidence: a
            // reader judging this binding must know it drew from ALL refs,
            // not the first-parent mainline.
            history_scope: 'all_refs',
            ...(ambiguous.length > 0 ? { ambiguous_candidates: ambiguous } : {}),
          },
          dirty: { tracked_modified: 0, untracked_count: 0 },
        };
      }
    }
    const mirror = publishInitialMirror(mirrorPath, payload);
    if (mirror.state === 'existing') {
      skipped += 1;
      outcomes.push({ run_id: entry.run_id, action: 'preserved', detail: 'an origin appeared during backfill' });
      continue;
    }
    const mirrorWritten = mirror.state === 'written';
    if (!mirrorWritten) payload.run_dir_unwritable = true;
    try {
      const outcome = appendValidityEvent(projectRoot, buildValidityEvent({
        event: 'stamp', run_id: entry.run_id, actor: 'backfill', reason: null,
        event_id: eventId,
        ts_utc: String(payload.captured_at_utc),
        stamp: payload as ValidityEventV1['stamp'],
      }), { onlyIfRunUnstamped: true });
      if (outcome !== 'appended') {
        mirror.rollback();
        skipped += 1;
        outcomes.push({ run_id: entry.run_id, action: 'already_stamped', detail: 'concurrent stamp' });
        continue;
      }
    } catch (error) {
      mirror.rollback();
      throw error;
    }
    if (payload.binding_quality === 'aligned_heuristic') aligned += 1;
    else unbound += 1;
    const quality = String(payload.binding_quality);
    outcomes.push({
      run_id: entry.run_id,
      action: mirrorWritten
        ? (quality === 'aligned_heuristic' ? 'stamped_aligned' : 'stamped_unbound')
        : 'mirror_unwritable',
      detail: quality === 'aligned_heuristic'
        ? `aligned to ${String((payload as { aligned_commit?: string }).aligned_commit).slice(0, 12)}${(payload.alignment as { nominal_timestamp: boolean }).nominal_timestamp ? ' (nominal timestamp — low confidence)' : ''}`
        : String(payload.no_repo_reason ?? quality),
    });
  }
  return { outcomes, aligned, unbound, skipped };
}

export type ChainProposal = {
  slug: string;
  supersede: Array<{ old_run_id: string; new_run_id: string }>;
};

/** True when someone already DECIDED about this run — an explicit event on
 *  it (including a reinstate that put it back to active), OR a validity that
 *  is not plain-active for any reason the event list cannot show: a
 *  quarantined ledger assigns worst-state validity from DIVERGENT event ids
 *  that are deliberately excluded from `events`, so the event check alone is
 *  NOT sufficient (that gap survived one mutation round as "dead code"
 *  before review traced the divergent path). */
function isAlreadyDecided(ledger: ReturnType<typeof readValidityLedger>, runId: string): boolean {
  const known = ledger.runs.get(runId);
  if (known && (known.validity !== 'active' || known.no_authoritative_identity)) return true;
  // Only FULL-scope events are decisions about the run's overall validity;
  // a named-scope supersession annotates without deciding (schema contract),
  // so it must not shield the run from a round-chain proposal.
  return ledger.events.some(event => event.run_id === runId
    && (event.event === 'supersede' || event.event === 'void' || event.event === 'reinstate')
    && (event.scope ?? 'full') === 'full');
}

export const CHAIN_PROPOSAL_RELATIVE_PATH = path.join('artifacts', 'runs', 'round_chain_proposal.json');

export function proposeRoundChains(projectRoot: string): { proposals: ChainProposal[]; path: string } {
  const ledger = readValidityLedger(projectRoot);
  // Strip ONLY the date and final round. A topic shared by two milestones
  // or experiment ordinals is insufficient evidence of a common series.
  type Candidate = { run_id: string; epoch: number; dayOnly: boolean };
  const series = new Map<string, Map<bigint, Candidate | null>>();
  const reserveRound = (runId: string, eligible: boolean) => {
    const date = parseRunDate(runId);
    if (!date) return;
    const { base, round } = splitRunRound(date.label);
    if (round === null || round < 1n || /^[mM]\d+[a-zA-Z]?$/.test(base)) return;
    const rounds = series.get(base) ?? new Map<bigint, Candidate | null>();
    rounds.set(round, eligible && !rounds.has(round) && !isAlreadyDecided(ledger, runId)
      ? { run_id: runId, epoch: date.epoch, dayOnly: date.dayOnly } : null);
    series.set(base, rounds);
  };
  // Historical, unreadable and duplicate candidates reserve the round.
  // Never choose among them by directory order or bridge across one.
  const inventory = readRunDirectoryInventory(projectRoot);
  for (const entry of inventory.runs) reserveRound(entry.run_id, !entry.historical && !entry.ambiguous);
  for (const issue of inventory.issues) {
    if (issue.code.endsWith('RUN_DIRECTORY_UNREADABLE')) reserveRound(path.basename(issue.path), false);
  }
  const proposals: ChainProposal[] = [];
  for (const [slug, rounds] of series) {
    const supersede: ChainProposal['supersede'] = [];
    for (const round of [...rounds.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
      const older = rounds.get(round);
      const newer = rounds.get(round + 1n);
      if (!older || !newer) continue;
      const precision = older.dayOnly || newer.dayOnly ? 86_400 : 1;
      if (Math.floor(newer.epoch / precision) < Math.floor(older.epoch / precision)) continue;
      supersede.push({ old_run_id: older.run_id, new_run_id: newer.run_id });
    }
    if (supersede.length > 0) proposals.push({ slug, supersede });
  }
  proposals.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const proposalPath = path.join(projectRoot, CHAIN_PROPOSAL_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(proposalPath), { recursive: true });
  writeBytesAtomicDurable(proposalPath, `${JSON.stringify({
    schema: 'round_chain_proposal_v1',
    generated_at_utc: new Date().toISOString(),
    note: 'PROPOSAL ONLY — nothing here has touched the validity ledger. Review each pair; '
      + 'delete lines you reject; then run `nullius trace confirm-chains` to append the '
      + 'supersede events with your actor identity.',
    proposals,
  }, null, 2)}\n`);
  return { proposals, path: proposalPath };
}

export function confirmRoundChains(
  projectRoot: string,
  actor: string,
): { appended: number; already: number; skippedDecided: number } {
  const proposalPath = path.join(projectRoot, CHAIN_PROPOSAL_RELATIVE_PATH);
  if (!fs.existsSync(proposalPath)) {
    throw new Error(`no proposal file at ${CHAIN_PROPOSAL_RELATIVE_PATH}; run \`nullius trace propose-chains\` first`);
  }
  const parsed = JSON.parse(fs.readFileSync(proposalPath, 'utf-8')) as { proposals?: ChainProposal[] };
  // Idempotency is SEMANTIC, not event-id based: every confirmation mints
  // fresh event ids, so "already recorded" must mean "this supersession is
  // already on the ledger", or a re-run would double-append every pair.
  const ledger = readValidityLedger(projectRoot);
  let appended = 0;
  let already = 0;
  let skippedDecided = 0;
  const confirmed = new Set<string>();
  for (const proposal of parsed.proposals ?? []) {
    for (const pair of proposal.supersede) {
      // A duplicate pair inside one hand-edited proposal confirms once.
      const key = `${pair.old_run_id}→${pair.new_run_id}`;
      if (confirmed.has(key)) {
        already += 1;
        continue;
      }
      confirmed.add(key);
      const recorded = ledger.events.some(event => event.event === 'supersede'
        && event.run_id === pair.old_run_id
        && event.by_run_id === pair.new_run_id
        && (event.scope ?? 'full') === 'full');
      if (recorded) {
        already += 1;
        continue;
      }
      // Decisions made BETWEEN proposal generation and confirmation are
      // honored, not relitigated: re-check at confirm time with the same
      // rule the proposer used.
      if (isAlreadyDecided(ledger, pair.old_run_id)) {
        skippedDecided += 1;
        continue;
      }
      appendValidityEvent(projectRoot, buildValidityEvent({
        event: 'supersede',
        run_id: pair.old_run_id,
        by_run_id: pair.new_run_id,
        actor,
        reason: `round-chain confirmation: ${pair.new_run_id} is the later round of the same candidate (${proposal.slug})`,
      }), { requireKnownRuns: true });
      appended += 1;
    }
  }
  return { appended, already, skippedDecided };
}

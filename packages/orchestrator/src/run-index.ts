import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson, readValidityLedger, stripRunRootPrefix, type ValidityLedgerView } from './validity-ledger.js';
import { checkChains, currentRowLedgerDefective, parseResultRegistry, resultSourceIssue, type ResultRegistryRow } from './result-registry.js';
import { readRunDirectoryInventory, slugFamilyOf, splitRunRound, type RunDirectoryIssue } from './run-directories.js';
import {
  advanceMarkdownFence,
  checkManagedBlock,
  encodeLinkTarget,
  escapeMarkdownCell,
  refreshManagedBlock,
  textOutsideManagedBlock,
  type MarkdownFence,
  type ManagedBlockLocation,
  type ManagedBlockSpec,
  type ManagedBlockStatus,
} from './managed-block.js';

/** The machine-written run index in project_index.md.
 *
 *  Measured problem (2026-08 usage audit of a real project): 85 of one
 *  milestone's 148 run directories appeared in no planning document, and
 *  the only browsable map — the task board — held ONE line for all of
 *  them. The index renders the ledger's answer per slug FAMILY (a dozen
 *  rows, not 148): how many runs, how their validity splits, which run is
 *  latest, which results currently rest on the family. Per-run machine
 *  detail stays in `nullius status --json`; this surface is for a human
 *  browsing the project file.
 *
 *  One block, one writer: this block is orchestrator-owned. The adjacent
 *  curated registries and human navigation remain untouched.
 *
 *  Deterministic render + digest/byte dual-channel freshness, exactly the
 *  shared managed-block engine's contract. Inputs are
 *  the directory scan, the ledger view, and the registry PARSE only —
 *  no artifact hashing and no git subprocesses, so the per-ledger-write
 *  refresh hooks stay cheap. */

export const RUN_INDEX_START = '<!-- RUN_INDEX_START -->';
export const RUN_INDEX_END = '<!-- RUN_INDEX_END -->';
const DIGEST_LINE_PATTERN = /<!--\s*run-index-digest:\s*([0-9a-f]{64})\s*-->/;
const PROJECT_INDEX_AUTO_START = '<!-- PROJECT_INDEX_AUTO_START -->';

const RUN_INDEX_BLOCK_SPEC: ManagedBlockSpec = {
  startMarker: RUN_INDEX_START,
  endMarker: RUN_INDEX_END,
  digestFirstLinePattern: /^ {0,3}<!--\s*run-index-digest:\s*[0-9a-f]{64}\s*--> *$/,
  blockNoun: 'run-index',
  syncCommand: '`nullius index sync`',
  fileLabel: 'project_index.md',
  carrierNoun: 'project_index.md',
  frontMatterPosition: false,
  stateChangedReason: 'run/ledger state changed since the block was written',
};

export function textOutsideRunIndex(text: string): string | null {
  return textOutsideManagedBlock(text, RUN_INDEX_BLOCK_SPEC);
}

export type RunIndexFamilyLatest = {
  run_id: string;
  /** Original read root, POSIX-style, for the rendered link. */
  root: string;
  validity: 'active' | 'superseded' | 'void' | 'unclassified';
  stamped: boolean;
  /** 1 = single attempt; >1 = the run was retried. */
  latest_ordinal: number;
  order_by: 'capture_time' | 'name';
};

type RunCandidate = { run: Omit<RunIndexFamilyLatest, 'order_by'>; captured: number };

function latestInFamily(candidates: RunCandidate[]): RunIndexFamilyLatest {
  // Compare the entire family on one basis. Pairwise fallback from time to
  // name is not transitive when some runs are missing a capture.
  const complete = candidates.every(candidate => Number.isFinite(candidate.captured));
  const latest = candidates.reduce((best, next) => {
    if (complete && best.captured !== next.captured) return best.captured > next.captured ? best : next;
    const a = splitRunRound(best.run.run_id);
    const b = splitRunRound(next.run.run_id);
    if (a.base !== b.base) return a.base > b.base ? best : next;
    if (a.round !== b.round) return (a.round ?? -1n) > (b.round ?? -1n) ? best : next;
    return best.run.run_id >= next.run.run_id ? best : next;
  });
  const tied = candidates.some(other => other !== latest && other.captured === latest.captured);
  return { ...latest.run, order_by: complete && !tied ? 'capture_time' : 'name' };
}

export type RunIndexFamily = {
  family: string;
  runs: number;
  active: number;
  superseded: number;
  void: number;
  /** Directories with no ledger event at all (legacy / never stamped). */
  unclassified: number;
  latest: RunIndexFamilyLatest;
  /** CURRENT registry rows whose run belongs to this family. `defective`
   *  is the ONE shared no-IO rule (currentRowLedgerDefective in
   *  result-registry: run-level ledger state plus row↔stamp fidelity),
   *  plus table-level duplicate ids — never the validator's artifact
   *  re-hash. `untracked` marks a head_plus_untracked binding so the star
   *  renders qualified, matching every other current-result surface. */
  current_results: Array<{ result_id: string; defective: boolean; untracked?: true; no_git?: true }>;
};

/** One misaddressed RULING: a void/supersede/reinstate event whose subject
 *  or --by was a run-root path stripping to an id the project knows. Verb
 *  and scope come from the event itself (never an aggregated state, which
 *  invents rulings); `subject`/`by_run_id` are the normalized re-issue
 *  arguments; `recorded_id` is the as-recorded stray field for display.
 *  Only --reason stays with the operator. */
export type RunIndexMisaddressedRuling = {
  recorded_id: string;
  verb: 'void' | 'supersede' | 'reinstate';
  subject: string;
  by_run_id: string | null;
  scope: string | null;
};

export type RunIndexProjection = {
  run_directories: number;
  totals: { active: number; superseded: number; void: number; unclassified: number; stamped: number };
  families: RunIndexFamily[];
  /** Ledger honesty defects — rendered unconditionally when nonzero.
   *  (The crashed-unretried ambient scan needs workspace discovery and
   *  stays on `nullius current`; this projection reads no run interiors.) */
  defects: {
    conflicting_stamps: string[];
    attempt_chain_defects: string[];
    no_authoritative_identity: string[];
    /** Ledger ids with no directory on disk, GHOSTS ONLY: a stray id
     *  covered by a misaddressed ruling below (or whose ruling was
     *  already cleanly re-issued on the bare side) is not repeated here —
     *  the append-only ledger keeps the full record. */
    ledger_only: string[];
    /** Misaddressed rulings with their re-issue arguments (see the type). */
    misaddressed_rulings: RunIndexMisaddressedRuling[];
    /** CURRENT registry rows naming a run with NO directory on disk —
     *  the star would otherwise silently vanish from every family row. */
    registry_only_current: string[];
  };
  directory_issues?: RunDirectoryIssue[];
  registry_block_found: boolean;
};

export function computeRunIndexProjection(
  projectRoot: string,
  ledgerView?: ValidityLedgerView,
): RunIndexProjection {
  const ledger = ledgerView ?? readValidityLedger(projectRoot);
  // PARSE, never validate: the projection consumes only the parsed rows
  // and block presence. validateResultRegistry re-reads and SHA-256s
  // EVERY registered artifact — a cost the notebook hook deliberately
  // gates behind registryMentionsRun, and which must never ride on the
  // ungated per-stamp index hook (nor run twice per status read).
  const registry = parseResultRegistry(projectRoot);
  const inventory = readRunDirectoryInventory(projectRoot);
  const directories = inventory.runs;
  const directoryIds = new Set(directories.map(entry => entry.run_id));

  const currentByRun = new Map<string, ResultRegistryRow[]>();
  for (const row of registry.rows) {
    if (row.superseded_by !== 'none') continue;
    const list = currentByRun.get(row.run_id) ?? [];
    list.push(row);
    currentByRun.set(row.run_id, list);
  }
  // Supersession-chain health is parse-level and zero-IO: broken or
  // cyclic supersedes/superseded_by relations mark their rows defective
  // exactly as the validator does (checkChains is the validator's own
  // function; the issue list is discarded — only membership matters here).
  const chainDefective = new Set<string>();
  checkChains(registry.rows, [], chainDefective);
  // Both direction columns must agree (the validator's zero-IO relation
  // rule): a current row whose `supersedes` names a missing row, or one
  // whose named row does not record the back-direction, is defective.
  const rowsById = new Map(registry.rows.map(row => [row.result_id, row]));
  const relationBroken = (row: ResultRegistryRow): boolean =>
    row.supersedes !== 'none'
    && rowsById.get(row.supersedes)?.superseded_by !== row.result_id;

  type FamilyAccumulator = {
    family: string;
    runs: number;
    active: number;
    superseded: number;
    void: number;
    unclassified: number;
    candidates: RunCandidate[];
    current_results: Array<{ result_id: string; defective: boolean; untracked?: true; no_git?: true }>;
  };
  const families = new Map<string, FamilyAccumulator>();
  const totals = { active: 0, superseded: 0, void: 0, unclassified: 0, stamped: 0 };
  // Even an unbound stamp can record a real capture. Backfill instead
  // records when alignment was attempted, possibly years after the run.
  const backfilled = new Set(ledger.events.filter(event => event.event === 'stamp' && event.actor === 'backfill')
    .map(event => event.event_id));

  for (const entry of directories) {
    const known = entry.ambiguous ? undefined : ledger.runs.get(entry.run_id);
    const validity: RunIndexFamilyLatest['validity'] = known ? known.validity : 'unclassified';
    totals[validity] += 1;
    const stamped = known?.stamped === true;
    if (stamped) totals.stamped += 1;
    const run = {
      run_id: entry.run_id,
      root: entry.root.split(path.sep).join('/'),
      validity,
      stamped,
      latest_ordinal: known?.attempts.latest_ordinal ?? 1,
    };
    const family = slugFamilyOf(entry.run_id);
    const accumulator: FamilyAccumulator = families.get(family) ?? {
      family, runs: 0, active: 0, superseded: 0, void: 0, unclassified: 0,
      candidates: [], current_results: [],
    };
    accumulator.runs += 1;
    accumulator[validity] += 1;
    const captured = known?.origin && !known.no_authoritative_identity && !known.conflicting_stamps
      && !known.attempts.chain_defect && !known.attempts.conflicting_attempts
      && known.origin.binding_quality !== 'aligned_heuristic' && !backfilled.has(known.origin.event_id)
      ? Date.parse(known.origin.captured_at_utc) : NaN;
    accumulator.candidates.push({ run, captured });
    const currents = currentByRun.get(entry.run_id);
    if (currents) {
      // ONE shared no-IO defect rule (result-registry owns it): run-level
      // ledger state AND row-vs-stamp fidelity, never artifact IO. A
      // duplicated result id is a table-level defect the parse reports.
      const untracked = (known?.origin as { binding_quality?: string } | null | undefined)?.binding_quality
        === 'head_plus_untracked';
      accumulator.current_results.push(...currents.map(row => ({
        result_id: row.result_id,
        defective: entry.ambiguous || currentRowLedgerDefective(row, known)
          || resultSourceIssue(row, ledger, inventory) !== null
          || registry.duplicate_ids.has(row.result_id)
          || chainDefective.has(row.result_id)
          || relationBroken(row),
        // The one binding grade every other surface qualifies must not
        // render here as an unqualified star.
        ...(untracked ? { untracked: true as const } : {}),
        ...(row.origin_event_id ? { no_git: true as const } : {}),
      })));
    }
    families.set(family, accumulator);
  }

  const ledgerOnly = [...ledger.runs.keys()].filter(runId => !directoryIds.has(runId)).sort();
  // Misaddressed rulings (the r1→r3 review arc, both seats): the same
  // normalization rule the CLI applies on write, run over EVERY historical
  // validity ruling. A void/supersede/reinstate whose subject or --by is a
  // run-root PATH stripping to an id the project knows recorded its ruling
  // against a string, not the run. Faithfulness rules, each one a finding:
  // - PER EVENT, verb from the event itself — any aggregated-state mapping
  //   invents rulings (a stamp-only or scoped-only stray aggregates to
  //   'active', and rendering that as `reinstate` would instruct the
  //   operator to issue a ruling nobody ever made). stamp/attempt events
  //   get no re-issue line at all: an unstamped bare run already reports
  //   as unclassified, and their repair is the stamp surface's own.
  // - EVERY event is scanned, not just ledger-only subjects: a healthy
  //   subject whose --by alone is path-shaped still needs its supersede
  //   re-issued with the bare target (one-sided field case).
  // - A ruling already present on the bare side (same verb, same --by,
  //   same scope, both fields healthy) suppresses the line — the operator
  //   who noticed and re-issued within the minute must not face a
  //   permanent stale instruction.
  const knownBareOf = (value: string): string | null => {
    const bare = stripRunRootPrefix(value);
    if (bare === null || bare === value) return null;
    return directoryIds.has(bare) || ledger.runs.has(bare) ? bare : null;
  };
  const misaddressed = new Map<string, RunIndexMisaddressedRuling>();
  const coveredStrayIds = new Set<string>();
  for (const [eventIndex, event] of ledger.events.entries()) {
    if (event.event !== 'void' && event.event !== 'supersede' && event.event !== 'reinstate') continue;
    // The --by side participates in classification ONLY for supersede
    // (native r5: a healthy void carrying dead-weight by_run_id must not
    // earn a bogus repair line telling the operator to re-issue a ruling
    // that already landed).
    const rawBy = event.event === 'supersede'
      ? (event as { by_run_id?: string | null }).by_run_id ?? null
      : null;
    const subjectBare = knownBareOf(event.run_id);
    const byBare = rawBy === null ? null : knownBareOf(rawBy);
    if (subjectBare === null && byBare === null) continue;
    const subject = subjectBare ?? event.run_id;
    // Gate-consistency, PROVEN RANGE ONLY (native r6 counterexample
    // narrowed the original claim): an argument that survives the gate's
    // own normalization as itself (strip-identity — checked at render
    // time) necessarily passes the existence gate, because the subject is
    // either a run directory (bare known) or this event's own ledger
    // subject, and a supersede's --by is registered as a ledger entry by
    // the reader the moment the stray line exists — ledger-known being
    // exactly what the resolver accepts (archived runs stay addressable).
    // A subject like '.' fails strip-identity and renders as guidance,
    // never as a paste-and-fail command. Re-issuing reproduces the
    // original ruling's reference faithfully; whether that reference was
    // wise stays the operator's call.
    // CLI-grammar projection (codex r4): the rendered command must be
    // EXECUTABLE, so transcription targets the verb grammar rather than
    // the schema's historical tolerance — --by exists only on supersede
    // (a stray by_run_id on a void is dead weight the schema tolerates),
    // an explicit 'full' scope is the default and never rendered, and
    // reinstate takes no --scope at all (the schema pins reinstate
    // scopes to 'full', so nothing is lost). Suppression and dedup
    // compare these projected values, or a dead-weight field would make
    // equivalent rulings look distinct.
    const projectRuling = (verb: string, candidateBy: string | null, candidateScope: string | null) => ({
      by: verb === 'supersede' ? candidateBy : null,
      scope: candidateScope === null || candidateScope === 'full' || verb === 'reinstate' ? null : candidateScope,
    });
    const { by, scope } = projectRuling(event.event, rawBy === null ? null : (byBare ?? rawBy), (event as { scope?: string | null }).scope ?? null);
    // Already re-issued cleanly? Only a ruling that comes LATER in
    // effective order counts (native r4 B1: an earlier same-shape bare
    // ruling — void → reinstate → stray re-void — is history, not a
    // re-issue; treating it as one erases a still-lost ruling from both
    // surfaces while the run keeps counting). `ledger.events` is already
    // in effective (ts_utc, event_id) order, so the index IS the order.
    // Literal-healthy fields mean the stray itself never self-suppresses.
    const reissued = ledger.events.some((candidate, candidateIndex) => {
      if (candidateIndex <= eventIndex) return false;
      if (candidate.event !== event.event || candidate.run_id !== subject) return false;
      const projected = projectRuling(
        candidate.event,
        (candidate as { by_run_id?: string | null }).by_run_id ?? null,
        (candidate as { scope?: string | null }).scope ?? null,
      );
      return projected.by === by && projected.scope === scope;
    });
    if (subjectBare !== null) coveredStrayIds.add(event.run_id);
    if (rawBy !== null && byBare !== null) coveredStrayIds.add(rawBy);
    if (reissued) continue;
    const recordedId = subjectBare !== null ? event.run_id : (rawBy as string);
    // canonicalJson key: strictly injective over the tuple (codex r5
    // proved a concrete collision for any fixed join separator — ids are
    // JSON strings and may contain ANY character, including NUL).
    const key = canonicalJson([event.event, recordedId, subject, by, scope]);
    misaddressed.set(key, {
      recorded_id: recordedId,
      verb: event.event,
      subject,
      by_run_id: by,
      scope,
    });
  }
  const misaddressedRulings = [...misaddressed.values()].sort((a, b) =>
    (a.recorded_id < b.recorded_id ? -1 : a.recorded_id > b.recorded_id ? 1 : 0)
    || (a.verb < b.verb ? -1 : a.verb > b.verb ? 1 : 0)
    || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0)
    || ((a.by_run_id ?? '') < (b.by_run_id ?? '') ? -1 : (a.by_run_id ?? '') > (b.by_run_id ?? '') ? 1 : 0)
    || ((a.scope ?? '') < (b.scope ?? '') ? -1 : (a.scope ?? '') > (b.scope ?? '') ? 1 : 0));
  // A CURRENT registry row naming a run with NO directory would otherwise
  // simply vanish from every family row — the star must fail loudly, not
  // silently.
  const registryOnlyCurrent = [...currentByRun.entries()]
    .filter(([runId]) => !directoryIds.has(runId))
    .flatMap(([runId, rows]) => rows.map(row => `${row.result_id} (run ${runId})`))
    .sort();

  return {
    run_directories: directories.length,
    totals,
    families: [...families.values()]
      .sort((a, b) => b.runs - a.runs || (a.family < b.family ? -1 : a.family > b.family ? 1 : 0))
      .map(({ candidates, ...family }) => ({
        ...family,
        latest: latestInFamily(candidates),
        // Total order by code point: the rendered bytes are the freshness
        // truth, so ties must not fall back to a locale-sensitive input
        // sequence that differs across machines.
        current_results: [...family.current_results]
          .sort((a, b) => (a.result_id < b.result_id ? -1 : a.result_id > b.result_id ? 1 : 0)),
      })),
    defects: {
      conflicting_stamps: [...ledger.runs.values()].filter(entry => entry.conflicting_stamps)
        .map(entry => entry.run_id).sort(),
      attempt_chain_defects: [...ledger.runs.values()]
        .filter(entry => entry.attempts.chain_defect || entry.attempts.conflicting_attempts)
        .map(entry => entry.run_id).sort(),
      no_authoritative_identity: [...ledger.runs.values()].filter(entry => entry.no_authoritative_identity)
        .map(entry => entry.run_id).sort(),
      ledger_only: ledgerOnly.filter(runId => !coveredStrayIds.has(runId)),
      misaddressed_rulings: misaddressedRulings,
      registry_only_current: registryOnlyCurrent,
    },
    directory_issues: inventory.issues,
    registry_block_found: registry.block_found,
  };
}

export function runIndexDigest(projection: RunIndexProjection): string {
  return createHash('sha256').update(canonicalJson(projection), 'utf-8').digest('hex');
}

// Defect lists render in FULL, never capped: the list is the repair
// worklist, and a `+4 more` tail turns "repair each of these" into an
// instruction the reader cannot follow from the page it appears on.
const listAll = (ids: string[]): string => ids.map(escapeMarkdownCell).join(', ');

// The charset a rendered copy-paste command may contain verbatim: safe in
// POSIX shells unquoted AND inert in Markdown, so no escaping layer has to
// compose with another. The FIRST character additionally excludes '-' — a
// leading dash would parse as a flag, not an argument (native r4). Anything
// else degrades to a pointer line.
const SHELL_SAFE_ARGUMENT = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

/** The full block, markers inclusive. Deterministic — byte-compare against
 *  this render is the freshness truth (no dates, no counters). */
export function renderRunIndexBlock(projection: RunIndexProjection): string {
  const lines: string[] = [];
  lines.push(RUN_INDEX_START);
  lines.push(`<!-- run-index-digest: ${runIndexDigest(projection)} -->`);
  lines.push('**Run index (auto-maintained).** Machine-rendered from the run');
  lines.push('directories and the validity ledger, grouped by slug family. Do not');
  lines.push('edit between these markers — refresh with `nullius index sync`; full');
  lines.push('answer (defect details, crashed runs, attempt chains): `nullius current`.');
  lines.push('');
  if (projection.run_directories === 0) {
    lines.push('No run directories yet under artifacts/runs/ — an honest');
    lines.push('empty state, not an error. Runs appear here as they are created.');
  } else {
    const { totals } = projection;
    lines.push(`${projection.run_directories} run director${projection.run_directories === 1 ? 'y' : 'ies'}`
      + ': '
      + `${totals.active} active · ${totals.superseded} superseded · ${totals.void} void · `
      + `${totals.unclassified} unclassified · ${totals.stamped} stamped.`);
    lines.push('');
    lines.push('| Family | Runs | Active | Sup. | Void | Uncl. | Last by capture time or name | Current results |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const family of projection.families) {
      const latest = family.latest;
      const notes: string[] = family.runs > 1 ? [latest.order_by === 'capture_time' ? 'capture time' : 'name order'] : [];
      if (latest.validity !== 'active') notes.push(latest.validity);
      if (latest.latest_ordinal > 1) notes.push(`attempt ${latest.latest_ordinal}`);
      const latestCell = `[${escapeMarkdownCell(latest.run_id)}](${encodeLinkTarget(`${latest.root}/${latest.run_id}/`)})`
        + (notes.length > 0 ? ` (${notes.join(', ')})` : '');
      const currentCell = family.current_results.length > 0
        ? family.current_results
          .map(entry => `★${escapeMarkdownCell(entry.result_id)}`
            + (entry.no_git && !entry.defective ? ' (no Git revision)' : '')
            + `${entry.untracked && !entry.defective ? ' (+untracked)' : ''}`
            + `${entry.defective ? ' (DEFECTIVE)' : ''}`)
          .join(', ')
        : '—';
      lines.push(`| ${escapeMarkdownCell(family.family)} | ${family.runs} | ${family.active} | ${family.superseded} `
        + `| ${family.void} | ${family.unclassified} | ${latestCell} | ${currentCell} |`);
    }
  }
  for (const issue of projection.directory_issues ?? []) lines.push(`- ${escapeMarkdownCell(issue.code)}: ${escapeMarkdownCell(issue.path)} — ${escapeMarkdownCell(issue.message)}`);
  const { defects } = projection;
  const defectParts: string[] = [];
  if (defects.conflicting_stamps.length > 0) {
    defectParts.push(`${defects.conflicting_stamps.length} conflicting stamp(s): ${listAll(defects.conflicting_stamps)}`);
  }
  if (defects.attempt_chain_defects.length > 0) {
    defectParts.push(`${defects.attempt_chain_defects.length} attempt-chain defect(s): ${listAll(defects.attempt_chain_defects)}`);
  }
  if (defects.no_authoritative_identity.length > 0) {
    defectParts.push(`${defects.no_authoritative_identity.length} run(s) without authoritative identity: ${listAll(defects.no_authoritative_identity)}`);
  }
  if (defects.ledger_only.length > 0) {
    defectParts.push(`${defects.ledger_only.length} ledger-only run id(s) with no directory: ${listAll(defects.ledger_only)}`);
  }
  if (defects.registry_only_current.length > 0) {
    defectParts.push(`${defects.registry_only_current.length} CURRENT result(s) naming a run with no directory: ${listAll(defects.registry_only_current)}`);
  }
  if (defectParts.length > 0) {
    lines.push('');
    lines.push(`Defects: ${defectParts.join('; ')} — repair before trusting; see \`nullius current\`.`);
  }
  if (defects.misaddressed_rulings.length > 0) {
    lines.push('');
    lines.push(`Misaddressed rulings: ${defects.misaddressed_rulings.length} validity ruling(s) name a run-root`);
    lines.push('PATH instead of a run id the project knows, so the ruling never reached the');
    lines.push('real run. Re-issue each (the ledger is append-only: the stray line stays,');
    lines.push('but stops mattering once the bare id carries the ruling):');
    // Historical ledger values are untrusted input. A command is rendered
    // only when every argument fits the conservative shell-safe charset —
    // Markdown escaping and shell quoting compose badly, so anything
    // outside the charset degrades to a pointer instead of a command a
    // paste would mangle. The verb is a closed enum and needs neither.
    for (const entry of defects.misaddressed_rulings) {
      // An ID argument must also survive the gate's own normalization as
      // itself ('.'/'..'/path forms map elsewhere): shell-safe charset
      // alone let a dot-reference subject render a command the gate
      // refuses (native r6). Scope is not an id and needs charset only.
      const idArguments = [
        entry.subject,
        ...(entry.by_run_id !== null ? [entry.by_run_id] : []),
      ];
      const commandSafe = idArguments.every(argument =>
        SHELL_SAFE_ARGUMENT.test(argument) && stripRunRootPrefix(argument) === argument)
        && (entry.scope === null || SHELL_SAFE_ARGUMENT.test(entry.scope));
      // No missing---by branch: the schema REQUIRES by_run_id on a
      // supersede, so a target-less one is quarantined at read time and
      // never reaches this scan (codex r4 — the defensive branch here was
      // unreachable, i.e. a promise nothing could keep).
      const label = `- ${entry.verb} ${escapeMarkdownCell(entry.recorded_id)} → `;
      if (commandSafe) {
        // The --reason placeholder is deliberately UNQUOTED so a careless
        // whole-line paste fails loudly instead of booking placeholder
        // text as a recorded reason (native r5). The actual interceptor on
        // EITHER copy path is the unmatched apostrophe in "line's" — the
        // shell rejects the whole line at tokenization, before any
        // redirect could run (codex r7 corrected the earlier per-path
        // account) — with the CLI's extra-positional-argument refusal as
        // the final backstop if the wording ever loses its apostrophe.
        lines.push(
          `${label}nullius trace ${entry.verb} ${entry.subject}`
          + (entry.by_run_id !== null ? ` --by ${entry.by_run_id}` : '')
          + (entry.scope !== null ? ` --scope ${entry.scope}` : '')
          + ` --reason ${escapeMarkdownCell("<the stray line's reason, verbatim from the ledger>")}`,
        );
      } else {
        lines.push(
          `${label}re-issue ${entry.verb} against ${escapeMarkdownCell(entry.subject)}`
          + (entry.by_run_id !== null ? ` (--by ${escapeMarkdownCell(entry.by_run_id)})` : '')
          + (entry.scope !== null ? ` (--scope ${escapeMarkdownCell(entry.scope)})` : '')
          + ' — an argument is not pasteable as a command (not a bare addressable id, or unsafe characters); see `nullius current --json`',
        );
      }
    }
  }
  if (!projection.registry_block_found && projection.run_directories > 0) {
    lines.push('');
    lines.push('(No results-registry block found in this file — current-result markers');
    lines.push('cannot render until the RESULT_REGISTRY section is restored.)');
  }
  lines.push(RUN_INDEX_END);
  return lines.join('\n');
}

export type RunIndexBlockStatus = {
  project_index_found: boolean;
  block_found: boolean;
  duplicated_markers: boolean;
  in_sync: boolean | null;
  reason: string | null;
};

export function checkRunIndexBlock(
  projectRoot: string,
  projection: RunIndexProjection,
): RunIndexBlockStatus {
  const generic: ManagedBlockStatus = checkManagedBlock(
    path.join(projectRoot, 'project_index.md'),
    renderRunIndexBlock(projection),
    RUN_INDEX_BLOCK_SPEC,
    DIGEST_LINE_PATTERN,
    runIndexDigest(projection),
  );
  return {
    project_index_found: generic.file_found,
    block_found: generic.block_found,
    duplicated_markers: generic.duplicated_markers,
    in_sync: generic.in_sync,
    reason: generic.reason,
  };
}

/** Insertion offset for a project_index.md with no block yet: immediately
 *  before the PROJECT_INDEX_AUTO block when present (the two machine
 *  regions sit together near the file's end), else end of file. The AUTO
 *  marker is matched as a whole line outside code the same way the
 *  engine's own scanner reads markers. */
function runIndexInsertOffset(text: string, _location: ManagedBlockLocation): number {
  const lines = text.split('\n');
  let fence: MarkdownFence | null = null;
  let offset = 0;
  for (const line of lines) {
    const content = line.endsWith('\r') ? line.slice(0, -1) : line;
    const priorFence: MarkdownFence | null = fence;
    fence = advanceMarkdownFence(fence, content);
    if (priorFence === fence && fence === null
      && !/^(?: {4}|\t)/.test(content) && content.trim() === PROJECT_INDEX_AUTO_START) {
      return offset;
    }
    offset += line.length + 1;
  }
  return text.length;
}

export type RunIndexRefreshOutcome = {
  action: 'inserted' | 'rewritten' | 'unchanged' | 'skipped';
  reason: string | null;
  projection: RunIndexProjection;
};

export function refreshRunIndexBlock(
  projectRoot: string,
  options?: {
    insertIfMissing?: boolean;
    ledgerView?: ValidityLedgerView;
    projection?: RunIndexProjection;
  },
): RunIndexRefreshOutcome {
  // The index projection moves on EVERY write, so the stale-render race
  // is real here: EVERY attempt recomputes from a fresh ledger read
  // (never a caller-supplied projection or ledger view — those predate
  // the carrier read, which is exactly the window a rival's append hides
  // in). The engine renders after reading the carrier, so a rival is
  // either folded into this recompute or caught by the write guard.
  // The supplied projection/ledgerView therefore never reach a RENDER;
  // they only seed the returned projection on the one path that renders
  // nothing (carrier missing → skipped), so a normal refresh computes
  // a fresh projection, revalidated before commit.
  let latestProjection: RunIndexProjection | null = null;
  const outcome = refreshManagedBlock(
    path.join(projectRoot, 'project_index.md'),
    () => {
      latestProjection = computeRunIndexProjection(projectRoot);
      return renderRunIndexBlock(latestProjection);
    },
    RUN_INDEX_BLOCK_SPEC,
    {
      insertIfMissing: options?.insertIfMissing === true,
      missingBlockReason: 'no run-index block (run `nullius index sync` to adopt)',
      insertAt: runIndexInsertOffset,
    },
  );
  return {
    projection: latestProjection
      ?? options?.projection
      ?? computeRunIndexProjection(projectRoot, options?.ledgerView),
    action: outcome.action,
    reason: outcome.reason,
  };
}

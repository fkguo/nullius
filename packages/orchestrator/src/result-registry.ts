import { artifactHref, artifactPath, registryLinks, visibleRegistryMarkers } from './registry-links.js';
import { StateManager } from './state-manager.js';
import { readRunDirectoryInventory, runIdentityIssue, RUN_ROOTS } from './run-directories.js';
import { assertComputationManifestValid } from './computation/manifest.js';
import { assertComputationResultValid } from './computation/result-schema.js';
import { makeRunArtifactUri } from './computation/artifact-refs.js';
import { assertNoSymlinkComponents, escapesBase } from './computation/path-safety.js';
import { checkRetainedInputs, stepOutputNames, verifiedStepOutputs } from './computation/production-evidence.js';
import { toPosixRelative } from './computation/io.js';
import type { ExecutionStatusFile } from './computation/types.js';
import { resolveVerifiedRunArtifact } from './orch-tools/validation-chain-binding.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ULID_PATTERN, withLedgerLock, writeBytesAtomicDurable } from '@nullius/shared';
import { readValidityLedger, validityLedgerPath, type RunValidity, type ValidityLedgerView } from './validity-ledger.js';
import { effectiveCodeIdentity } from './run-origin.js';
import type { RunOriginV1 } from '@nullius/shared';

/** Current-results registry: the project's answer to "what is the current
 *  best result", as a marker-delimited block in project_index.md with the
 *  same contract strength as the proven manuscript registry — result ids
 *  unique, exactly one current row per supersession chain, artifact present
 *  and hash-matched, and the named run stamped and valid in the ledger.
 *
 *  Selection is research judgment (made at milestone convergence); the
 *  machine guards structure and liveness, never picks "best". This module
 *  is the ONE parser/writer for the block — a second implementation
 *  elsewhere would be the dual-parser drift the design forbids.
 */

export const RESULT_REGISTRY_START = '<!-- RESULT_REGISTRY_START -->';
export const RESULT_REGISTRY_END = '<!-- RESULT_REGISTRY_END -->';
const SAFE_RESULT_ID = /^[a-z0-9][a-z0-9._-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RESULT_TABLE_COLUMNS = 6;

export type ResultRegistryRow = {
  result_id: string;
  description: string;
  artifact_target: string | null;
  artifact_sha256: string;
  run_id: string;
  /** Explicit cross-run dependency. The row digest binds the source bytes. */
  source?: { run_id: string; origin_event_id: string };
  effective_commit: string | null;
  /** Directly recorded attempt without a Git revision. Never a reconstructed date. */
  origin_event_id?: string;
  /** Set only on a fresh, full check, never inferred from a Git revision. */
  checked_workspace_inputs?: true;
  has_snapshot: boolean;
  /** The run cell's +untracked marker: the binding is head_plus_untracked
   *  — the tracked tree is exact but untracked files were present, so the
   *  commit alone over-claims what produced the artifact. */
  has_untracked: boolean;
  supersedes: string;
  superseded_by: string;
};

/** Characters that would break the markdown table round-trip: a cell
 *  containing them writes a row the parser could not see again, and a
 *  silently-unseen row makes the acceptance surface state a falsehood
 *  ("no result registered") — the exact silent-false-precision failure the
 *  design forbids. The writer refuses them up front. */
const CELL_BREAKERS = /[|\r\n]/;
const COMMENT_DELIMITERS = /<!--|-->/;

function assertCellSafe(label: string, value: string): void {
  if (CELL_BREAKERS.test(value)) {
    throw new Error(`${label} must not contain '|' or newlines (they would break the registry table round-trip)`);
  }
  // Only the two comment-delimiter substrings can poison the marker
  // locator; a bare '<' or '>' (inequality prose like "χ²/dof < 1") is
  // harmless and stays legal.
  if (COMMENT_DELIMITERS.test(value)) {
    throw new Error(
      `${label} must not contain '<!--' or '-->' — an HTML comment delimiter could smuggle a literal marker `
      + 'into the very file whose markers delimit this registry',
    );
  }
}

export type ResultRegistryIssue = { code: string; message: string; path: string };

export type ResultRegistryState = {
  block_found: boolean;
  rows: ResultRegistryRow[];
  /** Rows with superseded_by === 'none' — the current results. */
  current: ResultRegistryRow[];
  issues: ResultRegistryIssue[];
  /** Ids that appeared more than once — the KEPT twin is untrustworthy too
   *  (which of the two lines the human meant is undecidable), so validation
   *  marks it defective. */
  duplicate_ids: Set<string>;
};

function issue(code: string, message: string): ResultRegistryIssue {
  return { code, message, path: 'project_index.md' };
}

function blockBounds(text: string): { start: number; end: number } | null {
  if (text.split(RESULT_REGISTRY_START).length !== 2) return null;
  if (text.split(RESULT_REGISTRY_END).length !== 2) return null;
  const start = text.indexOf(RESULT_REGISTRY_START) + RESULT_REGISTRY_START.length;
  const end = text.indexOf(RESULT_REGISTRY_END);
  return start < end && visibleRegistryMarkers(text, RESULT_REGISTRY_START, RESULT_REGISTRY_END)
    ? { start, end } : null;
}

/** Parse the "run_id @ shortsha[+snapshot]" current-run cell. When the tail
 *  after the last " @ " is not a commit, the WHOLE cell is the run id —
 *  never silently truncate an exotic id at a separator that happened to
 *  match. */
function parseRunCell(cell: string): Pick<ResultRegistryRow, 'run_id' | 'effective_commit' | 'has_snapshot' | 'has_untracked' | 'source' | 'origin_event_id'> {
  const source = /^(.+) <- (.+) @ ([0-9A-Z]{26})$/.exec(cell.replace(/`/g, '').trim());
  if (source && ULID_PATTERN.test(source[3]!)) {
    return { ...parseRunBinding(source[1]!), source: { run_id: source[2]!, origin_event_id: source[3]! } };
  }
  return parseRunBinding(cell);
}

function parseRunBinding(cell: string) {
  const trimmed = cell.replace(/`/g, '').trim();
  const at = trimmed.lastIndexOf(' @ ');
  if (at < 0) return { run_id: trimmed, effective_commit: null, has_snapshot: false, has_untracked: false };
  let tail = trimmed.slice(at + 3).trim();
  if (tail.startsWith('event:') && ULID_PATTERN.test(tail.slice(6))) {
    return {
      run_id: trimmed.slice(0, at).trim(), effective_commit: null, origin_event_id: tail.slice(6),
      has_snapshot: false, has_untracked: false,
    };
  }
  // Render order is <sha>[+snapshot][+untracked]; strip outermost first.
  const hasUntracked = tail.endsWith('+untracked');
  if (hasUntracked) tail = tail.slice(0, -'+untracked'.length);
  const hasSnapshot = tail.endsWith('+snapshot');
  if (hasSnapshot) tail = tail.slice(0, -'+snapshot'.length);
  if (!/^[0-9a-f]{7,40}$/.test(tail)) {
    return { run_id: trimmed, effective_commit: null, has_snapshot: false, has_untracked: false };
  }
  return { run_id: trimmed.slice(0, at).trim(), effective_commit: tail, has_snapshot: hasSnapshot, has_untracked: hasUntracked };
}

export function parseResultRegistry(projectRoot: string): ResultRegistryState {
  const issues: ResultRegistryIssue[] = [];
  const duplicateIds = new Set<string>();
  const state: ResultRegistryState = { block_found: false, rows: [], current: [], issues, duplicate_ids: duplicateIds };
  const indexPath = path.join(projectRoot, 'project_index.md');
  if (!fs.existsSync(indexPath)) return state;
  const bytes = fs.readFileSync(indexPath);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) issues.push(issue('malformed_result_row', 'project_index.md is not valid UTF-8'));
  const bounds = blockBounds(text);
  if (!bounds) {
    if (text.includes(RESULT_REGISTRY_START) || text.includes(RESULT_REGISTRY_END)) {
      issues.push(issue('malformed_result_row', 'expected one visible result registry block'));
    }
    return state;
  }
  state.block_found = true;
  const block = text.slice(bounds.start, bounds.end);
  const seen = new Set<string>();
  let tableRows = 0;
  for (const line of block.split('\n')) {
    const trimmedLine = line.trim();
    if (!/^ {0,3}\|/.test(line)) {
      // A non-empty, non-comment line inside the block that is not a table
      // row renders as content on GitHub while being invisible here — the
      // written-row-unseen misdiagnosis. Reported, never silently skipped.
      if (trimmedLine.length > 0 && !/^<!--(?:(?!-->).)*-->$/.test(trimmedLine)) {
        issues.push(issue('malformed_result_row', `non-table line inside the registry block: ${trimmedLine.slice(0, 80)}`));
      }
      continue;
    }
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
    if (cells.length !== RESULT_TABLE_COLUMNS) {
      // A pipe-prefixed line inside the block with the wrong cell count is a
      // row the registry cannot see — reported, never silently skipped
      // (silent skipping turned a written row into "no result registered").
      issues.push(issue('malformed_result_row', `table line has ${cells.length} cells, expected ${RESULT_TABLE_COLUMNS}: ${line.trim().slice(0, 80)}`));
      continue;
    }
    // Header conventions have varied. Only the two structural positions
    // can be a header and separator. Never discard a malformed data row.
    tableRows++;
    if (tableRows === 1 && /^(?:Result ID|Result)$/.test(cells[0]!)
      && cells.every(cell => /^[A-Za-z0-9 &-]+$/.test(cell))) continue;
    if (tableRows === 2 && cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    const resultId = cells[0]!.replace(/`/g, '');
    if (!SAFE_RESULT_ID.test(resultId)) {
      issues.push(issue('invalid_result_id', `result id ${JSON.stringify(resultId)} is not a safe id`));
      continue;
    }
    if (seen.has(resultId)) {
      issues.push(issue('duplicate_result_id', `duplicate registry row for ${resultId}`));
      duplicateIds.add(resultId);
      continue;
    }
    seen.add(resultId);
    const links = registryLinks(cells[1]!);
    const target = links?.length === 1 ? artifactPath(links[0]!.href) : null;
    if (!target) issues.push(issue('invalid_result_artifact_target',
      `${resultId} requires one visible project-relative artifact link (at most one link, no traversal or fragment)`));
    const runCell = parseRunCell(cells[3]!);
    state.rows.push({
      result_id: resultId,
      description: cells[1]!,
      artifact_target: target,
      artifact_sha256: cells[2]!.replace(/`/g, ''),
      ...runCell,
      supersedes: cells[4]!.replace(/`/g, '') || 'none',
      superseded_by: cells[5]!.replace(/`/g, '') || 'none',
    });
  }
  state.current = state.rows.filter(row => row.superseded_by === 'none');
  return state;
}

/** Chain-shape validation, mirroring the report registry's head/acyclicity
 *  checks: every supersession component must be one acyclic chain with
 *  exactly one head (superseded_by = none). A hand-edited cycle otherwise
 *  validates with zero issues, zero current rows, and the surface saying
 *  "no result registered" — a misdiagnosis. */
export function checkChains(rows: ResultRegistryRow[], issues: ResultRegistryIssue[], defective?: Set<string>): void {
  const byId = new Map(rows.map(row => [row.result_id, row]));
  // Cycle detection runs on the FORWARD `supersedes` pointers alone — the
  // reverse column can be incomplete on a hand-edited registry, and a cycle
  // whose reverse links are broken must still be a cycle, not a clean head.
  const cyclicIds = new Set<string>();
  const walkState = new Map<string, 'walking' | 'done'>();
  for (const start of rows) {
    if (walkState.has(start.result_id)) continue;
    const trail: string[] = [];
    let cursor: ResultRegistryRow | undefined = start;
    while (cursor) {
      const state = walkState.get(cursor.result_id);
      if (state === 'done') {
        // A LATER walker whose chain reaches an already-processed cyclic
        // node is a prefix over that cycle too — first-walker-only marking
        // would let it render as a clean head over a cyclic lineage.
        // Transitive: reaching a cyclic node OR any node already marked
        // defective taints the whole trail — p → e → cycle must not leave
        // p looking like a clean head just because e absorbed the mark
        // first.
        if (cyclicIds.has(cursor.result_id) || defective?.has(cursor.result_id)) {
          for (const id of trail) defective?.add(id);
        }
        break;
      }
      if (state === 'walking') {
        // Everything from the first occurrence of cursor in the trail on is
        // the cycle proper; the PREFIX that walked into it is defective too
        // (carried stage-2 hook) — a clean-looking head chained onto a
        // cyclic lineage must not render as a trustworthy current result.
        const cycleStart = trail.indexOf(cursor.result_id);
        for (const id of trail.slice(cycleStart)) cyclicIds.add(id);
        for (const id of trail.slice(0, cycleStart)) defective?.add(id);
        break;
      }
      walkState.set(cursor.result_id, 'walking');
      trail.push(cursor.result_id);
      cursor = cursor.supersedes !== 'none' ? byId.get(cursor.supersedes) : undefined;
    }
    for (const id of trail) walkState.set(id, 'done');
  }
  if (cyclicIds.size > 0) {
    issues.push(issue('cyclic_result_supersession', `supersession cycle through ${[...cyclicIds].sort().join(', ')}`));
    for (const id of cyclicIds) defective?.add(id);
  }
  // Head uniqueness per UNDIRECTED component of the supersedes relation:
  // exactly one row with superseded_by = none. Undirected union survives
  // broken reverse columns.
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cursor = id;
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)!;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  for (const row of rows) parent.set(row.result_id, row.result_id);
  for (const row of rows) {
    if (row.supersedes !== 'none' && byId.has(row.supersedes)) {
      parent.set(find(row.result_id), find(row.supersedes));
    }
    if (row.superseded_by !== 'none' && byId.has(row.superseded_by)) {
      parent.set(find(row.result_id), find(row.superseded_by));
    }
  }
  const components = new Map<string, string[]>();
  for (const row of rows) {
    const root = find(row.result_id);
    const bucket = components.get(root) ?? [];
    bucket.push(row.result_id);
    components.set(root, bucket);
  }
  for (const component of components.values()) {
    if (component.some(id => cyclicIds.has(id))) continue;
    const heads = component.filter(id => byId.get(id)!.superseded_by === 'none');
    if (heads.length !== 1) {
      issues.push(issue('result_chain_head_not_unique', `chain ${component.sort().join(' → ')} has ${heads.length} current head(s); exactly one expected`));
      for (const id of component) defective?.add(id);
    }
  }
}

/** Resolve an artifact target with the SAME containment strength as the
 *  report registry's resolver: project-relative, no traversal, no symlink
 *  component or leaf anywhere between root and file, and realpath contained
 *  in the project. A symlink would let a registry row hash — and claim
 *  "present and SHA-256-matched" for — mutable content physically outside
 *  the project. Shared by the validator AND the writer (one rule, no
 *  writer/validator asymmetry). */
export function resolveResultArtifact(
  projectRoot: string,
  resultId: string,
  target: string | null,
  issues: ResultRegistryIssue[],
): string | null {
  if (!target) {
    issues.push(issue('result_artifact_link_missing', `${resultId} has no artifact Markdown link`));
    return null;
  }
  if (target.startsWith('/') || target.includes('\\') || /^[a-z]+:/i.test(target)) {
    issues.push(issue('invalid_result_artifact_target', `${resultId} must use a project-relative link`));
    return null;
  }
  const relative = target;
  const parts = relative.split('/').filter(part => part.length > 0);
  if (parts.includes('..')) {
    issues.push(issue('invalid_result_artifact_target', `${resultId} target cannot contain parent traversal`));
    return null;
  }
  const rootReal = fs.existsSync(projectRoot) ? fs.realpathSync.native(projectRoot) : projectRoot;
  let cursor = rootReal;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) {
      issues.push(issue('result_artifact_missing', `${resultId} artifact ${relative} does not exist`));
      return null;
    }
    if (fs.lstatSync(cursor).isSymbolicLink()) {
      issues.push(issue('invalid_result_artifact_target', `${resultId} target passes through a symlink (${part}); artifacts must be regular files inside the project`));
      return null;
    }
  }
  if (!fs.statSync(cursor).isFile()) {
    issues.push(issue('result_artifact_missing', `${resultId} artifact ${relative} is not a regular file`));
    return null;
  }
  const real = fs.realpathSync.native(cursor);
  if (real !== cursor && !real.startsWith(rootReal + path.sep)) {
    issues.push(issue('result_artifact_escapes_project', `${resultId} artifact escapes the project root`));
    return null;
  }
  return real;
}

/** Only a directly recorded attempt can replace the Git cell with an event.
 * A later timestamp alignment, even to a plausible commit, is not a capture. */
function directEvent(run: RunValidity): string | undefined {
  return !run.backfilled && run.origin?.binding_quality === 'unbound' ? run.origin.event_id : undefined;
}

type ResultAttribution = Pick<ResultRegistryRow, 'checked_workspace_inputs' | 'result_id' | 'run_id' | 'source' | 'artifact_target' | 'artifact_sha256' | 'superseded_by'>;
type Inventory = ReturnType<typeof readRunDirectoryInventory>;

function artifactOwner(target: string | null): { runId: string; directory: string } | null {
  if (!target) return null;
  const normalized = path.posix.normalize(target);
  for (const root of RUN_ROOTS) {
    const prefix = root.split(path.sep).join('/') + '/';
    if (!normalized.startsWith(prefix)) continue;
    const [id, ...rest] = normalized.slice(prefix.length).split('/');
    if (id && rest.length) return { runId: id, directory: prefix + id };
  }
  return null;
}

/** No file reads. The index can check both identities without rehashing
 *  every artifact on each stamp. The full validator also checks real paths. */
export function resultSourceIssue(
  row: ResultAttribution,
  ledger: ValidityLedgerView,
  inventory: Inventory,
): ResultRegistryIssue | null {
  const id = row.result_id;
  const identity = runIdentityIssue(inventory, row.run_id);
  if (identity) return issue('result_run_ambiguous', `${id}: ${identity.code}: ${identity.message}`);
  const owner = artifactOwner(row.artifact_target);
  if (!owner || owner.runId === row.run_id) {
    return row.source ? issue('result_source_mismatch', `${id} names a source for a file outside that run`) : null;
  }
  if (row.source?.run_id !== owner.runId) {
    return issue('result_source_mismatch',
      `${id} names run ${row.run_id} but the artifact belongs to ${owner.runId}; declare --source ${owner.runId}@<sha256>`);
  }
  const sourceIssue = runIdentityIssue(inventory, owner.runId);
  if (sourceIssue) return issue('result_source_ambiguous', `${id} source: ${sourceIssue.code}: ${sourceIssue.message}`);
  const source = ledger.runs.get(owner.runId);
  if (!source?.stamped || !source.origin || source.no_authoritative_identity || source.conflicting_stamps
    || source.attempts.chain_defect || source.attempts.conflicting_attempts || (!effectiveCodeIdentity(source.origin) && !directEvent(source))
    || source.origin.event_id !== row.source.origin_event_id
    || !inventory.runs.some(run => run.relative_path.split(path.sep).join('/') === owner.directory)) {
    return issue('result_source_unbound', `${id} source ${owner.runId} has no matching, unambiguous origin for the declared attempt`);
  }
  if (row.superseded_by === 'none' && (source.validity !== 'active' || source.attempts.latest_failed)) {
    return issue('result_source_not_active', `${id} source ${owner.runId} is ${source.attempts.latest_failed ? 'resultless' : source.validity}`);
  }
  return null;
}

/** A workspace can be relocated anywhere in the run. Walk only the file's
 *  ancestors. A residual manifest or execution status still identifies the
 *  workspace when the terminal receipt is missing. */
function hasWorkspaceMarker(root: string, file: string): boolean {
  for (let dir = path.dirname(file); !escapesBase(path.relative(root, dir)); dir = path.dirname(dir)) {
    if (fs.lstatSync(path.join(dir, 'execution_status.json'), { throwIfNoEntry: false })) return true;
    const manifest = path.join(dir, 'manifest.json');
    const info = fs.lstatSync(manifest, { throwIfNoEntry: false });
    if (info) {
      if (!info.isFile()) throw new Error('unsafe manifest path');
      const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (data?.entry_point && Array.isArray(data.steps)) return true;
    }
    if (dir === root) break;
  }
  return false;
}

// Receipts can be lost together. The independent execution ledger records
// the workspace even for a relocated project or a nonstandard manifest.
// Parse it lazily, once per registry read, only if terminal evidence is absent.
function executionWorkspaces(projectRoot: string) {
  let byRun: Map<string, Set<string>> | undefined;
  return (runId: string, directory: string, relative: string): boolean => {
    if (!byRun) {
      const ledger = new StateManager(projectRoot).ledgerPath;
      const paths = new Map<string, Set<string>>();
      const lines = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n') : [];
      for (const line of lines) {
        if (!line.includes('execution_status')) continue;
        const event = JSON.parse(line);
        const status = event?.details?.execution_status;
        if (!['execution_completed', 'execution_failed'].includes(event?.event_type) || typeof status !== 'string') continue;
        const workspaces = paths.get(event.run_id) ?? new Set<string>();
        workspaces.add(status.split(path.sep).join('/'));
        paths.set(event.run_id, workspaces);
      }
      byRun = paths;
    }
    for (const status of byRun.get(runId) ?? []) {
      const prefix = '/' + directory + '/';
      const start = ('/' + status).lastIndexOf(prefix);
      if (start < 0) continue;
      const workspace = path.posix.dirname(('/' + status).slice(start + prefix.length));
      if (!escapesBase(path.posix.relative(workspace, relative))) return true;
    }
    return false;
  };
}

/** Check the recorded production evidence for this file without re-executing
 *  the computation or requiring the original runtime on the reading machine. */
function checkResultProduction(
  projectRoot: string,
  row: ResultAttribution,
  file: string,
  ledger: ValidityLedgerView,
  executed = executionWorkspaces(projectRoot),
): ResultRegistryIssue | null {
  try {
    const root = fs.realpathSync.native(projectRoot);
    const actual = toPosixRelative(root, file);
    const owner = artifactOwner(actual);
    if (actual !== path.posix.normalize(row.artifact_target!)) {
      return issue('invalid_result_artifact_target', `${row.result_id} must name the canonical artifact path ${actual}`);
    }
    if (!owner) {
      if (hasWorkspaceMarker(root, file)) throw new Error('unbound workspace outside a stamped run directory');
      return null;
    }
    const runDir = path.join(root, owner.directory);
    const relative = toPosixRelative(runDir, file);
    if (relative.startsWith('attempts/')) throw new Error('archived attempts cannot supply a current result');
    const terminalPath = path.join(runDir, 'artifacts/computation_result_v1.json');
    assertNoSymlinkComponents(runDir, terminalPath, 'terminal receipt');
    const terminal = fs.lstatSync(terminalPath, { throwIfNoEntry: false });
    if (!terminal) {
      if (hasWorkspaceMarker(runDir, file) || executed(owner.runId, owner.directory, relative)) {
        throw new Error('missing terminal receipt');
      }
      return null;
    }
    if (!terminal.isFile()) throw new Error('invalid terminal receipt');
    const result = assertComputationResultValid(JSON.parse(fs.readFileSync(terminalPath, 'utf8')));
    if (result.run_id !== owner.runId) throw new Error('terminal receipt run mismatch');
    const config = resolveVerifiedRunArtifact(runDir, owner.runId, result.manifest_ref, 'manifest');
    const workspace = path.dirname(config.filePath);
    const outputUri = makeRunArtifactUri(owner.runId, relative);
    const outputs = result.produced_artifact_refs.filter(ref => ref.uri === outputUri);
    if (escapesBase(path.relative(workspace, file)) && !outputs.length && !hasWorkspaceMarker(runDir, file)) return null;
    if (outputs.length !== 1 || outputs[0]!.kind !== 'structured_result' || outputs[0]!.sha256 !== row.artifact_sha256
      || outputs[0]!.size_bytes !== fs.statSync(file).size) {
      throw new Error('no unique terminal output reference with this path and SHA-256');
    }
    const statuses = result.produced_artifact_refs.filter(ref => ref.kind === 'execution_status');
    if (statuses.length !== 1) throw new Error('missing or ambiguous execution status');
    const receipt = resolveVerifiedRunArtifact(runDir, owner.runId, statuses[0]!, 'execution status');
    const status = JSON.parse(receipt.bytes.toString('utf8')) as ExecutionStatusFile;
    if (receipt.filePath !== path.join(workspace, 'execution_status.json') || status.schema_version !== 1
      || status.run_id !== owner.runId || !status.origin_event_id || status.origin_event_id !== ledger.runs.get(owner.runId)?.origin?.event_id
      || status.status !== result.execution_status || status.started_at !== result.started_at || status.completed_at !== result.finished_at
      || status.manifest_path !== toPosixRelative(runDir, config.filePath) || status.manifest_sha256 !== result.manifest_ref.sha256) {
      throw new Error('execution status does not match the run, launch attempt, terminal receipt or manifest');
    }
    const manifest = assertComputationManifestValid(JSON.parse(config.bytes.toString('utf8')));
    const declarations = manifest.steps.filter(step =>
      stepOutputNames(manifest, step).some(output => path.resolve(workspace, output) === file));
    const steps = status.steps.filter(step => step.id === declarations[0]?.id);
    const step = steps[0];
    if (declarations.length !== 1 || steps.length !== 1 || !step || step.script !== declarations[0]!.script?.trim()
      || step.tool !== declarations[0]!.tool) throw new Error('no unique producing step declared in the manifest');
    const postPath = path.join(workspace, step.post_snapshot_path);
    const postUri = makeRunArtifactUri(owner.runId, toPosixRelative(runDir, postPath));
    const snapshots = result.produced_artifact_refs.filter(ref => ref.uri === postUri);
    if (snapshots.length !== 1 || snapshots[0]!.kind !== 'execution_log' || snapshots[0]!.sha256 !== step.post_snapshot_sha256) {
      throw new Error(`step ${step.id} post-exit snapshot conflicts with its terminal reference`);
    }
    const preUri = makeRunArtifactUri(owner.runId, toPosixRelative(runDir, path.join(workspace, step.pre_snapshot_path)));
    const pre = result.produced_artifact_refs.filter(ref => ref.uri === preUri);
    if (pre.length !== 1 || pre[0]!.kind !== 'execution_log' || pre[0]!.sha256 !== step.pre_snapshot_sha256) {
      throw new Error(`step ${step.id} pre-spawn snapshot conflicts with its terminal reference`);
    }
    checkRetainedInputs(runDir, manifest, step, status);
    const verified = verifiedStepOutputs(workspace, step, status.manifest_sha256);
    if (verified.filter(ref => ref.relative_path === toPosixRelative(workspace, file) && ref.sha256 === row.artifact_sha256).length !== 1) {
      throw new Error(`step ${step.id} lacks a matching completed post-exit output snapshot`);
    }
    row.checked_workspace_inputs = true;
  } catch (error) {
    return issue('result_production_mismatch', `${row.result_id}: production evidence invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  return null;
}

/** Full validation: structure + artifact hashes + chain shape + run
 *  liveness against the validity ledger. Every row is checked — a
 *  historical (superseded) row still needs its stamp and honest fields;
 *  only the ACTIVE-validity requirement is specific to current rows (a
 *  superseded row's run is legitimately superseded/void in the ledger).
 *  `defective_result_ids` lets renderers mark rows instead of presenting a
 *  defective row as a clean current result. */
/** The NO-IO subset of the current-row defect rules: everything a
 *  renderer can decide from the parsed row plus the ledger view alone —
 *  run missing/unstamped/not-active/resultless head, chain and identity
 *  defects, inexact binding, and the row↔stamp fidelity comparisons
 *  (commit prefix, +snapshot / +untracked markers). Deliberately NOT the
 *  artifact checks (existence, SHA-256): those cost file IO the ungated
 *  render hooks must never pay. One definition consumed by the run-index
 *  star; the validator states the SAME conditions as granular issue codes
 *  for repair guidance, and the parity control in the run-index suite
 *  keeps the two from drifting. `known` is the ledger entry for
 *  row.run_id (undefined when the ledger has none). */
export function currentRowLedgerDefective(
  row: Pick<ResultRegistryRow, 'effective_commit' | 'origin_event_id' | 'has_snapshot' | 'has_untracked' | 'artifact_sha256' | 'artifact_target'>,
  known: RunValidity | undefined,
): boolean {
  // A malformed SHA-256 cell is a zero-IO row defect (format only; the
  // content comparison stays with the validator's artifact read).
  if (!row.artifact_target || !/^[0-9a-f]{64}$/.test(row.artifact_sha256)) return true;
  if (!known || !known.stamped) return true;
  if (known.validity !== 'active') return true;
  if (known.no_authoritative_identity || known.conflicting_stamps) return true;
  if (known.attempts.chain_defect || known.attempts.conflicting_attempts) return true;
  if (known.attempts.latest_failed) return true;
  const effective = known.origin ? effectiveCodeIdentity(known.origin as RunOriginV1) : null;
  if (!effective) return !row.origin_event_id || row.origin_event_id !== directEvent(known)
    || row.effective_commit !== null || row.has_snapshot || row.has_untracked;
  if (row.origin_event_id) return true;
  if (row.effective_commit === null) return true;
  if (!effective.startsWith(row.effective_commit)) return true;
  const originRecord = known.origin as unknown as Record<string, unknown> | null;
  const stampHasSnapshot = typeof originRecord?.snapshot_commit === 'string';
  if (row.has_snapshot !== stampHasSnapshot) return true;
  const stampHasUntracked = originRecord?.binding_quality === 'head_plus_untracked';
  if (row.has_untracked !== stampHasUntracked) return true;
  return false;
}

export function validateResultRegistry(
  projectRoot: string,
  ledgerView?: ValidityLedgerView,
): ResultRegistryState & { defective_result_ids: Set<string> } {
  const state = parseResultRegistry(projectRoot);
  const defective = new Set<string>();
  const out = Object.assign(state, { defective_result_ids: defective });
  if (!state.block_found) return out;
  const executed = executionWorkspaces(projectRoot);
  const issuesBefore = (): number => state.issues.length;
  const markIfGrew = (row: ResultRegistryRow, before: number): void => {
    if (state.issues.length > before) defective.add(row.result_id);
  };
  const inventory = readRunDirectoryInventory(projectRoot);
  const byId = new Map(state.rows.map(row => [row.result_id, row]));
  const ledger = ledgerView ?? readValidityLedger(projectRoot);
  for (const id of state.duplicate_ids) defective.add(id);
  checkChains(state.rows, state.issues, defective);
  for (const row of state.rows) {
    const before = issuesBefore();
    const sourceIssue = resultSourceIssue(row, ledger, inventory);
    if (sourceIssue) state.issues.push(sourceIssue);
    if (!SHA256_HEX.test(row.artifact_sha256)) {
      state.issues.push(issue('invalid_result_sha256', `${row.result_id} SHA-256 cell is not a 64-hex digest`));
    } else {
      const artifactPath = resolveResultArtifact(projectRoot, row.result_id, row.artifact_target, state.issues);
      if (artifactPath) {
        const digest = createHash('sha256').update(fs.readFileSync(artifactPath)).digest('hex');
        const productionIssue = checkResultProduction(projectRoot, row, artifactPath, ledger, executed);
        if (productionIssue) state.issues.push(productionIssue);
        if (digest !== row.artifact_sha256) {
          state.issues.push(issue('result_artifact_mutated', `${row.result_id} artifact no longer matches its registered SHA-256`));
        }
      }
    }
    // Both direction columns must agree, like the report registry.
    if (row.supersedes !== 'none') {
      const older = byId.get(row.supersedes);
      if (!older || older.superseded_by !== row.result_id) {
        state.issues.push(issue('broken_result_supersession', `${row.result_id} and ${row.supersedes} do not record both relation directions`));
      }
    }
    if (row.superseded_by !== 'none' && (!byId.get(row.superseded_by) || byId.get(row.superseded_by)!.supersedes !== row.result_id)) {
      state.issues.push(issue('broken_result_supersession', `${row.result_id} and ${row.superseded_by} do not record both relation directions`));
    }
    // Run liveness: EVERY row needs its stamp; current rows additionally
    // need an active, unquarantined run and the recorded attempt identity.
    const known = ledger.runs.get(row.run_id);
    if (!known || !known.stamped) {
      state.issues.push(issue('result_run_unstamped', `${row.result_id} names run ${row.run_id}, which carries no origin stamp`));
    } else {
      if (known.no_authoritative_identity) {
        state.issues.push(issue('result_run_no_identity', `${row.result_id} names run ${row.run_id}, which is quarantined by a ledger-integrity defect`));
      }
      if (known.conflicting_stamps) {
        state.issues.push(issue('result_run_conflicting_stamps', `${row.result_id} names run ${row.run_id}, which carries CONFLICTING origin stamps`));
      }
      // Attempt-chain health is validity truth the WRITE path already
      // refuses on; the read side must keep saying it after registration
      // too, or a row registered clean would keep rendering as a clean
      // current result after a union merge lands a defective closure or a
      // record-only booking marks the head attempt resultless.
      if (known.attempts.chain_defect || known.attempts.conflicting_attempts) {
        state.issues.push(issue('result_run_attempt_chain_defect', `${row.result_id} names run ${row.run_id}, whose attempt chain carries ${known.attempts.conflicting_attempts ? 'CONFLICTING attempt closures' : 'a chain defect'}`));
      }
      if (row.superseded_by === 'none' && known.attempts.latest_failed) {
        state.issues.push(issue('result_run_latest_attempt_failed', `${row.result_id} names run ${row.run_id}, whose latest attempt is closed as resultless — a current result must come from a delivering attempt`));
      }
      const effective = known.origin ? effectiveCodeIdentity(known.origin as RunOriginV1) : null;
      if (row.superseded_by === 'none') {
        if (known.validity !== 'active') {
          state.issues.push(issue('result_run_not_active', `${row.result_id} names run ${row.run_id}, whose ledger state is ${known.validity}`));
        }
        if (!effective && !directEvent(known)) {
          state.issues.push(issue('result_run_not_exact', `${row.result_id} has no directly recorded origin for ${row.run_id}`));
        }
        if (effective && row.effective_commit === null) {
          state.issues.push(issue('result_row_commit_missing', `${row.result_id}'s current-run cell records no code identity ("run_id @ sha" expected)`));
        }
      }
      if ((row.origin_event_id || directEvent(known)) && row.origin_event_id !== directEvent(known)) {
        state.issues.push(issue('result_run_event_mismatch', `${row.result_id} must reference the recorded origin event for ${row.run_id}`));
      }
      if (row.effective_commit && effective && !effective.startsWith(row.effective_commit)) {
        state.issues.push(issue('result_run_commit_mismatch', `${row.result_id} records commit ${row.effective_commit} but the run's stamp says ${effective.slice(0, 12)}`));
      }
      // Snapshot-marker fidelity (carried stage-2 hook): the row's +snapshot
      // marker must agree with the stamp — a hand-dropped marker renders a
      // dirty-snapshot identity as plain HEAD, a spurious one claims a
      // snapshot that never existed. Either direction is the D4 conflation.
      const stampHasSnapshot = typeof (known.origin as unknown as Record<string, unknown> | null)?.snapshot_commit === 'string';
      if (row.effective_commit !== null && row.has_snapshot !== stampHasSnapshot) {
        state.issues.push(issue(
          'result_row_snapshot_marker_mismatch',
          `${row.result_id}'s run cell ${row.has_snapshot ? 'carries' : 'lacks'} the +snapshot marker but the stamp ${stampHasSnapshot ? 'records a snapshot commit' : 'records none'}`,
        ));
      }
      // Same fidelity rule for the +untracked qualifier: dropping it
      // renders a head_plus_untracked binding as a fully exact identity —
      // the exact over-claim the marker exists to prevent.
      const stampHasUntracked = (known.origin as unknown as Record<string, unknown> | null)?.binding_quality === 'head_plus_untracked';
      if (row.effective_commit !== null && row.has_untracked !== stampHasUntracked) {
        state.issues.push(issue(
          'result_row_untracked_marker_mismatch',
          `${row.result_id}'s run cell ${row.has_untracked ? 'carries' : 'lacks'} the +untracked marker but the stamp's binding is ${String((known.origin as unknown as Record<string, unknown> | null)?.binding_quality ?? 'unknown')}`,
        ));
      }
    }
    markIfGrew(row, before);
  }
  return out;
}

type ResultSelection = {
  resultId: string;
  runId: string;
  artifactRelPath: string;
  /** Cross-run declaration in the form <source-id>@<full-sha256>. */
  source?: string;
  description?: string;
  supersedes?: string;
};

/** Write/update one registry row and maintain both direction columns.
 *  Hand edits stay legal — this writer just makes the common flow one
 *  command. The block must already exist (scaffolded, or added by hand). */
export function setCurrentResult(
  projectRoot: string,
  input: ResultSelection,
): { row: ResultRegistryRow } {
  const indexPath = path.join(projectRoot, 'project_index.md');
  if (!fs.existsSync(indexPath)) throw new Error('project_index.md not found; run nullius init first');
  return withLedgerLock(indexPath, 'Confirm carrier writers have stopped and inspect the carrier before repairing its lock.', () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { return setCurrentResultLocked(projectRoot, input); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'concurrent registry input edit') throw error;
      }
    }
    throw new Error('concurrent registry input edits kept landing; no stale row was written, retry the command');
  });
}

function setCurrentResultLocked(
  projectRoot: string,
  input: ResultSelection,
): { row: ResultRegistryRow } {
  if (!SAFE_RESULT_ID.test(input.resultId)) {
    throw new Error(`result id ${JSON.stringify(input.resultId)} must match ${SAFE_RESULT_ID}`);
  }
  // Round-trip safety first: refuse any field a markdown cell cannot carry,
  // instead of writing a row the parser would silently un-see.
  assertCellSafe('run id', input.runId);
  assertCellSafe('artifact path', input.artifactRelPath);
  if (input.description !== undefined) assertCellSafe('description', input.description);
  if (input.runId.includes('`')) {
    throw new Error('run id must not contain backticks (the registry cell is backtick-wrapped)');
  }
  // A redundant ./ or // in a CLI filename has no URI semantics.
  if (!path.posix.isAbsolute(input.artifactRelPath) && !input.artifactRelPath.split('/').includes('..')) {
    input = { ...input, artifactRelPath: path.posix.normalize(input.artifactRelPath) };
  }
  const href = artifactHref(input.artifactRelPath);
  if (artifactPath(href) !== input.artifactRelPath) {
    throw new Error('artifact must be a project-relative path without empty components or parent traversal');
  }
  const indexPath = path.join(projectRoot, 'project_index.md');
  if (!fs.existsSync(indexPath)) throw new Error('project_index.md not found; run nullius init first');
  const originalBytes = fs.readFileSync(indexPath);
  const text = originalBytes.toString('utf-8');
  if (!Buffer.from(text, 'utf-8').equals(originalBytes)) {
    throw new Error('project_index.md is not valid UTF-8; repair by hand before selecting a result');
  }
  const mode = fs.statSync(indexPath).mode & 0o7777;
  const bounds = blockBounds(text);
  if (!bounds) {
    throw new Error(
      `project_index.md has no ${RESULT_REGISTRY_START} block; paste the Current results section from the `
      + 'scaffold template once (a plain `nullius init` writes it for a NEW project; refresh never rewrites '
      + 'user-owned project_index.md)',
    );
  }
  // Same containment rule as the validator — no writer/validator asymmetry:
  // a row the validator would flag must not be mintable with exit 0.
  const preflight: ResultRegistryIssue[] = [];
  const artifactAbsolute = resolveResultArtifact(projectRoot, input.resultId, input.artifactRelPath, preflight);
  if (!artifactAbsolute) {
    throw new Error(preflight.map(entry => entry.message).join('; ') || `artifact ${input.artifactRelPath} is not registrable`);
  }
  if (fs.realpathSync.native(artifactAbsolute) === fs.realpathSync.native(indexPath)) {
    throw new Error('project_index.md cannot register itself as a result');
  }
  const digest = createHash('sha256').update(fs.readFileSync(artifactAbsolute)).digest('hex');
  const ledgerBytes = fs.existsSync(validityLedgerPath(projectRoot)) ? fs.readFileSync(validityLedgerPath(projectRoot)) : Buffer.alloc(0);
  const ledger = readValidityLedger(projectRoot);
  const known = ledger.runs.get(input.runId);
  if (!known || !known.stamped) {
    throw new Error(`run ${input.runId} carries no origin stamp; run \`nullius trace stamp\` first`);
  }
  if (known.validity !== 'active') {
    throw new Error(`run ${input.runId} is ${known.validity} in the validity ledger; a current result must name an active run`);
  }
  if (known.no_authoritative_identity) {
    throw new Error(`run ${input.runId} is quarantined by a ledger-integrity defect; repair the ledger first`);
  }
  if (known.conflicting_stamps) {
    throw new Error(`run ${input.runId} carries CONFLICTING origin stamps; repair the ledger before registering results on it`);
  }
  if (known.attempts.chain_defect || known.attempts.conflicting_attempts) {
    throw new Error(
      `run ${input.runId}'s attempt chain is defective (gap, forged ordinal, or divergent concurrent retries); `
      + 'repair the ledger before registering results on it — a defective chain cannot say which code produced the artifact',
    );
  }
  if (known.attempts.latest_failed) {
    throw new Error(
      `run ${input.runId}'s latest attempt is CLOSED as resultless (${known.attempts.closures.at(-1)?.previous_outcome ?? 'failed'}); `
      + 'a current result must come from a delivering attempt — retry first, or register a different run',
    );
  }
  const effective = known.origin ? effectiveCodeIdentity(known.origin as RunOriginV1) : null;
  const event = directEvent(known);
  if (!effective && !event) {
    throw new Error(`run ${input.runId} has no exact code identity or direct origin event; a retrospective estimate cannot identify the producing attempt`);
  }
  const originRecord = known.origin as unknown as Record<string, unknown> | null;
  const snapshotMarker = originRecord && typeof originRecord.snapshot_commit === 'string' ? '+snapshot' : '';
  // head_plus_untracked has an exact TRACKED identity but untracked files
  // were present at capture — the sha alone would over-claim, so the cell
  // carries the qualifier and the read side keeps it honest.
  const untrackedMarker = originRecord?.binding_quality === 'head_plus_untracked' ? '+untracked' : '';
  let source: ResultRegistryRow['source'];
  if (input.source !== undefined) {
    assertCellSafe('source', input.source);
    const separator = input.source.lastIndexOf('@');
    if (separator <= 0 || input.source.slice(separator + 1) !== digest) {
      throw new Error('--source requires <run-id>@<sha256> matching the file SHA-256');
    }
    const id = input.source.slice(0, separator);
    const origin = ledger.runs.get(id)?.origin;
    if (!origin) throw new Error(`source run ${id} carries no origin stamp`);
    source = { run_id: id, origin_event_id: origin.event_id };
  }
  const binding = effective ? `${effective.slice(0, 12)}${snapshotMarker}${untrackedMarker}` : `event:${event}`;
  const runCell = `${input.runId} @ ${binding}`
    + (source ? ` <- ${source.run_id} @ ${source.origin_event_id}` : '');
  const attribution: ResultAttribution = {
    result_id: input.resultId, run_id: input.runId, artifact_target: input.artifactRelPath,
    artifact_sha256: digest, superseded_by: 'none', ...(source ? { source } : {}),
  };
  const validateAttribution = (): void => {
    const ids = new Set([input.runId]);
    if (source) ids.add(source.run_id);
    const defect = resultSourceIssue(attribution, ledger, readRunDirectoryInventory(projectRoot, ids))
      ?? checkResultProduction(projectRoot, attribution, artifactAbsolute, ledger);
    if (defect) throw new Error(defect.message);
  };
  validateAttribution();

  const state = parseResultRegistry(projectRoot);
  if (state.duplicate_ids.size > 0) {
    throw new Error(
      `result registry has duplicate IDs: ${Array.from(state.duplicate_ids).sort().join(', ')}; `
      + 'resolve the ambiguous rows by hand before registering a result; no row was written',
    );
  }
  // Preserve interspersed human text (reported separately by validation).
  // Never guess which row to change if a link or result id is unreadable.
  const invalidRows = state.issues.filter(entry => entry.code !== 'malformed_result_row');
  if (invalidRows.length) throw new Error(invalidRows.map(entry => entry.message).join('; '));
  const existing = state.rows.find(row => row.result_id === input.resultId);
  // Chain protection at the writer (the validator would catch all of these
  // later, but a one-command flow must not mint a defective row with exit 0):
  if (existing && existing.superseded_by !== 'none') {
    throw new Error(
      `${input.resultId} is already superseded by ${existing.superseded_by}; register the new value as a `
      + 'NEW result id superseding that head instead of re-currenting a superseded row',
    );
  }
  // Reparenting protection: an existing row that already supersedes A must
  // not be re-pointed at C — A's reverse link would silently orphan.
  if (
    existing && input.supersedes !== undefined
    && existing.supersedes !== 'none' && input.supersedes !== existing.supersedes
  ) {
    throw new Error(
      `${input.resultId} already supersedes ${existing.supersedes}; reparenting it to ${input.supersedes} `
      + `would orphan ${existing.supersedes}'s reverse link — register a new result id instead`,
    );
  }
  const supersedes = input.supersedes ?? existing?.supersedes ?? 'none';
  if (supersedes === input.resultId) {
    throw new Error('a result cannot supersede itself');
  }
  if (supersedes !== 'none') {
    const older = state.rows.find(row => row.result_id === supersedes);
    if (!older) {
      throw new Error(`--supersedes names ${supersedes}, which is not a registered result id`);
    }
    if (older.superseded_by !== 'none' && older.superseded_by !== input.resultId) {
      throw new Error(
        `${supersedes} is already superseded by ${older.superseded_by}; supersede the chain head instead`,
      );
    }
  }
  const original = input.description ?? existing?.description;
  let description = `[${input.resultId}](${href})`;
  if (original !== undefined) {
    const links = registryLinks(original);
    if (!links || links.length > 1) {
      throw new Error('--description must contain at most one Markdown link, explicit and visible');
    }
    const link = links[0];
    if (!link) {
      description = `${original} — [artifact](${href})`;
    } else {
      if (input.description !== undefined && artifactPath(link.href) !== input.artifactRelPath) {
        throw new Error('the description link must name the hashed artifact');
      }
      // Rewrite just the parsed destination, never link-shaped code in the
      // preceding prose. A carried description can move to a new artifact.
      const label = original.slice(link.start, link.labelEnd);
      description = original.slice(0, link.start) + `${label}](${href})` + original.slice(link.end);
    }
    assertCellSafe('description', description);
  }
  const newLine = `| \`${input.resultId}\` | ${description} | \`${digest}\` | \`${runCell}\` | \`${supersedes}\` | \`none\` |`;
  // Airtight round-trip: the exact line about to be written must re-parse to
  // the row we intend. Any field-level guard this writer missed surfaces
  // HERE as a refusal instead of an exit-0 row the registry cannot read.
  {
    const cells = newLine.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
    const reparsedRun = cells.length === RESULT_TABLE_COLUMNS ? parseRunCell(cells[3]!) : null;
    const links = cells.length === RESULT_TABLE_COLUMNS ? registryLinks(cells[1]!) : null;
    if (
      cells.length !== RESULT_TABLE_COLUMNS
      || cells[0]!.replace(/`/g, '') !== input.resultId
      || !reparsedRun || reparsedRun.run_id !== input.runId
      || reparsedRun.source?.run_id !== source?.run_id || reparsedRun.source?.origin_event_id !== source?.origin_event_id
      || reparsedRun.effective_commit !== (effective?.slice(0, 12) ?? null) || reparsedRun.origin_event_id !== event
      || links?.length !== 1 || links[0]!.href !== href || artifactPath(links[0]!.href) !== input.artifactRelPath
    ) {
      throw new Error('internal refusal: the registry line would not round-trip; no row was written');
    }
  }

  const block = text.slice(bounds.start, bounds.end);
  const eol = block.includes('\r\n') ? '\r\n' : '\n';
  // Keep each physical line's delimiter: mixed-EOL human content inside the
  // block belongs to its author, even when a registry row needs updating.
  const lines = block.match(/[^\n]*(?:\n|$)/g)?.filter(line => line.length > 0) ?? [];
  let replaced = false;
  const updated = lines.map((physicalLine) => {
    const ending = physicalLine.endsWith('\r\n') ? '\r\n' : physicalLine.endsWith('\n') ? '\n' : '';
    const line = ending ? physicalLine.slice(0, -ending.length) : physicalLine;
    if (!line.trim().startsWith('|')) return physicalLine;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
    if (cells.length !== RESULT_TABLE_COLUMNS) return physicalLine;
    const rowId = cells[0]!.replace(/`/g, '');
    if (rowId === input.resultId) {
      replaced = true;
      return newLine + ending;
    }
    if (rowId === supersedes && supersedes !== 'none') {
      cells[5] = `\`${input.resultId}\``;
      return `| ${cells.join(' | ')} |${ending}`;
    }
    return physicalLine;
  });
  let newBlock = updated.join('');
  if (!replaced) {
    newBlock = `${newBlock}${newBlock.endsWith('\n') ? '' : eol}${newLine}${eol}`;
  }
  // Atomic durable write: this file also carries the manuscript registry —
  // a crash mid-write must not truncate it, and the rename gives concurrent
  // readers a consistent before-or-after view.
  writeBytesAtomicDurable(indexPath, text.slice(0, bounds.start) + newBlock + text.slice(bounds.end), mode, () => {
    if (resolveResultArtifact(projectRoot, input.resultId, input.artifactRelPath, []) !== artifactAbsolute) {
      throw new Error('concurrent registry input edit');
    }
    validateAttribution();
    const sameLedger = fs.readFileSync(validityLedgerPath(projectRoot)).equals(ledgerBytes);
    const sameArtifact = createHash('sha256').update(fs.readFileSync(artifactAbsolute)).digest('hex') === digest;
    if (!sameLedger || !sameArtifact || !fs.readFileSync(indexPath).equals(originalBytes) || (fs.statSync(indexPath).mode & 0o7777) !== mode) {
      throw new Error('concurrent registry input edit');
    }
  });
  return {
    row: {
      ...attribution,
      description,
      effective_commit: effective?.slice(0, 12) ?? null,
      ...(event ? { origin_event_id: event } : {}),
      has_snapshot: snapshotMarker.length > 0,
      has_untracked: untrackedMarker.length > 0,
      supersedes,
    },
  };
}

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MutationProposalV1, SkillProposalV2 } from '@nullius/shared';
import { StateManager } from './state-manager.js';
import { invalidParams, normalizeSignals, withLedgerLock, writeBytesAtomicDurable } from '@nullius/shared';
import { proposalSupport, readExecutionHistory, type ExecutionHistory } from './computation/execution-history.js';
import { writeJsonAtomic } from './computation/io.js';
import { readRunDirFor, resolveEvidencePath } from './run-directories.js';
import type { RunState } from './types.js';

export type ProposalKind = 'repair' | 'skill' | 'optimize' | 'innovate';
export type ProposalDecision = 'accepted_for_later' | 'dismissed' | 'already_captured';

type ProposalDecisionRecord = {
  proposal_kind: ProposalKind;
  proposal_id: string;
  proposal_fingerprint: string;
  proposal_sha256?: string;
  decision: ProposalDecision;
  decided_at: string;
  note: string | null;
  suppress_duplicates: boolean;
};

type ProposalDecisionStore = {
  schema_version: 1;
  decisions: ProposalDecisionRecord[];
};

function storePath(projectRoot: string): string {
  return path.join(projectRoot, '.nullius', 'proposal_decisions_v1.json');
}

function defaultStore(): ProposalDecisionStore {
  return {
    schema_version: 1,
    decisions: [],
  };
}

function hashFingerprint(parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

export function mutationProposalFingerprint(proposal: MutationProposalV1): string {
  return hashFingerprint([
    proposal.mutation_type,
    proposal.gene_id,
    ...normalizeSignals(proposal.signals),
  ]);
}

export function skillProposalFingerprint(proposal: SkillProposalV2): string {
  return hashFingerprint([
    proposal.proposal_type,
    proposal.trigger.pattern_kind ?? '',
    proposal.trigger.workflow_signature ?? '',
    proposal.trigger.signal_pattern ?? '',
    proposal.name,
  ]);
}

function validRecord(item: ProposalDecisionRecord): boolean {
  return !!item && ['repair', 'skill', 'optimize', 'innovate'].includes(item.proposal_kind)
    && typeof item.proposal_id === 'string' && !!item.proposal_id.trim()
    && typeof item.proposal_fingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.proposal_fingerprint)
    && (item.proposal_sha256 === undefined || typeof item.proposal_sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.proposal_sha256))
    && ['accepted_for_later', 'dismissed', 'already_captured'].includes(item.decision)
    && typeof item.decided_at === 'string' && Number.isFinite(Date.parse(item.decided_at))
    && (item.note === null || typeof item.note === 'string') && typeof item.suppress_duplicates === 'boolean';
}

export function loadProposalDecisionStore(projectRoot: string): {
  store: ProposalDecisionStore;
  error: Record<string, unknown> | null;
} {
  const file = storePath(projectRoot);
  try {
    resolveEvidencePath(projectRoot, file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
      const ledger = new StateManager(projectRoot).ledgerPath;
      if (fs.existsSync(ledger) && fs.readFileSync(ledger, 'utf8').split('\n').some(line =>
        line.includes('proposal_decision_recorded') && JSON.parse(line).event_type === 'proposal_decision_recorded')) {
        throw new Error('decision file missing despite previously recorded decisions');
      }
      return {
        store: defaultStore(),
        error: { code: 'PROPOSAL_DECISION_STORE_MISSING', message: 'Missing .nullius/proposal_decisions_v1.json' },
      };
    }
    if (!stat.isFile()) throw new Error('expected a regular file');
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error('invalid UTF-8');
    const parsed = JSON.parse(text) as ProposalDecisionStore;
    if (parsed?.schema_version !== 1 || !Array.isArray(parsed.decisions) || !parsed.decisions.every(validRecord)) {
      throw new Error('invalid structure or record');
    }
    return { store: parsed, error: null };
  } catch (error) {
    const cause = error instanceof SyntaxError ? 'invalid JSON' : String(error);
    return {
      store: defaultStore(),
      error: {
        code: 'PROPOSAL_DECISION_STORE_INVALID',
        message: `Cannot use .nullius/proposal_decisions_v1.json (${cause}). Restore the original decisions before retrying.`,
      },
    };
  }
}

// The empty view used by status is never a replacement for unreadable history.
function withDecisionStore<T>(root: string, use: (store: ProposalDecisionStore, missing: boolean) => T): T {
  const file = storePath(root);
  fs.mkdirSync(resolveEvidencePath(root, path.dirname(file)), { recursive: true });
  return withLedgerLock(file, 'Confirm no proposal decisions are being recorded and inspect the original store.', () => {
    const { store, error } = loadProposalDecisionStore(root);
    if (error && error.code !== 'PROPOSAL_DECISION_STORE_MISSING') {
      throw invalidParams(String(error.message), error);
    }
    return use(store, !!error);
  });
}

function latestDecision(
  store: ProposalDecisionStore,
  proposalKind: ProposalKind,
  proposalFingerprint: string,
): ProposalDecisionRecord | null {
  const matches = store.decisions.filter(
    (item) => item.proposal_kind === proposalKind && item.proposal_fingerprint === proposalFingerprint,
  );
  return matches.length > 0 ? matches[matches.length - 1] ?? null : null;
}

export function decisionOverlayForFingerprint(params: {
  projectRoot: string;
  proposalKind: ProposalKind;
  proposalId: string;
  contentHash?: string;
  proposalFingerprint: string;
}): {
  decision: ProposalDecision | null;
  decision_note: string | null;
  decision_ts: string | null;
  duplicates_suppressed: boolean;
  error: Record<string, unknown> | null;
} {
  const { store, error } = loadProposalDecisionStore(params.projectRoot);
  const decision = latestDecision({
    ...store, decisions: store.decisions.filter(row => row.proposal_id === params.proposalId && row.proposal_sha256 === params.contentHash),
  }, params.proposalKind, params.proposalFingerprint);
  return {
    decision: decision?.decision ?? null,
    decision_note: decision?.note ?? null,
    decision_ts: decision?.decided_at ?? null,
    duplicates_suppressed: Boolean(decision?.proposal_sha256 && decision.suppress_duplicates),
    error,
  };
}

export function shouldSuppressProposal(params: {
  projectRoot: string;
  proposalKind: ProposalKind;
  proposalFingerprint: string;
}): {
  suppressed: boolean;
  decision: ProposalDecisionRecord | null;
} {
  return withDecisionStore(params.projectRoot, (store, missing) => {
    if (missing) writeJsonAtomic(storePath(params.projectRoot), store);
    const decision = latestDecision(store, params.proposalKind, params.proposalFingerprint);
    return { suppressed: Boolean(decision?.proposal_sha256 && decision.suppress_duplicates), decision };
  });
}

export function proposalArtifactKey(kind: ProposalKind): string {
  switch (kind) {
    case 'repair':
      return 'mutation_proposal_repair_v1';
    case 'skill':
      return 'skill_proposal_v2';
    case 'optimize':
      return 'mutation_proposal_optimize_v1';
    case 'innovate':
      return 'mutation_proposal_innovate_v1';
  }
}

// Evidence in a skill can span several runs. Its producing run is fixed by
// the artifact location, never by one of those evidence references.
export function readCurrentProposal<K extends ProposalKind>(
  projectRoot: string, state: Pick<RunState, 'artifacts' | 'run_id'>, kind: K,
  history: () => ExecutionHistory = () => readExecutionHistory(projectRoot),
): { proposal: K extends 'skill' ? SkillProposalV2 : MutationProposalV1; bytes: Buffer; support: ReturnType<typeof proposalSupport> } | null {
  const key = proposalArtifactKey(kind);
  const pointer = state.artifacts?.[key];
  if (typeof pointer !== 'string' || !pointer || !state.run_id) return null;
  let file: string;
  try {
    file = resolveEvidencePath(projectRoot, pointer);
    const expected = path.resolve(readRunDirFor(projectRoot, state.run_id), key + '.json');
    if (file !== expected) throw new Error('wrong run or kind');
  } catch {
    throw invalidParams(`Current ${kind} proposal pointer is invalid.`, { pointer, run_id: state.run_id });
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw invalidParams('Expected a regular proposal file.', { pointer });
  const bytes = fs.readFileSync(file);
  const proposal = JSON.parse(bytes.toString('utf8'));
  if (typeof proposal?.proposal_id !== 'string' || !proposal.proposal_id.trim()
    || ('run_id' in proposal && proposal.run_id !== state.run_id)
    || (kind === 'skill'
      ? typeof proposal.proposal_type !== 'string' || !proposal.proposal_type.trim()
        || 'mutation_type' in proposal || !proposal.trigger || typeof proposal.name !== 'string'
      : proposal.mutation_type !== kind || 'proposal_type' in proposal)) {
    throw invalidParams('Current proposal identity does not match this run and proposal kind.', { pointer });
  }
  return { proposal, bytes, support: proposalSupport(history(), state.run_id, kind, proposal) };
}

export function recordProposalDecision(params: {
  projectRoot: string;
  state: RunState;
  proposalKind: ProposalKind;
  proposalId: string;
  decision: ProposalDecision;
  note?: string;
  assertCurrent?: () => void;
}): ProposalDecisionRecord & { appended: boolean } {
  if (!params.state.run_id) {
    throw invalidParams('proposal decision requires an active run_id in state.', {});
  }
  const read = () => readCurrentProposal(params.projectRoot, params.state, params.proposalKind);
  const current = read();
  if (!current) throw invalidParams('No current proposal for this run.', {});
  const { proposal } = current;
  const fingerprint = 'mutation_type' in proposal
    ? mutationProposalFingerprint(proposal) : skillProposalFingerprint(proposal);
  if (proposal.proposal_id !== params.proposalId) {
    throw invalidParams('proposal_id does not match the current proposal artifact for this run.', {
      proposal_kind: params.proposalKind,
      expected: proposal.proposal_id,
      got: params.proposalId,
    });
  }
  return withDecisionStore(params.projectRoot, store => {
    const guard = () => {
      params.assertCurrent?.();
      const observed = read();
      if (!observed?.bytes.equals(current.bytes) || observed.support?.proposal_sha256 !== current.support?.proposal_sha256) throw invalidParams('Current proposal changed. Review it again.', {});
    };
    const last = latestDecision(store, params.proposalKind, fingerprint);
    if (last?.proposal_id === params.proposalId && last.proposal_sha256 === current.support?.proposal_sha256 && last.decision === params.decision
      && last.note === (params.note ?? null) && last.suppress_duplicates === Boolean(current.support)) {
      guard();
      return { ...last, appended: false };
    }
    const record: ProposalDecisionRecord = {
      proposal_kind: params.proposalKind,
      proposal_id: params.proposalId,
      proposal_fingerprint: fingerprint,
      decision: params.decision,
      decided_at: new Date().toISOString(),
      note: params.note ?? null,
      // Unbound historical notes cannot suppress future proposals.
      ...(current.support ? { proposal_sha256: current.support.proposal_sha256 } : {}),
      suppress_duplicates: Boolean(current.support),
    };
    if (!validRecord(record)) throw invalidParams('Invalid proposal decision.', {});
    const next = { ...store, decisions: [...store.decisions, record] };
    writeBytesAtomicDurable(storePath(params.projectRoot), JSON.stringify(next, null, 2) + '\n', undefined, guard);
    return { ...record, appended: true };
  });
}

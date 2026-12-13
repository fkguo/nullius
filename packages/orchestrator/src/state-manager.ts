import { resolveEvidencePath } from './run-directories.js';
import { assertWritableRunId } from './run-paths.js';
// CONTRACT-EXEMPT: CODE-01.1 sunset:2026-10-31 Pre-existing lifecycle authority; this change only carries literature saturation contract flags.
// @nullius/orchestrator — lifecycle state manager
// Read/write/enforcement helpers for the .nullius control plane.
// Durable atomic writes via @nullius/shared primitives:
// file fsync + parent-dir fsync on every persisted change.

import { createHash, randomUUID } from 'node:crypto';
import { conclusionHistory, readApprovalPacket, type prepareApprovalFiles } from './approval-packet.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  APPROVAL_GATE_IDS,
  appendBytesDurable,
  appendJsonlDurable,
  commitStagedDurable,
  getApprovalPolicyKey,
  invalidParams,
  type IntegrityMode,
  McpError,
  verifyIntegrityReceipt,
  writeIntegrityReceipt,
  sortKeysRecursive,
  writeBytesAtomicDurable,
  writeJsonAtomicDurable,
  withLedgerLock,
} from '@nullius/shared';
import type { RunState, RunStatus, ApprovalPolicy, ApprovalHistoryEntry, LedgerEvent } from './types.js';
import { utcNowIso } from './util.js';

const NULLIUS_DIRNAME = '.nullius';
const NULLIUS_CONTROL_DIR_ENV = 'NULLIUS_CONTROL_DIR';
const STATE_FILENAME = 'state.json';
const LEDGER_FILENAME = 'ledger.jsonl';
const APPROVAL_POLICY_FILENAME = 'approval_policy.json';
const PLAN_MD_FILENAME = 'plan.md';

/** Valid plan step statuses (matching Python plan.schema.json). */

/** Check if value is a plain object (not null, not array). Matches Python isinstance(x, dict). */
function isDict(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ─── Embedded plan schema + recursive validator (matching Python _schema_validate) ───

/** Embedded plan.schema.json (current checked-in source: packages/project-contracts/src/project_contracts/specs/plan.schema.json).
 *  Embedded to avoid cross-package file dependency. Must be kept in sync. */
const PLAN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['schema_version', 'created_at', 'updated_at', 'steps'],
  properties: {
    schema_version: { type: 'integer', minimum: 1 },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
    plan_id: { type: 'string' },
    run_id: { type: 'string' },
    workflow_id: { type: 'string' },
    current_step_id: { type: 'string' },
    branching: { oneOf: [{ $ref: '#/$defs/plan_branching' }, { type: 'null' }] },
    steps: { type: 'array', items: { $ref: '#/$defs/plan_step' } },
    notes: { type: 'string' },
  },
  additionalProperties: false,
  $defs: {
    approval_category: { type: 'string', enum: APPROVAL_GATE_IDS },
    branch_status: { type: 'string', enum: ['candidate', 'active', 'abandoned', 'failed', 'completed'] },
    branch_candidate: {
      type: 'object',
      required: ['branch_id', 'label', 'description', 'status', 'expected_approvals', 'expected_outputs', 'recovery_notes'],
      properties: {
        branch_id: { type: 'string', minLength: 1 },
        label: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
        status: { $ref: '#/$defs/branch_status' },
        expected_approvals: { type: 'array', items: { $ref: '#/$defs/approval_category' } },
        expected_outputs: { type: 'array', items: { type: 'string', minLength: 1 } },
        recovery_notes: { type: 'string' },
        created_at: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        updated_at: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
      additionalProperties: false,
    },
    branch_decision: {
      type: 'object',
      required: ['decision_id', 'title', 'step_id', 'created_at', 'updated_at', 'max_branches', 'active_branch_id', 'branches', 'notes'],
      properties: {
        decision_id: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
        step_id: { type: 'string', minLength: 1 },
        created_at: { type: 'string' },
        updated_at: { type: 'string' },
        max_branches: { type: 'integer', minimum: 1 },
        cap_override: { oneOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
        active_branch_id: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
        branches: { type: 'array', items: { $ref: '#/$defs/branch_candidate' } },
        notes: { type: 'string' },
      },
      additionalProperties: false,
    },
    plan_branching: {
      type: 'object',
      required: ['schema_version', 'active_branch_id', 'max_branches_per_decision', 'decisions', 'notes'],
      properties: {
        schema_version: { type: 'integer', minimum: 1 },
        active_branch_id: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
        max_branches_per_decision: { type: 'integer', minimum: 1 },
        decisions: { type: 'array', items: { $ref: '#/$defs/branch_decision' } },
        notes: { type: 'string' },
      },
      additionalProperties: false,
    },
    plan_step: {
      type: 'object',
      required: ['step_id', 'description', 'status', 'expected_approvals', 'expected_outputs', 'recovery_notes'],
      properties: {
        step_id: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked', 'failed', 'skipped'] },
        expected_approvals: { type: 'array', items: { $ref: '#/$defs/approval_category' } },
        expected_outputs: { type: 'array', items: { type: 'string', minLength: 1 } },
        recovery_notes: { type: 'string' },
        task: { oneOf: [{ $ref: '#/$defs/workflow_step_task' }, { type: 'null' }] },
        execution: { oneOf: [{ $ref: '#/$defs/workflow_step_execution' }, { type: 'null' }] },
        started_at: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        completed_at: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
      additionalProperties: false,
    },
    workflow_step_task: {
      type: 'object',
      required: [
        'task_id',
        'task_kind',
        'task_intent',
        'title',
        'description',
        'depends_on_task_ids',
        'required_capabilities',
        'expected_artifacts',
        'preconditions',
      ],
      properties: {
        task_id: { type: 'string', minLength: 1 },
        task_kind: {
          type: 'string',
          enum: ['literature', 'idea', 'compute', 'evidence_search', 'finding', 'draft_update', 'review'],
        },
        task_intent: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
        description: { type: 'string', minLength: 1 },
        depends_on_task_ids: { type: 'array', items: { type: 'string', minLength: 1 } },
        required_capabilities: { type: 'array', items: { type: 'string', minLength: 1 } },
        expected_artifacts: { type: 'array', items: { type: 'string', minLength: 1 } },
        preconditions: { type: 'array', items: { $ref: '#/$defs/workflow_task_precondition' } },
      },
      additionalProperties: false,
    },
    workflow_task_precondition: {
      type: 'string',
      enum: ['project_required', 'run_required'],
    },
    search_depth_contract: {
      type: 'object',
      required: [
        'mode',
        'default_page_size',
        'default_page_size_semantics',
        'pagination_required',
        'cursor_or_page_tracking_required',
        'continuation_required',
        'returned_count_required',
        'stop_reason_required',
        'coverage_incomplete_status',
        'candidate_pool_artifact',
        'selection_rationale_required',
        'query_expansion_expected',
        'citation_expansion_expected',
      ],
      properties: {
        mode: { type: 'string', enum: ['deep'] },
        default_page_size: { type: 'number', enum: [50] },
        default_page_size_semantics: { type: 'string', enum: ['page_size_not_completion_threshold'] },
        pagination_required: { type: 'boolean', enum: [true] },
        cursor_or_page_tracking_required: { type: 'boolean', enum: [true] },
        continuation_required: { type: 'boolean', enum: [true] },
        returned_count_required: { type: 'boolean', enum: [true] },
        stop_reason_required: { type: 'boolean', enum: [true] },
        coverage_incomplete_status: { type: 'string', enum: ['coverage_incomplete'] },
        candidate_pool_artifact: { type: 'string', minLength: 1 },
        selection_rationale_required: { type: 'boolean', enum: [true] },
        query_expansion_expected: { type: 'boolean', enum: [true] },
        citation_expansion_expected: { type: 'boolean', enum: [true] },
      },
      additionalProperties: false,
    },
    literature_saturation_contract: {
      type: 'object',
      required: [
        'artifact',
        'final_status_values',
        'saturated_required_for_completion',
        'coverage_incomplete_allowed_only_as_debt',
        'provider_coverage_required',
        'providers_expected',
        'candidate_pool_required',
        'candidate_disposition_ledger_required',
        'core_paper_references_required',
        'core_paper_citations_required',
        'bibliography_reconciliation_required',
        'stable_identity_resolution_required',
        'unresolved_candidates_are_coverage_debt',
        'method_family_audit_required',
        'method_description_evidence_required',
        'bounded_bibliography_traversal_required',
        'metadata_only_not_evidence_ready',
        'page_size_not_completion_threshold',
      ],
      properties: {
        artifact: { type: 'string', minLength: 1 },
        final_status_values: {
          type: 'array',
          minItems: 2,
          maxItems: 2,
          items: { type: 'string', enum: ['saturated', 'coverage_incomplete'] },
        },
        saturated_required_for_completion: { type: 'boolean', enum: [true] },
        coverage_incomplete_allowed_only_as_debt: { type: 'boolean', enum: [true] },
        provider_coverage_required: { type: 'boolean', enum: [true] },
        providers_expected: {
          type: 'array',
          minItems: 4,
          items: { type: 'string', enum: ['inspire', 'arxiv', 'openalex', 'web'] },
        },
        candidate_pool_required: { type: 'boolean', enum: [true] },
        candidate_disposition_ledger_required: { type: 'boolean', enum: [true] },
        core_paper_references_required: { type: 'boolean', enum: [true] },
        core_paper_citations_required: { type: 'boolean', enum: [true] },
        bibliography_reconciliation_required: { type: 'boolean', enum: [true] },
        stable_identity_resolution_required: { type: 'boolean', enum: [true] },
        unresolved_candidates_are_coverage_debt: { type: 'boolean', enum: [true] },
        method_family_audit_required: { type: 'boolean', enum: [true] },
        method_description_evidence_required: { type: 'boolean', enum: [true] },
        bounded_bibliography_traversal_required: { type: 'boolean', enum: [true] },
        metadata_only_not_evidence_ready: { type: 'boolean', enum: [true] },
        page_size_not_completion_threshold: { type: 'boolean', enum: [true] },
      },
      additionalProperties: false,
    },
    reading_handoff_contract: {
      type: 'object',
      required: [
        'mode',
        'source_preference',
        'note_upgrade_required',
        'expected_artifact',
        'locators_required',
        'key_equations_required',
        'limitations_required',
      ],
      properties: {
        mode: { type: 'string', enum: ['source_first'] },
        source_preference: {
          type: 'array',
          minItems: 4,
          items: {
            type: 'string',
            enum: [
              'arxiv_latex_source',
              'full_text_pdf',
              'available_full_text',
              'metadata_only_not_evidence_ready',
            ],
          },
        },
        note_upgrade_required: { type: 'boolean', enum: [true] },
        expected_artifact: { type: 'string', minLength: 1 },
        locators_required: { type: 'boolean', enum: [true] },
        key_equations_required: { type: 'boolean', enum: [true] },
        limitations_required: { type: 'boolean', enum: [true] },
      },
      additionalProperties: false,
    },
    workflow_step_execution: {
      type: 'object',
      required: ['tool', 'depends_on', 'params', 'required_capabilities'],
      properties: {
        action: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
        tool: { type: 'string', minLength: 1 },
        provider: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
        depends_on: { type: 'array', items: { type: 'string', minLength: 1 } },
        params: { type: 'object' },
        required_capabilities: { type: 'array', items: { type: 'string', minLength: 1 } },
        degrade_mode: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
        consumer_hints: {
          oneOf: [
            {
              type: 'object',
              properties: {
                phases: { type: 'array', items: { type: 'string', minLength: 1 } },
                artifact: { type: 'string', minLength: 1 },
                project_required: { type: 'boolean' },
                run_required: { type: 'boolean' },
                search_depth_contract: { $ref: '#/$defs/search_depth_contract' },
                literature_saturation_contract: { $ref: '#/$defs/literature_saturation_contract' },
                reading_handoff_contract: { $ref: '#/$defs/reading_handoff_contract' },
              },
              additionalProperties: false,
            },
            { type: 'null' },
          ],
        },
      },
      additionalProperties: false,
    },
  },
};

/** Resolve a $ref pointer (e.g. "#/$defs/plan_step") against the root schema.
 *  Matches Python _schema_resolve_ref: filters empty tokens, unescapes ~1/~0, handles array indices. */
function schemaResolveRef(rootSchema: Record<string, unknown>, ref: string): Record<string, unknown> | null {
  if (!ref.startsWith('#/')) return null;
  const tokens = ref.slice(2).split('/').filter((t) => t !== '');
  let cur: unknown = rootSchema;
  for (const raw of tokens) {
    const t = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) {
      if (!/^-?\d+$/.test(t)) return null;
      let idx = Number(t);
      if (idx < 0) idx = cur.length + idx;
      if (idx < 0 || idx >= cur.length) return null;
      cur = cur[idx];
    } else if (isDict(cur)) {
      if (!(t in cur)) return null;
      cur = cur[t];
    } else {
      return null;
    }
  }
  return isDict(cur) ? cur : null;
}

/** Check if payload matches a JSON Schema type string. Matches Python _schema_type_ok. */
function schemaTypeOk(payload: unknown, t: string): boolean {
  if (t === 'object') return isDict(payload);
  if (t === 'array') return Array.isArray(payload);
  if (t === 'string') return typeof payload === 'string';
  if (t === 'integer') return typeof payload === 'number' && Number.isInteger(payload);
  if (t === 'number') return typeof payload === 'number';
  if (t === 'boolean') return typeof payload === 'boolean';
  if (t === 'null') return payload === null;
  return true;
}

/** Minimal recursive JSON Schema subset validator.
 *  Matches Python _schema_validate (orchestrator_state.py L181-267).
 *  Supports: type, required, properties, items, enum, minimum, minLength, minItems, oneOf, $ref, additionalProperties. */
function schemaValidate(
  payload: unknown,
  schema: Record<string, unknown>,
  pathStr: string,
  rootSchema: Record<string, unknown>,
): string[] {
  const errors: string[] = [];
  if (!isDict(schema)) return errors;

  // $ref
  if ('$ref' in schema) {
    const ref = schema.$ref;
    if (typeof ref !== 'string') return [`${pathStr}: $ref must be a string`];
    const target = schemaResolveRef(rootSchema, ref);
    if (!target) return [`${pathStr}: could not resolve $ref '${ref}'`];
    return schemaValidate(payload, target, pathStr, rootSchema);
  }

  // oneOf
  if ('oneOf' in schema) {
    const opts = schema.oneOf;
    if (!Array.isArray(opts) || opts.length === 0) return [`${pathStr}: schema.oneOf must be a non-empty list`];
    let bestErrs: string[] | null = null;
    for (const opt of opts) {
      if (!isDict(opt)) continue;
      const subErrs = schemaValidate(payload, opt, pathStr, rootSchema);
      if (subErrs.length === 0) return [];
      if (bestErrs === null || subErrs.length < bestErrs.length) bestErrs = subErrs;
    }
    errors.push(`${pathStr}: does not satisfy any schema in oneOf`);
    if (bestErrs) errors.push(...bestErrs.slice(0, 5));
    return errors;
  }

  const schemaType = schema.type;
  if (typeof schemaType === 'string' && !schemaTypeOk(payload, schemaType)) {
    return [`${pathStr}: expected type ${schemaType}, got ${typeof payload}`];
  }

  // enum
  if ('enum' in schema && Array.isArray(schema.enum)) {
    if (!schema.enum.includes(payload)) {
      errors.push(`${pathStr}: value '${payload}' not in enum`);
    }
  }

  // minimum
  if (typeof schemaType === 'string' && (schemaType === 'integer' || schemaType === 'number') && 'minimum' in schema) {
    if (typeof payload === 'number' && typeof schema.minimum === 'number' && payload < schema.minimum) {
      errors.push(`${pathStr}: value ${payload} < minimum ${schema.minimum}`);
    }
  }

  // minLength
  if (typeof schemaType === 'string' && schemaType === 'string' && 'minLength' in schema) {
    if (typeof payload === 'string' && typeof schema.minLength === 'number' && payload.length < schema.minLength) {
      errors.push(`${pathStr}: string shorter than minLength ${schema.minLength}`);
    }
  }

  // object: required, properties, additionalProperties
  if (typeof schemaType === 'string' && schemaType === 'object') {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const k of required) {
      if (typeof k !== 'string') continue;
      if (!isDict(payload) || !(k in payload)) {
        errors.push(`${pathStr}: missing required field ${k}`);
      }
    }
    const props = isDict(schema.properties) ? schema.properties as Record<string, unknown> : {};
    if (isDict(payload)) {
      for (const [k, subschema] of Object.entries(props)) {
        if (!(k in payload)) continue;
        if (isDict(subschema)) {
          errors.push(...schemaValidate(payload[k], subschema, `${pathStr}.${k}`, rootSchema));
        }
      }
      if (schema.additionalProperties === false) {
        const allowed = new Set(Object.keys(props));
        const extra = Object.keys(payload).filter((k) => !allowed.has(k));
        if (extra.length > 0) {
          errors.push(`${pathStr}: unexpected properties ${extra.sort().join(', ')}`);
        }
      }
    }
  }

  // array: items
  if (typeof schemaType === 'string' && schemaType === 'array' && 'items' in schema) {
    const items = schema.items;
    if (isDict(items) && Array.isArray(payload)) {
      for (let i = 0; i < Math.min(payload.length, 200); i++) {
        errors.push(...schemaValidate(payload[i], items, `${pathStr}[${i}]`, rootSchema));
      }
    }
  }
  if (typeof schemaType === 'string' && schemaType === 'array' && 'minItems' in schema) {
    if (Array.isArray(payload) && typeof schema.minItems === 'number' && payload.length < schema.minItems) {
      errors.push(`${pathStr}: array shorter than minItems ${schema.minItems}`);
    }
  }

  return errors;
}

function approvalSequenceTemplate(): Record<string, number> {
  return Object.fromEntries(
    APPROVAL_GATE_IDS.map((gateId) => [gateId, 0] as const),
  ) as Record<string, number>;
}

function nulliusDir(repoRoot: string): string {
  const override = process.env[NULLIUS_CONTROL_DIR_ENV];
  if (override) {
    return path.isAbsolute(override) ? override : path.join(repoRoot, override);
  }
  return path.join(repoRoot, NULLIUS_DIRNAME);
}

/** Resolved control directory for a project root (honors the
 *  NULLIUS_CONTROL_DIR override). The single authority every runtime file
 *  under `.nullius/` must derive from — hardcoding the directory name
 *  silently bypasses the override. */
export function nulliusControlDir(repoRoot: string): string {
  return nulliusDir(repoRoot);
}

function defaultState(): RunState {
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
    execution_mode: null,
  };
}

/** Durable atomic JSON write.
 *  Matches Python _write_json_atomic: indent=2, sort_keys=True, trailing newline.
 *  Delegates to @nullius/shared.writeJsonAtomicDurable with a custom
 *  stringify that applies sortKeysRecursive for Python-`sort_keys=True`
 *  byte-equality. File fsync + parent-dir fsync per write. */
function writeJsonAtomic(filePath: string, payload: Record<string, unknown>): void {
  writeJsonAtomicDurable(
    filePath,
    payload,
    p => JSON.stringify(sortKeysRecursive(p), null, 2) + '\n',
  );
}

function uniqueSiblingPath(filePath: string, suffix: string): string {
  return `${filePath}.${randomUUID()}.${suffix}`;
}

function isRetryableCommitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = String((error as NodeJS.ErrnoException).code ?? '');
  return code === 'ENOENT' || code === 'EEXIST' || code === 'EBUSY' || code === 'EPERM';
}

/** Durable rename-only commit with retry. Wraps commitStagedDurable
 *  (rename + parent-dir fsync) with bounded retries for transient errors
 *  (ENOENT/EEXIST/EBUSY/EPERM) on platforms where renames can momentarily
 *  fail under contention.
 *
 *  Post-rename-fsync edge case: if the renameSync inside commitStagedDurable
 *  succeeds but the subsequent fsync(dirFd) throws (rare EIO on the parent
 *  directory), the file IS on disk. We detect this by checking whether the
 *  final path now exists and the staged path is gone, in which case the
 *  rename half of the commit completed and we return success (treating the
 *  failed dir-fsync as a soft warning). Without this check, the caller
 *  would see `concurrent_state_write_failed` even though the on-disk state
 *  reflects the new bytes — a confusing semantic mismatch. */
function commitStagedFileWithRetry(params: {
  stagedPath: string;
  finalPath: string;
  label: string;
  maxAttempts?: number;
  requireDurability?: boolean;
}): void {
  const maxAttempts = params.maxAttempts ?? 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      commitStagedDurable(params.stagedPath, params.finalPath);
      return;
    } catch (error) {
      // If the rename portion of the commit already succeeded (final
      // exists, staged is gone), the only thing that can have failed is
      // the parent-dir fsync. Treat that as a soft warning and return —
      // the new bytes are on disk and visible to subsequent reads.
      if (!params.requireDurability && !fs.existsSync(params.stagedPath) && fs.existsSync(params.finalPath)) {
        return;
      }
      if (!isRetryableCommitError(error) || attempt === maxAttempts) {
        throw new Error(
          `concurrent_state_write_failed: failed to commit ${params.label}; staged=${params.stagedPath}; target=${params.finalPath}; attempts=${attempt}; error=${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

const LEDGER_EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*$/;

/** LOG-03: the ledger vocabulary is open (no closed enum), but every event
 *  name must be a non-empty lowercase identifier so every reader can parse
 *  and map it. Rejects empty strings, upper case, spaces and punctuation. */
export function assertLedgerEventType(eventType: unknown): string {
  if (typeof eventType !== 'string' || !LEDGER_EVENT_TYPE_PATTERN.test(eventType)) {
    throw new Error(
      `invalid ledger event_type ${JSON.stringify(eventType)}: expected a non-empty `
      + `lowercase identifier matching ${String(LEDGER_EVENT_TYPE_PATTERN)}`,
    );
  }
  return eventType;
}

/** Durable append of a ledger event line.
 *  Delegates to @nullius/shared.appendJsonlDurable: write → fsync(fd)
 *  → close → fsync(dirFd) so the new bytes survive crash before any
 *  subsequent syscall. */
function appendLedgerLine(
  ledgerFilePath: string,
  event: LedgerEvent,
): void {
  appendJsonlDurable(ledgerFilePath, sortKeysRecursive(event));
}

/** Valid status transitions. */
const VALID_TRANSITIONS: Record<string, RunStatus[]> = {
  idle: ['running'],
  running: ['paused', 'awaiting_approval', 'completed', 'failed', 'needs_recovery', 'blocked'],
  paused: ['running', 'blocked', 'needs_recovery', 'rejected'],
  awaiting_approval: ['running', 'paused', 'rejected', 'blocked', 'needs_recovery', 'completed'],
  blocked: ['running', 'paused', 'failed'],
  needs_recovery: ['running', 'paused', 'failed'],
  completed: ['awaiting_approval'],
  failed: [],
  rejected: [],
};

// A read identity follows the mutable state object across manager instances.
// Untracked replacement objects may initialize an absent file only.
const stateReadIdentities = new WeakMap<RunState, { path: string; raw: string | null }>();
class ApprovalExpired extends Error {}

type GuardedPause = { action: 'write' | 'remove'; content: string };

function isTerminalComputation(state: RunState): boolean {
  return (state.run_status === 'completed' || state.run_status === 'failed')
    && (!!state.artifacts?.native_execution_status || !!state.approval_history?.some(entry => entry.category === 'A5'));
}

/** A pause may only be lifted for the exact request that was suspended,
 * including its deadline and timeout policy. */
function approvalPauseContent(state: RunState, projectRoot: string): string {
  const ref = state.artifacts?.native_execution_status;
  const receipt = ref ? fs.readFileSync(resolveEvidencePath(projectRoot, ref)) : null;
  if (receipt) {
    const previous = JSON.parse(receipt.toString('utf8'));
    if (previous.run_id !== state.run_id || previous.active_child !== null
      || !['awaiting_approval', 'completed', 'failed'].includes(previous.status)) {
      throw new Error('Cannot suspend approval with an inconsistent or active native receipt.');
    }
  }
  const request = sortKeysRecursive({
    run_id: state.run_id, workflow_id: state.workflow_id, pending: state.pending_approval,
  });
  return JSON.stringify({
    kind: 'awaiting_approval',
    ...(receipt ? { execution_status: ref, execution_sha256: createHash('sha256').update(receipt).digest('hex') } : {}),
    run_id: state.run_id,
    approval_id: state.pending_approval?.approval_id,
    request_sha256: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
  }) + '\n';
}

type StateEventOptions = {
  step_id?: string | null;
  details?: Record<string, unknown>;
  additional_events?: Array<{ event_type: string; details?: Record<string, unknown> }>;
  before_commit?: () => void;
  commit_guard?: () => void;
  on_commit_failure?: () => void;
  pause_sentinel?: 'write' | 'remove' | GuardedPause;
};

type ApprovalCommitOptions = {
  final_status?: RunStatus;
  state_note?: string;
  details?: Record<string, unknown>;
  artifact_updates?: Record<string, string>;
  packet_sha256?: string;
  publication?: ReturnType<typeof prepareApprovalFiles>;
};

function assertGenericEvent(eventType: string, details: Record<string, unknown> | undefined, pending: boolean): void {
  // Old, unbound history has no authority. A bound A5 ledger event is part
  // of the decision itself, including when querying a run after switching.
  const bound = details?.category === 'A5' && (details.approval_id !== undefined
    || details.packet_sha256 !== undefined || details.final_conclusions_sha256 !== undefined);
  if ((eventType === 'approval_approved' && pending)
    || (bound && ['approval_approved', 'approval_rejected', 'approval_timeout'].includes(eventType))) {
    throw new Error('An A5 decision requires the dedicated final conclusions operation');
  }
}

// A crash can leave a durable decision and an older, still pending state.
// Check the captured prefix under the same lock that guards the append.
function assertOpenFinalDecision(
  ledger: Buffer | null, runId: string | null, eventType: string, details?: Record<string, unknown>,
): void {
  if (!runId || !ledger) throw invalidParams('Missing A5 request history. Reconcile state and ledger before retrying.');
  const rows = ledger.toString('utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const { pending, expired } = conclusionHistory(rows, runId);
  if (!pending || pending.approval_id !== details?.approval_id || pending.packet_sha256 !== details?.packet_sha256
    || (expired && eventType !== 'approval_rejected')) {
    throw invalidParams('No matching open A5 request. Reconcile state and ledger before retrying.');
  }
}

function distinctIntegrityModes(
  checked: readonly IntegrityMode[], skipped: ReadonlyArray<{ mode: IntegrityMode; reason: string }>,
): boolean {
  const modes = [...checked, ...skipped.map(item => item.mode)];
  return checked.length > 0 && skipped.every(item => item.reason.trim()) && new Set(modes).size === modes.length;
}

// A real receipt belongs to this particular request. Test defaults and
// replay overrides must never substitute for one at scientific closeout.
function finalIntegrityReceipt(
  projectRoot: string, binding: ReturnType<typeof readApprovalPacket>['binding'], requestedAt: string,
) {
  const receipt = verifyIntegrityReceipt(projectRoot, binding, { env: { NULLIUS_INTEGRITY_VERIFY: 'on' } });
  const timestamp = Date.parse(receipt.timestamp_utc);
  if (!(timestamp > 0 && timestamp >= Date.parse(requestedAt) && timestamp <= Date.now())
    || !distinctIntegrityModes(receipt.modes_checked, receipt.modes_skipped ?? [])) {
    throw new McpError('INTEGRITY_RECEIPT_REQUIRED',
      'A5 requires a current integrity receipt with distinct checked modes and reasons for any skips.', {
        reason: 'RECEIPT_INVALID', approval_id: binding.approval_id,
      });
  }
  return receipt;
}

// Caught failures of a guarded completion restore only this writer's bytes.
// This is not crash recovery or a transaction over arbitrary project files.
function captureControlFile(file: string) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error(`Invalid guarded control file: ${file}`);
  return { file, bytes: info ? fs.readFileSync(file) : null,
    mode: info ? info.mode & 0o777 : undefined, times: info ? { atime: info.atime, mtime: info.mtime } : null };
}

function assertControlBytes(file: string, expected: Buffer | null): void {
  const { bytes } = captureControlFile(file);
  if (expected === null ? bytes !== null : !bytes?.equals(expected)) {
    throw new Error(`Control file changed concurrently: ${file}`);
  }
}

function restoreControlFile(saved: ReturnType<typeof captureControlFile>, published: Buffer, append = false): void {
  const current = captureControlFile(saved.file).bytes;
  if (saved.bytes === null ? current === null : current?.equals(saved.bytes)) return;
  let restore = saved.bytes;
  const prefix = saved.bytes ?? Buffer.alloc(0);
  if (append && current && current.length > published.length && current.subarray(0, prefix.length).equals(prefix)) {
    // A peer can append before or after our write. Remove only a unique,
    // intact sequence of this writer's lines beyond the original prefix.
    const added = published.subarray(prefix.length);
    const at = current.indexOf(added, prefix.length);
    if (at < 0 || (at > 0 && current[at - 1] !== 10 && added[0] !== 10) || current.indexOf(added, at + 1) !== -1) {
      throw new Error(`ambiguous ledger append; manual reconciliation required: ${saved.file}`);
    }
    restore = Buffer.concat([current.subarray(0, at), current.subarray(at + added.length)]);
  } else if (!current || (append
    ? current.length < (saved.bytes?.length ?? 0) || !published.subarray(0, current.length).equals(current)
    : !current.equals(published))) {
    throw new Error(`guarded completion changed concurrently; manual reconciliation required: ${saved.file}`);
  }
  if (restore === null) fs.unlinkSync(saved.file);
  else {
    writeBytesAtomicDurable(saved.file, restore, saved.mode, () => assertControlBytes(saved.file, current));
    if (restore === saved.bytes && saved.times) fs.utimesSync(saved.file, saved.times.atime, saved.times.mtime);
  }
}

export class StateManager {
  private readonly dir: string;
  private readonly repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
    this.dir = nulliusDir(repoRoot);
  }

  get projectRoot(): string { return this.repoRoot; }

  get statePath(): string {
    return path.join(this.dir, STATE_FILENAME);
  }

  get ledgerPath(): string {
    return path.join(this.dir, LEDGER_FILENAME);
  }

  get policyPath(): string {
    return path.join(this.dir, APPROVAL_POLICY_FILENAME);
  }

  // ─── Read operations (Stage 1) ───

  /** Read current state. Returns default state if file doesn't exist. */
  readState(): RunState {
    return this.readStateSnapshot().state;
  }

  /** Bind first-creation defaults to the same snapshot the writer checks. */
  readStateSnapshot(): { state: RunState; exists: boolean } {
    const raw = this.readStateBytes();
    const state = raw === null ? defaultState() : JSON.parse(raw) as RunState;
    stateReadIdentities.set(state, { path: this.statePath, raw });
    return { state, exists: raw !== null };
  }

  /** Read approval policy. Returns empty policy if file doesn't exist. */
  readPolicy(): ApprovalPolicy {
    if (!fs.existsSync(this.policyPath)) {
      return {};
    }
    const raw = fs.readFileSync(this.policyPath, 'utf-8');
    return JSON.parse(raw) as ApprovalPolicy;
  }

  /** Check if the run is in a terminal state. */
  isTerminal(state: RunState): boolean {
    return ['completed', 'failed', 'rejected'].includes(state.run_status);
  }

  /** Check if the run has a pending approval that has timed out. */
  isApprovalTimedOut(state: RunState): boolean {
    const pending = state.pending_approval;
    if (!pending?.timeout_at) return false;
    try {
      const deadline = new Date(pending.timeout_at);
      return Date.now() > deadline.getTime();
    } catch {
      return false;
    }
  }

  /** Check if the approval budget is exhausted.
   *  Reads budgets.max_approvals from the policy (matching Python path). */
  isApprovalBudgetExhausted(state: RunState): boolean {
    const policy = this.readPolicy();
    const maxApprovals = policy.budgets?.max_approvals ?? 0;
    if (maxApprovals <= 0) return false;
    const approvedCount = state.approval_history.filter(
      (h) => h.decision === 'approved',
    ).length;
    return approvedCount >= maxApprovals;
  }

  /** Get a summary of the current run status. */
  statusSummary(state: RunState): Record<string, unknown> {
    return {
      run_id: state.run_id,
      workflow_id: state.workflow_id,
      run_status: state.run_status,
      current_step: state.current_step,
      pending_approval: state.pending_approval
        ? {
            approval_id: state.pending_approval.approval_id,
            agent_id: 'root',
            assignment_id: null,
            session_id: null,
            category: state.pending_approval.category,
            timed_out: this.isApprovalTimedOut(state),
          }
        : null,
      approvals_used: state.approval_history.filter((h) => h.decision === 'approved').length,
      notes: state.notes || undefined,
    };
  }

  // ─── Write operations (Stage 2) ───

  /** Ensure the runtime directory and empty ledger exist. */
  ensureDirs(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    withLedgerLock(this.statePath,
      'Stop all project writers and repair a stale lock manually only while quiescent.', () => {
        if (!fs.existsSync(this.ledgerPath)) writeBytesAtomicDurable(this.ledgerPath, '');
      });
  }

  private readStateBytes(): string | null {
    try { return fs.readFileSync(this.statePath, 'utf-8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }

  withCurrentState<T>(state: RunState, action: (assertCurrent: () => void) => T): T {
    fs.mkdirSync(this.dir, { recursive: true });
    return withLedgerLock(this.statePath,
      'Stop all project writers, inspect the lock holder, and repair a stale lock manually only while quiescent.', () => {
        const assertCurrent = () => {
          const expected = stateReadIdentities.get(state);
          const fresh = this.readStateBytes();
          if ((expected && (expected.path !== this.statePath || expected.raw !== fresh)) || (!expected && fresh !== null)) {
            throw new Error('stale state snapshot: re-read canonical state before retrying; no state event was appended');
          }
        };
        assertCurrent();
        const result = action(assertCurrent);
        stateReadIdentities.set(state, { path: this.statePath, raw: this.readStateBytes() });
        return result;
      });
  }

  /** Persist a fresh state snapshot, then derive its readable plan. */
  saveState(state: RunState): void {
    this.withCurrentState(state, () => {
      this.assertPendingConclusionUnchanged(state);
      const plan = state.plan;
      if (isDict(plan)) {
        this.validatePlan(plan);
        state.plan_md_path = this.planMdRelativePath;
      }
      writeJsonAtomic(this.statePath, state as unknown as Record<string, unknown>);
      if (isDict(plan)) this.writePlanMd(plan);
    });
  }

  /** Append a history event under the same short state-path lock. */
  appendLedger(eventType: string, opts?: {
    run_id?: string | null; workflow_id?: string | null; step_id?: string | null; details?: Record<string, unknown>;
  }): void {
    assertLedgerEventType(eventType);
    fs.mkdirSync(this.dir, { recursive: true });
    withLedgerLock(this.statePath,
      'Stop all project writers and repair a stale lock manually only while quiescent.', () => {
        assertGenericEvent(eventType, opts?.details,
          eventType === 'approval_approved' && this.readState().pending_approval?.category === 'A5');
        appendLedgerLine(this.ledgerPath, {
          ts: utcNowIso(), event_type: eventType, run_id: opts?.run_id ?? null,
          workflow_id: opts?.workflow_id ?? null, step_id: opts?.step_id ?? null, details: opts?.details ?? {},
        });
      });
  }

  /** Compare under lock before staging state or appending any combined event.
   * The ledger remains history; this is not a crash-atomic database transaction. */
  saveStateWithLedger(state: RunState, eventType: string, opts?: StateEventOptions): void {
    this.assertPendingConclusionUnchanged(state);
    const pending = state.pending_approval?.category === 'A5';
    assertGenericEvent(eventType, opts?.details, pending);
    for (const event of opts?.additional_events ?? []) assertGenericEvent(event.event_type, event.details, pending);
    this.#saveStateWithLedger(state, eventType, opts);
  }

  #saveStateWithLedger(state: RunState, eventType: string, opts?: StateEventOptions, dedicatedDecision = false): void {
    assertLedgerEventType(eventType);
    for (const event of opts?.additional_events ?? []) assertLedgerEventType(event.event_type);
    this.withCurrentState(state, assertCurrent => {
      const plan = state.plan;
      let renderedPlanMd: string | null = null;
      if (isDict(plan)) {
        this.validatePlan(plan);
        state.plan_md_path = this.planMdRelativePath;
        renderedPlanMd = this.renderPlanMd(plan);
      }
      const staged = uniqueSiblingPath(this.statePath, 'next');
      const guarded = opts?.commit_guard;
      const guardedPause = typeof opts?.pause_sentinel === 'object' ? opts.pause_sentinel : null;
      if (guarded && opts?.pause_sentinel && !guardedPause) throw new Error('guarded completion cannot change the pause sentinel');
      if (guardedPause && !guarded) throw new Error('sentinel update requires a guarded state change');
      const savedState = guarded ? captureControlFile(this.statePath) : null;
      const savedLedger = guarded ? captureControlFile(this.ledgerPath) : null;
      const savedPlan = guarded && isDict(plan) ? captureControlFile(this.planMdPath) : null;
      const stateBytes = JSON.stringify(sortKeysRecursive(state), null, 2) + '\n';
      const finalDecision = state.pending_approval?.category === 'A5' || opts?.details?.category === 'A5';
      let ledgerBytes = savedLedger?.bytes ?? null;
      let pauseWrite: ReturnType<typeof captureControlFile> | null = null;
      let attemptedState = false;
      let attemptedPlan = false;
      let attemptedLedger = false;
      try {
        if (dedicatedDecision) assertOpenFinalDecision(ledgerBytes, state.run_id, eventType, opts?.details);
        if (opts?.before_commit) {
          guarded?.();
          opts.before_commit();
        }
        guarded?.();
        if (!dedicatedDecision && (guarded || opts?.before_commit)) this.assertPendingConclusionUnchanged(state);
        if (finalDecision) writeBytesAtomicDurable(staged, stateBytes);
        else writeJsonAtomic(staged, state as unknown as Record<string, unknown>);
        if (guarded) assertCurrent();
        for (const event of [...(opts?.additional_events ?? []), { event_type: eventType, details: opts?.details }]) {
          guarded?.();
          // A generic callback can change details after the initial preflight.
          if (!dedicatedDecision) assertGenericEvent(event.event_type, event.details, state.pending_approval?.category === 'A5');
          const entry = {
            ts: utcNowIso(), event_type: event.event_type, run_id: state.run_id,
            workflow_id: state.workflow_id, step_id: opts?.step_id ?? null, details: event.details ?? {},
          };
          let append: Buffer | undefined;
          if (savedLedger) {
            if (finalDecision) assertControlBytes(this.ledgerPath, ledgerBytes);
            // Preserve a historical final line which lacks its separator.
            const separator = finalDecision && ledgerBytes?.length && ledgerBytes.at(-1) !== 10 ? '\n' : '';
            append = Buffer.from(separator + JSON.stringify(sortKeysRecursive(entry)) + '\n');
            ledgerBytes = Buffer.concat([ledgerBytes ?? Buffer.alloc(0), append]);
          }
          attemptedLedger = true;
          if (append) appendBytesDurable(this.ledgerPath, append);
          else appendLedgerLine(this.ledgerPath, entry);
        }
        if (guarded) {
          guarded();
          if (finalDecision) assertControlBytes(this.ledgerPath, ledgerBytes);
          assertCurrent();
        }
        attemptedState = true;
        commitStagedFileWithRetry({ stagedPath: staged, finalPath: this.statePath, label: 'state', requireDurability: Boolean(guarded) });
        if (opts?.pause_sentinel === 'write') this.writePauseSentinel();
        if (opts?.pause_sentinel === 'remove') this.removePauseSentinel();
        if (isDict(plan)) {
          guarded?.();
          if (finalDecision && savedPlan && renderedPlanMd !== null) {
            writeBytesAtomicDurable(this.planMdPath, renderedPlanMd, undefined, () => {
              assertControlBytes(this.planMdPath, savedPlan.bytes);
              attemptedPlan = true;
            });
          } else {
            attemptedPlan = true;
            this.writePlanMd(plan, renderedPlanMd ?? undefined);
          }
        }
        if (guarded) {
          guarded();
          if (this.readStateBytes() !== stateBytes) throw new Error('stale state after guarded publication');
          if (finalDecision) {
            assertControlBytes(this.ledgerPath, ledgerBytes);
            if (savedPlan) assertControlBytes(this.planMdPath, Buffer.from(renderedPlanMd!));
          }
        }
        // Last operation under the same lock. A mismatched or failed removal
        // rolls back the state and ledger without disturbing the other pause.
        if (guardedPause) {
          const file = path.join(this.repoRoot, '.pause');
          if (guardedPause.action === 'write') {
            if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error('A different pause sentinel exists');
            writeBytesAtomicDurable(file, guardedPause.content, undefined, () => {
              const snapshot = captureControlFile(file);
              if (snapshot.bytes !== null) throw new Error('A different pause sentinel exists');
              pauseWrite = snapshot;
            });
          } else {
            this.assertPauseSentinel(guardedPause.content);
            fs.unlinkSync(file);
          }
        }
      } catch (error) {
        try { fs.unlinkSync(staged); } catch { /* best-effort cleanup */ }
        if (guarded) {
          // A foreign state must not prevent the independent rollback of
          // this writer's ledger entries or its guarded artifact publication.
          const failures: unknown[] = [];
          const restore = (action: () => void) => {
            try { action(); } catch (failure) { failures.push(failure); }
          };
          if (pauseWrite) restore(() => restoreControlFile(pauseWrite!, Buffer.from(guardedPause!.content)));
          if (savedPlan && attemptedPlan) restore(() => restoreControlFile(savedPlan, Buffer.from(renderedPlanMd ?? '')));
          if (savedState && attemptedState) restore(() => restoreControlFile(savedState, Buffer.from(stateBytes)));
          if (savedLedger && attemptedLedger) restore(() => restoreControlFile(savedLedger, ledgerBytes!, true));
          if (opts?.on_commit_failure) restore(opts.on_commit_failure);
          if (failures.length) {
            throw new Error('guarded completion rollback failed; manual reconciliation required', {
              cause: new AggregateError([error, ...failures]),
            });
          }
        }
        throw error;
      }
    });
  }

  /** Validate and execute a status transition.
   *  Throws if the transition is not allowed. */
  transitionStatus(
    state: RunState,
    newStatus: RunStatus,
    opts?: { notes?: string; details?: Record<string, unknown>; eventType?: string; pause_sentinel?: StateEventOptions['pause_sentinel']; before_commit?: () => void; commit_guard?: () => void; on_commit_failure?: () => void },
  ): void {
    const current = state.run_status;
    const allowed = VALID_TRANSITIONS[current] ?? [];
    if (!allowed.includes(newStatus)) {
      throw new Error(
        `invalid status transition: ${current} → ${newStatus} (allowed: ${allowed.join(', ') || 'none'})`,
      );
    }

    state.run_status = newStatus;
    if (opts?.notes !== undefined) {
      state.notes = opts.notes;
    }

    const eventType = opts?.eventType ?? `status_${newStatus}`;
    // Only inject {from,to} for synthetic status_* events (no explicit eventType).
    // Python ledger entries with explicit event types write only the details passed at callsite.
    const details = opts?.eventType
      ? (opts?.details ?? {})
      : { from: current, to: newStatus, ...opts?.details };
    this.saveStateWithLedger(state, eventType, {
      step_id: state.current_step?.step_id ?? null,
      details,
      pause_sentinel: opts?.pause_sentinel,
      before_commit: opts?.before_commit,
      commit_guard: opts?.commit_guard,
      on_commit_failure: opts?.on_commit_failure,
    });
  }

  // ─── Checkpoint management (Stage 3a) ───

  /** Update the checkpoint timestamp. Matches Python: st["checkpoints"]["last_checkpoint_at"] = _now_z() */
  updateCheckpoint(state: RunState): void {
    state.checkpoints.last_checkpoint_at = utcNowIso();
    this.saveState(state);
  }

  /** Check whether a checkpoint is due (elapsed > interval).
   *  Note: Python maybe_mark_needs_recovery uses 2×interval (stricter recovery threshold);
   *  this method uses 1×interval for general checkpoint scheduling. */
  isCheckpointDue(state: RunState): boolean {
    const last = state.checkpoints.last_checkpoint_at;
    const interval = state.checkpoints.checkpoint_interval_seconds;
    if (!last || interval <= 0) return false;
    try {
      const lastMs = new Date(last).getTime();
      return Date.now() - lastMs > interval * 1000;
    } catch {
      return false;
    }
  }

  // ─── High-level state operations ───

  /** orch_run_create: Initialize a new run from idle state. */
  createRun(
    state: RunState,
    runId: string,
    workflowId: string,
    opts?: { commit_guard?: () => void },
  ): void {
    if (state.run_status !== 'idle') {
      throw new Error(`cannot create run: current status is '${state.run_status}', expected 'idle'`);
    }
    if (state.pending_approval) throw new Error('cannot start a run with pending approval');
    if ((state.run_id && state.run_id !== runId) || (state.workflow_id && state.workflow_id !== workflowId)) {
      throw new Error('cannot start a run with a different identity than the prepared state');
    }
    assertWritableRunId(this.repoRoot, runId);
    state.run_id = runId;
    state.workflow_id = workflowId;
    this.transitionStatus(state, 'running', {
      notes: `run created: ${runId}`,
      details: { note: '' },
      eventType: 'run_started',
      commit_guard: opts?.commit_guard,
    });
  }

  private assertPendingSnapshot(state: RunState): void {
    const raw = stateReadIdentities.get(state)?.raw;
    const original = raw ? JSON.parse(raw) as RunState : null;
    if (!original || original.run_id !== state.run_id || original.workflow_id !== state.workflow_id
      || original.run_status !== state.run_status || original.paused_from_status !== state.paused_from_status
      || !isDeepStrictEqual(original.pending_approval, state.pending_approval)) {
      throw new Error('Approval requires an unmodified pending request from the current state snapshot');
    }
  }

  /** Generic writes may carry an outstanding A5, never consume or rebind it. */
  private assertPendingConclusionUnchanged(state: RunState): void {
    const raw = stateReadIdentities.get(state)?.raw;
    const original = raw ? JSON.parse(raw) as RunState : null;
    const decisions = (snapshot: RunState) => snapshot.approval_history?.filter(
      entry => entry.category === 'A5' && entry.decision === 'approved',
    ) ?? [];
    if (!isDeepStrictEqual(decisions(state), original && original.run_id === state.run_id ? decisions(original) : [])) {
      throw new Error('A5 approval history may only be recorded by approveFinalConclusions');
    }
    if (original?.pending_approval?.category !== 'A5') return;
    if (original.run_id !== state.run_id || original.workflow_id !== state.workflow_id
      || !isDeepStrictEqual(original.pending_approval, state.pending_approval)
      || original.gate_satisfied?.A5 !== state.gate_satisfied?.A5
      || !isDeepStrictEqual(original.approval_history, state.approval_history)
      || original.artifacts?.final_conclusions_v1 !== state.artifacts?.final_conclusions_v1
      || original.artifacts?.native_execution_status !== state.artifacts?.native_execution_status) {
      throw new Error('An A5 decision requires the dedicated final conclusions operation');
    }
  }

  /** Check the durable request before any approval-specific processing. */
  requireOpenApproval(state: RunState, approvalId: string) {
    if (state.run_status !== 'awaiting_approval') {
      throw new Error(`cannot approve: current status is '${state.run_status}', expected 'awaiting_approval'`);
    }
    const pending = state.pending_approval;
    if (!pending || pending.approval_id !== approvalId) {
      throw new Error(`approval_id mismatch: expected '${pending?.approval_id}', got '${approvalId}'`);
    }
    this.assertPendingSnapshot(state);
    if (pending.timeout_at !== null && !Number.isFinite(Date.parse(pending.timeout_at))) {
      throw new Error('cannot approve: invalid pending approval timeout_at');
    }
    if (this.enforceApprovalTimeout(state)) throw new ApprovalExpired(state.notes);
    return pending;
  }

  recordIntegrityReceipt(
    state: RunState,
    approvalId: string,
    checked: readonly IntegrityMode[],
    notes: string,
    skipped: ReadonlyArray<{ mode: IntegrityMode; reason: string }>,
  ) {
    const pending = this.requireOpenApproval(state, approvalId);
    if (pending.category === 'A5' && !distinctIntegrityModes(checked, skipped)) {
      throw invalidParams('An A5 integrity receipt needs a checked mode, distinct modes and reasons for any skips.');
    }
    return this.withCurrentState(state, assertCurrent => {
      const { binding } = readApprovalPacket(this.repoRoot, state, approvalId);
      assertCurrent();
      if (this.isApprovalTimedOut(state)) throw new ApprovalExpired(`approval ${approvalId} timed out`);
      return writeIntegrityReceipt(this.repoRoot, binding, checked, notes, skipped);
    });
  }

  /** On a late expiry the guarded commit has already restored durable bytes.
   * Restore the caller's original snapshot before applying the timeout policy.
   * The state-version check still prevents a stale writer winning the retry. */
  private commitBeforeExpiry(state: RunState, commit: (guard: () => void) => void): void {
    const original = { ...state };
    const pending = original.pending_approval!;
    const guard = () => {
      readApprovalPacket(this.repoRoot, original, pending.approval_id);
      if (this.isApprovalTimedOut(original)) throw new ApprovalExpired(`approval ${pending.approval_id} timed out`);
    };
    try {
      commit(guard);
    } catch (error) {
      Object.assign(state, original);
      if (error instanceof ApprovalExpired) this.enforceApprovalTimeout(state);
      throw error;
    }
  }

  /** A validated packet and its approval must describe the same pending request. */
  approveRun(
    state: RunState,
    approvalId: string,
    note?: string,
    opts?: ApprovalCommitOptions,
  ): void {
    const pending = this.requireOpenApproval(state, approvalId);
    if (pending.category === 'A5') {
      throw new Error('A5 requires approveFinalConclusions and cannot use a caller-supplied publication');
    }
    if (opts?.packet_sha256 !== undefined && opts.packet_sha256 !== pending.packet_sha256) {
      throw new Error('approval_packet_sha256 mismatch');
    }
    const { binding } = readApprovalPacket(this.repoRoot, state, approvalId);
    this.#commitApproval(state, binding, note, opts);
  }

  /** Only the conclusion consumer may select A5 artifacts and commit guards.
   * Load it on demand to keep ordinary state operations independent of it. */
  async approveFinalConclusions(state: RunState, approvalId: string, packetSha256: string, note?: string) {
    const { prepareFinalConclusionsApproval } = await import('./orch-tools/final-conclusions.js');
    const pending = this.requireOpenApproval(state, approvalId);
    if (pending.category !== 'A5') throw invalidParams('Expected a pending A5 request.');
    this.assertNoPriorFinalApproval(state);
    this.assertPendingConclusionUnchanged(state);
    const { binding, packetBytes } = readApprovalPacket(this.repoRoot, state, approvalId);
    if (packetSha256 !== binding.packet_sha256) throw invalidParams('approval_packet_sha256 mismatch');
    const receipt = finalIntegrityReceipt(this.repoRoot, binding, pending.requested_at);
    const original = { ...state };
    const check = () => {
      if (this.checkStopPause()) throw new Error('Cannot approve A5 while the project is stopped or paused');
      if (this.isApprovalBudgetExhausted(original)) throw new Error('A5 approval budget exhausted');
      if (!isDeepStrictEqual(receipt, finalIntegrityReceipt(this.repoRoot, binding, pending.requested_at))) {
        throw new McpError('INTEGRITY_RECEIPT_REQUIRED', 'The A5 integrity receipt changed during approval.');
      }
    };
    check();
    const { publication, final_conclusions_path, final_conclusions_uri, final_conclusions_sha256 } = prepareFinalConclusionsApproval({
      projectRoot: this.repoRoot, state, approvalId, packetBytes, note,
    });
    this.#commitApproval(state, binding, note, {
      state_note: `final conclusions ${approvalId} granted`,
      details: {
        final_conclusions_path, final_conclusions_uri, final_conclusions_sha256,
        integrity_receipt_sha256: createHash('sha256').update(JSON.stringify(sortKeysRecursive(receipt))).digest('hex'),
        integrity_receipt_timestamp_utc: receipt.timestamp_utc,
      },
      artifact_updates: { final_conclusions_v1: final_conclusions_path },
      publication,
    }, check);
    return { final_conclusions_path, final_conclusions_uri };
  }

  #commitApproval(
    state: RunState, binding: ReturnType<typeof readApprovalPacket>['binding'], note?: string,
    opts?: ApprovalCommitOptions, checkFinal?: () => void,
  ): void {
    const pending = state.pending_approval!;
    const approvalId = binding.approval_id;
    this.commitBeforeExpiry(state, guard => {
      const entry: ApprovalHistoryEntry = {
        ts: utcNowIso(),
        approval_id: approvalId,
        category: pending.category,
        decision: 'approved',
        note: note ?? '',
        packet_sha256: binding.packet_sha256,
      };
      state.approval_history = [...state.approval_history, entry];
      state.gate_satisfied = { ...state.gate_satisfied, [pending.category]: approvalId };
      state.pending_approval = null;
      state.checkpoints = { ...state.checkpoints, last_checkpoint_at: utcNowIso() };
      if (opts?.artifact_updates) state.artifacts = { ...state.artifacts, ...opts.artifact_updates };
      const event = {
        details: {
          approval_id: approvalId,
          category: pending.category,
          packet_sha256: binding.packet_sha256,
          note: note ?? '',
          ...(opts?.details ?? {}),
        },
        commit_guard: () => {
          opts?.publication?.check();
          checkFinal?.();
          guard();
        },
        before_commit: () => {
          if (!checkFinal) verifyIntegrityReceipt(this.repoRoot, binding);
          opts?.publication?.publish(() => { checkFinal?.(); guard(); });
        },
        on_commit_failure: opts?.publication?.cleanup,
      };
      const notes = opts?.state_note ?? `approval ${approvalId} granted`;
      if (checkFinal) {
        state.run_status = 'completed';
        state.notes = notes;
        this.#saveStateWithLedger(state, 'approval_approved', { ...event, step_id: state.current_step?.step_id ?? null }, true);
      } else {
        this.transitionStatus(state, opts?.final_status ?? 'running', { ...event, notes, eventType: 'approval_approved' });
      }
    });
  }

  /** Reject a pending request. A native retry refusal ends the attempt. */
  rejectRun(
    state: RunState,
    approvalId: string,
    note?: string,
  ): void {
    if (state.pending_approval?.category === 'A5') {
      this.#endFinalRequest(state, approvalId, note);
      return;
    }
    if (state.run_status !== 'awaiting_approval') {
      throw new Error(
        `cannot reject: current status is '${state.run_status}', expected 'awaiting_approval'`,
      );
    }
    const pending = state.pending_approval;
    if (!pending || pending.approval_id !== approvalId) {
      throw new Error(
        `approval_id mismatch: expected '${pending?.approval_id}', got '${approvalId}'`,
      );
    }


    const entry: ApprovalHistoryEntry = {
      ts: utcNowIso(),
      approval_id: approvalId,
      category: pending.category,
      decision: 'rejected',
      note: note ?? '',
    };
    state.approval_history.push(entry);
    state.pending_approval = null;

    // A refusal after a previous attempt cannot be resumed as if that
    // attempt were a paused child. Release the project for a different id.
    const terminal = pending.category === 'A3' && !!state.artifacts?.native_execution_status;
    this.transitionStatus(state, terminal ? 'rejected' : 'paused', {
      notes: `rejected ${approvalId}${note ? ': ' + note : ''}`,
      details: { approval_id: approvalId, category: pending.category, note: note ?? '', ...(terminal ? { terminal } : {}) },
      eventType: 'approval_rejected',
      ...(terminal ? {} : { pause_sentinel: 'write' as const }),
    });
  }

  /** An A5 refusal ends the request, never the completed computation.
   * A stale packet can be retired. Only the pause owned by this exact
   * request may be lifted. Block and escalate retain the expired request. */
  #endFinalRequest(
    state: RunState, approvalId: string, note = '', timeout?: 'block' | 'escalate' | 'reject',
  ): void {
    this.assertPendingSnapshot(state);
    this.assertPendingConclusionUnchanged(state);
    const pending = state.pending_approval!;
    if (approvalId !== pending.approval_id) throw new Error('approval_id mismatch for pending A5');
    this.assertNoPriorFinalApproval(state);
    if (state.approval_history?.some(entry => entry.category === 'A5' && entry.approval_id === approvalId)) {
      throw new Error('This A5 request already has a decision. Reconcile state and ledger before retrying.');
    }
    const paused = state.run_status === 'paused' && state.paused_from_status === 'awaiting_approval';
    if (!paused && !['awaiting_approval', 'blocked', 'needs_recovery'].includes(state.run_status)) {
      throw new Error(`Cannot end an A5 request from ${state.run_status}`);
    }
    const content = paused ? approvalPauseContent(state, this.repoRoot) : null;
    const original = { ...state };
    const status = timeout === 'block' ? 'blocked' : timeout === 'escalate' ? 'needs_recovery' : 'completed';
    try {
      if (status === 'completed') {
        state.approval_history = [...(state.approval_history ?? []), {
          ts: utcNowIso(), approval_id: approvalId, category: 'A5', packet_sha256: pending.packet_sha256,
          decision: timeout ? 'timeout_rejected' : 'rejected',
          note: timeout ? `auto-rejected: timed out at ${pending.timeout_at}` : note,
        }];
        state.pending_approval = null;
      }
      delete state.paused_from_status;
      state.run_status = status;
      state.notes = timeout ? `approval ${approvalId} timed out (${timeout})`
        : `rejected ${approvalId}${note ? ': ' + note : ''}`;
      this.#saveStateWithLedger(state, timeout ? 'approval_timeout' : 'approval_rejected', {
        step_id: state.current_step?.step_id ?? null,
        details: {
          approval_id: approvalId, category: 'A5', packet_sha256: pending.packet_sha256, to: status,
          ...(timeout ? { policy_action: timeout, timeout_at: pending.timeout_at } : { note }),
        },
        ...(content ? { pause_sentinel: { action: 'remove', content } } : {}),
        commit_guard: () => { if (content) this.assertPauseSentinel(content); },
      }, true);
    } catch (error) {
      Object.assign(state, original);
      throw error;
    }
  }

  private assertPauseSentinel(content: string): void {
    const file = path.join(this.repoRoot, '.pause');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(file, 'utf8') !== content) {
      throw new Error('Request identity does not match the pause sentinel');
    }
  }

  pauseRun(state: RunState, note?: string): void {
    if (state.run_id) assertWritableRunId(this.repoRoot, state.run_id);
    if (state.run_status === 'rejected') throw new Error('Cannot pause a rejected run');
    if (isTerminalComputation(state)) {
      throw new Error('Cannot pause a terminal native computation. Start a fresh run.');
    }
    if (state.pending_approval) {
      this.assertPendingSnapshot(state);
      const content = approvalPauseContent(state, this.repoRoot);
      const check = () => readApprovalPacket(this.repoRoot, state, state.pending_approval!.approval_id);
      if (state.run_status === 'paused' && state.paused_from_status === 'awaiting_approval') {
        check();
        this.assertPauseSentinel(content);
        return;
      }
      if (state.run_status !== 'awaiting_approval') throw new Error('Cannot pause a blocked pending_approval');
      check();
      const original = { ...state };
      state.paused_from_status = 'awaiting_approval';
      state.run_status = 'paused';
      state.notes = note ?? 'paused while awaiting approval';
      try {
        this.saveStateWithLedger(state, 'paused', {
          step_id: state.current_step?.step_id ?? null,
          details: { note: note ?? '', approval_id: state.pending_approval.approval_id },
          pause_sentinel: { action: 'write', content },
          commit_guard: check,
        });
      } catch (error) {
        delete state.paused_from_status;
        Object.assign(state, original);
        throw error;
      }
      return;
    }
    if (state.run_status !== 'paused') state.paused_from_status = state.run_status;
    state.run_status = 'paused';
    state.notes = note ?? 'paused by user';
    this.saveStateWithLedger(state, 'paused', {
      step_id: state.current_step?.step_id ?? null,
      details: { note: note ?? '' },
      pause_sentinel: 'write',
    });
  }

  /** A paused approval is a return to waiting, never an execution grant.
   * True native step pauses are not continuations, even with --force. */
  resumeRun(state: RunState, opts?: { note?: string; force?: boolean }): void {
    if (state.run_id) assertWritableRunId(this.repoRoot, state.run_id);
    if (state.run_status === 'rejected') throw new Error('cannot resume a rejected run, including --force');
    const nativeStatusRef = state.artifacts?.native_execution_status;
    const nativePath = nativeStatusRef ? resolveEvidencePath(this.repoRoot, nativeStatusRef) : null;
    const nativeStatus = nativePath ? JSON.parse(fs.readFileSync(nativePath, 'utf-8')) : null;
    const pausedApproval = state.run_status === 'paused' && state.paused_from_status === 'awaiting_approval';
    // A project paused by an earlier client after completion may return
    // to its terminal status only. It must never become an active run.
    const restoreTerminal = state.run_status === 'paused' && !state.pending_approval
      && ['completed', 'failed'].includes(state.paused_from_status ?? '')
      && nativeStatus?.status === state.paused_from_status && nativeStatus?.run_id === state.run_id
      && nativeStatus.active_child === null;
    if (isTerminalComputation(state)) {
      throw new Error('Cannot resume a terminal native computation, including --force.');
    }
    if (nativeStatusRef && !restoreTerminal && (nativeStatus?.status === 'paused' || (state.run_status === 'paused'
      && (!pausedApproval || nativeStatus?.run_id !== state.run_id || nativeStatus.active_child || !['awaiting_approval', 'completed', 'failed'].includes(nativeStatus.status))))) {
      throw new Error('paused native computation: continuation in place is unsupported, including --force; use nullius abandon --run-id <run_id> before starting a new computation');
    }
    if (state.pending_approval || pausedApproval) {
      if (!pausedApproval || !state.pending_approval || opts?.force) {
        throw new Error('cannot resume: pending_approval requires its original pause and does not allow --force');
      }
      this.assertPendingSnapshot(state);
      const pending = state.pending_approval;
      const content = approvalPauseContent(state, this.repoRoot);
      this.assertPauseSentinel(content);
      readApprovalPacket(this.repoRoot, state, pending.approval_id);
      if (pending.timeout_at !== null && !Number.isFinite(Date.parse(pending.timeout_at))) {
        throw new Error('cannot resume: invalid pending approval timeout_at');
      }
      if (this.enforceApprovalTimeout(state)) throw new ApprovalExpired(state.notes);
      this.commitBeforeExpiry(state, guard => {
        delete state.paused_from_status;
        state.run_status = 'awaiting_approval';
        state.notes = opts?.note ?? `awaiting approval ${pending.approval_id}`;
        state.checkpoints = { ...state.checkpoints, last_checkpoint_at: utcNowIso() };
        this.saveStateWithLedger(state, 'resumed', {
          step_id: state.current_step?.step_id ?? null,
          details: { note: opts?.note ?? '', approval_id: pending.approval_id, to: 'awaiting_approval' },
          pause_sentinel: { action: 'remove', content },
          commit_guard: guard,
        });
      });
      return;
    }
    // Guard against resume from terminal/idle without force (matching Python cmd_resume L763-764)
    if (['idle', 'completed', 'failed'].includes(state.run_status) && !opts?.force) {
      throw new Error(
        `cannot resume from status=${state.run_status} (use start or --force)`,
      );
    }
    // Restore original status from paused_from_status (matching Python cmd_resume L766-767)
    const restored = state.paused_from_status;
    delete state.paused_from_status;
    state.run_status = restored ?? 'running';
    state.notes = opts?.note ?? 'resumed by user';
    // Checkpoint heartbeat on resume (matching Python cmd_resume L769)
    state.checkpoints.last_checkpoint_at = utcNowIso();
    // Persist directly (bypass transitionStatus — Python does not validate transitions on resume)
    this.saveStateWithLedger(state, 'resumed', {
      step_id: state.current_step?.step_id ?? null,
      details: { note: opts?.note ?? '', to: state.run_status },
      pause_sentinel: 'remove',
    });
  }

  // ─── Sentinel file management (Stage 3b) ───

  /** Check for .pause / .stop sentinel files at repo root.
   *  Matches Python _check_stop_pause (orchestrator_cli.py L1675-1680). */
  checkStopPause(): 'stop' | 'pause' | null {
    if (fs.existsSync(path.join(this.repoRoot, '.stop'))) return 'stop';
    if (fs.existsSync(path.join(this.repoRoot, '.pause'))) return 'pause';
    return null;
  }

  /** Write .pause sentinel file at repo root (matching Python cmd_pause L732).
   *  Durable: writeBytesAtomicDurable does file fsync + parent-dir fsync so
   *  the sentinel survives crash between create and the next OS flush. */
  writePauseSentinel(): void {
    writeBytesAtomicDurable(path.join(this.repoRoot, '.pause'), 'paused\n');
  }

  /** Remove .pause sentinel file at repo root (best-effort, matching Python cmd_resume L760-761). */
  removePauseSentinel(): void {
    try {
      const p = path.join(this.repoRoot, '.pause');
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch { /* best-effort */ }
  }

  /** Generate the next approval ID for a category (matching Python next_approval_id). */
  nextApprovalId(state: RunState, category: string): string {
    const seq = (state.approval_seq[category] ?? 0) + 1;
    state.approval_seq[category] = seq;
    return `${category}-${String(seq).padStart(4, '0')}`;
  }

  private assertNoPriorFinalApproval(state: RunState): void {
    if (state.gate_satisfied?.A5 || state.artifacts?.final_conclusions_v1
      || state.approval_history?.some(entry => entry.category === 'A5' && entry.decision === 'approved')) {
      throw new Error('This run already has a final decision. Use a new run for another claim.');
    }
  }

  /** orch_run_request_approval: Create a pending approval gate.
   *  Matches Python _request_approval state-mutation logic.
   *  Packet rendering is caller responsibility; only packet_path is recorded. */
  requestApproval(
    state: RunState,
    category: string,
    opts: {
      plan_step_ids?: string[];
      packet_path: string;
      note?: string;
      force?: boolean;
      allow_completed?: boolean;
      replace_pending?: boolean;
      packet_sha256?: string;
      before_commit?: () => void;
      commit_guard?: () => void;
      on_commit_failure?: () => void;
    },
  ): string {
    if (state.pending_approval && (state.pending_approval.category === 'A5' || category === 'A5'
      || (!opts.force && !opts.replace_pending))) {
      throw new Error(
        `already awaiting approval: ${state.pending_approval.approval_id}`,
      );
    }
    const allowCompleted = opts.allow_completed === true && state.run_status === 'completed';
    if (category === 'A5') this.assertNoPriorFinalApproval(state);
    if (category === 'A5' && (!allowCompleted || this.checkStopPause() || this.isApprovalBudgetExhausted(state))) {
      throw new Error('A5 requires a completed computation without a pause, stop or exhausted approval budget');
    }
    const replacePending = opts.replace_pending === true && state.run_status === 'awaiting_approval' && state.pending_approval?.category === category;
    if (state.run_status !== 'running' && !allowCompleted && !replacePending) {
      throw new Error(
        `cannot request approval: current status is '${state.run_status}', expected 'running'`,
      );
    }

    const original = category === 'A5' ? { ...state, approval_seq: { ...state.approval_seq } } : null;
    const policy = this.readPolicy();
    const policyKey = getApprovalPolicyKey(category) ?? category;
    const timeoutCfg = policy.timeouts?.[policyKey] ?? { timeout_seconds: 86400, on_timeout: 'block' };
    const timeoutSeconds = timeoutCfg.timeout_seconds ?? 0;
    const onTimeout = timeoutCfg.on_timeout ?? 'block';

    const requestedAt = utcNowIso();
    let timeoutAt: string | null = null;
    if (timeoutSeconds > 0) {
      const deadline = new Date(new Date(requestedAt).getTime() + timeoutSeconds * 1000);
      timeoutAt = deadline.toISOString().replace(/\.\d{3}Z$/, 'Z');
    }

    const stepIds = (opts.plan_step_ids ?? []).filter((s) => s.trim());
    if (stepIds.length === 0 && state.current_step?.step_id) {
      stepIds.push(state.current_step.step_id);
    }

    const approvalId = this.nextApprovalId(state, category);
    state.pending_approval = {
      approval_id: approvalId,
      category,
      plan_step_ids: stepIds,
      requested_at: requestedAt,
      timeout_at: timeoutAt,
      on_timeout: onTimeout,
      packet_path: opts.packet_path,
      ...(opts.packet_sha256 ? { packet_sha256: opts.packet_sha256 } : {}),
    };
    state.notes = opts.note ?? `awaiting approval ${approvalId}`;

    if (original) {
      let published = false;
      try {
        this.transitionStatus(state, 'awaiting_approval', {
          eventType: 'approval_requested',
          details: { approval_id: approvalId, category, packet_path: opts.packet_path, packet_sha256: opts.packet_sha256,
            ...(opts.note ? { note: opts.note } : {}) },
          before_commit: () => { opts.before_commit?.(); published = true; },
          commit_guard: () => {
            opts.commit_guard?.();
            if (this.checkStopPause()) throw new Error('Cannot request A5 while the project is stopped or paused');
            if (published) readApprovalPacket(this.repoRoot, state, approvalId);
          },
          on_commit_failure: opts.on_commit_failure,
        });
      } catch (error) {
        Object.assign(state, original);
        throw error;
      }
    } else if (replacePending) {
      this.saveStateWithLedger(state, 'approval_requested', {
        details: { approval_id: approvalId, category, packet_path: opts.packet_path, replaced_pending: true },
        before_commit: opts.before_commit,
        commit_guard: opts.commit_guard, on_commit_failure: opts.on_commit_failure,
      });
    } else {
      this.transitionStatus(state, 'awaiting_approval', {
        details: { approval_id: approvalId, category, packet_path: opts.packet_path },
        eventType: 'approval_requested', before_commit: opts.before_commit,
        commit_guard: opts.commit_guard, on_commit_failure: opts.on_commit_failure,
      });
    }

    return approvalId;
  }

  // ─── Enforcement operations (Stage 3b) ───

  /** Enforce approval timeout with side effects.
   *  Returns the on_timeout action string if timed out, or null if not.
   *  Matches Python check_approval_timeout (orchestrator_state.py L702-766). */
  enforceApprovalTimeout(state: RunState): string | null {
    const pending = state.pending_approval;
    if (!pending || !this.isApprovalTimedOut(state)) return null;
    const onTimeout = pending.on_timeout === 'reject' || pending.on_timeout === 'escalate' ? pending.on_timeout : 'block';
    const approvalId = pending.approval_id;
    if ((onTimeout === 'block' && state.run_status === 'blocked')
      || (onTimeout === 'escalate' && state.run_status === 'needs_recovery')) return onTimeout;

    if (pending.category === 'A5') {
      this.#endFinalRequest(state, approvalId, '', onTimeout);
      return onTimeout;
    }

    const paused = state.run_status === 'paused' && state.paused_from_status === 'awaiting_approval';
    const content = paused ? approvalPauseContent(state, this.repoRoot) : null;
    const original = { ...state };
    if (content) {
      this.assertPauseSentinel(content);
      readApprovalPacket(this.repoRoot, original, approvalId);
      delete state.paused_from_status;
    }

    if (onTimeout === 'reject') {
      state.pending_approval = null;
      state.run_status = 'rejected';
      state.notes = `approval ${approvalId} timed out — auto-rejected`;
      state.approval_history.push({
        ts: utcNowIso(),
        approval_id: approvalId,
        category: pending.category,
        decision: 'timeout_rejected',
        note: `auto-rejected: timed out at ${pending.timeout_at}`,
      });
    } else if (onTimeout === 'escalate') {
      state.run_status = 'needs_recovery';
      state.notes = `approval ${approvalId} timed out — escalated`;
    } else {
      // 'block' (default)
      state.run_status = 'blocked';
      state.notes = `approval ${approvalId} timed out — blocked`;
    }

    this.saveStateWithLedger(state, 'approval_timeout', {
      ...(content ? {
        pause_sentinel: { action: 'remove' as const, content },
        commit_guard: () => {
          this.assertPauseSentinel(content);
          readApprovalPacket(this.repoRoot, original, approvalId);
        },
      } : {}),
      step_id: state.current_step?.step_id ?? null,
      details: {
        approval_id: approvalId,
        policy_action: onTimeout,
        timeout_at: pending.timeout_at,
      },
    });

    return onTimeout;
  }

  /** Enforce approval budget with side effects.
   *  Returns true if budget is exhausted (and state is updated), false otherwise.
   *  Matches Python check_approval_budget (orchestrator_state.py L769-814). */
  enforceApprovalBudget(state: RunState): boolean {
    const policy = this.readPolicy();
    const maxApprovals = policy.budgets?.max_approvals ?? 0;
    if (maxApprovals <= 0) return false;

    const granted = state.approval_history.filter(
      (h) => h.decision === 'approved',
    ).length;
    if (granted < maxApprovals) return false;

    // Keep the pending identity (including any owned pause) available for
    // explicit refusal. The approval path checks the live budget under lock.
    if (state.pending_approval?.category === 'A5') return true;

    state.run_status = 'blocked';
    state.notes = `approval budget exhausted (${granted}/${maxApprovals})`;
    if (state.pending_approval) {
      state.pending_approval = null;
    }

    this.saveStateWithLedger(state, 'approval_budget_exhausted', {
      step_id: state.current_step?.step_id ?? null,
      details: { granted, max_approvals: maxApprovals },
    });

    return true;
  }

  /** Full checkpoint command.
   *  Validates checkpoint eligibility, enforces approval guards, and syncs step progress.
   *  Includes _sync_plan_current_step integration (Stage 3c). */
  checkpoint(
    state: RunState,
    opts?: {
      step_id?: string;
      step_title?: string;
      note?: string;
      force?: boolean;
    },
  ): { action?: string } {
    // Status guard
    const allowed: RunStatus[] = ['running', 'paused', 'awaiting_approval'];
    if (!allowed.includes(state.run_status) && !opts?.force) {
      throw new Error(
        `refusing checkpoint in status=${state.run_status} (use --force)`,
      );
    }

    // Timeout enforcement (C-01)
    const timeoutAction = this.enforceApprovalTimeout(state);
    if (timeoutAction) {
      return { action: `approval_timeout:${timeoutAction}` };
    }

    // Budget enforcement (C-01)
    if (this.enforceApprovalBudget(state)) {
      return { action: 'budget_exhausted' };
    }

    // Step tracking
    if (opts?.step_id || opts?.step_title) {
      const stepId = opts.step_id ?? state.current_step?.step_id ?? 'STEP';
      const title = opts.step_title ?? state.current_step?.title ?? '';
      state.current_step = { step_id: stepId, title, started_at: utcNowIso() };
    }

    // Plan step sync (matching Python _sync_plan_current_step)
    if (opts?.step_id && state.plan && isDict(state.plan)) {
      this.syncPlanCurrentStep(state, opts.step_id, opts.step_title ?? '');
    }

    // Timestamp
    state.checkpoints.last_checkpoint_at = utcNowIso();

    // Persist
    this.saveStateWithLedger(state, 'checkpoint', {
      step_id: state.current_step?.step_id ?? null,
      details: { note: opts?.note ?? '' },
    });

    return {};
  }

  // ─── Plan validation + derivation (Stage 3c) ───

  /** Path to plan.md within .nullius dir. */
  get planMdPath(): string {
    return path.join(this.dir, PLAN_MD_FILENAME);
  }

  /** Relative path to plan.md from repoRoot (matching Python plan_md_path().relative_to(repo_root)).
   *  Falls back to absolute path if plan.md is outside repoRoot (e.g. NULLIUS_CONTROL_DIR override). */
  get planMdRelativePath(): string {
    const p = this.planMdPath;
    const rel = path.relative(this.repoRoot, p);
    // If relative path escapes repo root, return absolute
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return p;
    return rel;
  }

  /** Validate plan structure and branching cross-field invariants.
   *  Matches Python validate_plan (orchestrator_state.py L270-371).
   *  Throws on invalid. */
  validatePlan(plan: Record<string, unknown>): void {
    // §1a — Schema validation (matching Python _schema_validate recursive coverage)
    const schemaErrors = schemaValidate(plan, PLAN_SCHEMA, 'plan', PLAN_SCHEMA);
    if (schemaErrors.length > 0) {
      throw new Error('plan schema validation failed:\n' + schemaErrors.slice(0, 15).join('\n'));
    }

    // §1b — Branching cross-field invariants (matching Python L281-371)
    const branching = plan.branching;
    if (branching === undefined || branching === null) return;
    if (typeof branching !== 'object' || Array.isArray(branching)) {
      throw new Error('plan.branching must be an object or null');
    }
    const br = branching as Record<string, unknown>;

    // Collect step_ids
    const stepIds = new Set<string>();
    if (Array.isArray(plan.steps)) {
      for (const s of plan.steps) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
        const sid = String((s as Record<string, unknown>).step_id ?? '').trim();
        if (sid) stepIds.add(sid);
      }
    }

    const decisions = br.decisions;
    if (!Array.isArray(decisions)) return;

    const activePairs: Array<[string, string]> = [];
    const seenDecisionIds = new Set<string>();

    for (const dec of decisions) {
      if (!dec || typeof dec !== 'object' || Array.isArray(dec)) continue;
      const d = dec as Record<string, unknown>;

      // 1. decision_id uniqueness
      const decisionId = String(d.decision_id ?? '').trim();
      if (decisionId) {
        if (seenDecisionIds.has(decisionId)) {
          throw new Error(`duplicate branch_decision decision_id: ${decisionId}`);
        }
        seenDecisionIds.add(decisionId);
      }

      // 2. decision.step_id reference integrity
      const decisionStepId = String(d.step_id ?? '').trim();
      if (decisionStepId && !stepIds.has(decisionStepId)) {
        throw new Error(
          `branch_decision ${decisionId}: step_id '${decisionStepId}' not found in plan.steps`,
        );
      }

      // 3. branch_id uniqueness within decision
      const branches = Array.isArray(d.branches) ? d.branches : [];
      const branchesDicts = branches.filter(
        (b): b is Record<string, unknown> => !!b && typeof b === 'object' && !Array.isArray(b),
      );
      const seenBranchIds = new Set<string>();
      for (const branch of branchesDicts) {
        const bid = String(branch.branch_id ?? '').trim();
        if (!bid) continue;
        if (seenBranchIds.has(bid)) {
          throw new Error(`branch_decision ${decisionId}: duplicate branch_id: ${bid}`);
        }
        seenBranchIds.add(bid);
      }

      // 4. decision.active_branch_id → must point to existing active branch
      const activeDec = d.active_branch_id;
      if (activeDec !== undefined && activeDec !== null) {
        const s = String(activeDec).trim();
        if (!s) {
          throw new Error(
            `branch_decision ${decisionId || '(missing)'}: active_branch_id must be non-empty or null`,
          );
        }
        let target: Record<string, unknown> | null = null;
        for (const branch of branchesDicts) {
          if (String(branch.branch_id ?? '').trim() === s) {
            target = branch;
            break;
          }
        }
        if (!target) {
          throw new Error(
            `branch_decision ${decisionId}: active_branch_id '${s}' not found in branches`,
          );
        }
        if (String(target.status ?? '').trim() !== 'active') {
          throw new Error(
            `branch_decision ${decisionId}: active_branch_id '${s}' must have status 'active'`,
          );
        }
      }

      // 5. Single active branch constraint
      const activeInDec = branchesDicts
        .filter((b) => String(b.status ?? '').trim() === 'active')
        .map((b) => String(b.branch_id ?? '').trim())
        .filter((x) => x);

      if (activeInDec.length > 1) {
        throw new Error(
          `branch_decision ${decisionId}: multiple active branches: ${[...activeInDec].sort().join(', ')}`,
        );
      }

      // 6. Active branch ↔ decision.active_branch_id consistency
      if (activeInDec.length === 1) {
        const bid = activeInDec[0];
        if (String(d.active_branch_id ?? '').trim() !== bid) {
          throw new Error(
            `branch_decision ${decisionId}: branch '${bid}' marked active but decision.active_branch_id is '${d.active_branch_id ?? ''}'`,
          );
        }
        activePairs.push([decisionId, bid]);
      }
    }

    // 7. Global branching.active_branch_id
    const activeGlobal = br.active_branch_id;
    if (activeGlobal !== undefined && activeGlobal !== null) {
      const s = String(activeGlobal).trim();
      if (!s) {
        throw new Error('plan.branching.active_branch_id must be non-empty or null');
      }
      if ((s.match(/:/g) ?? []).length !== 1) {
        throw new Error(
          "plan.branching.active_branch_id must be a composite '<decision_id>:<branch_id>'",
        );
      }
      const [did, bid] = s.split(':', 2).map((p) => p.trim());
      if (!did || !bid) {
        throw new Error(
          "plan.branching.active_branch_id must be a composite '<decision_id>:<branch_id>'",
        );
      }
      if (activePairs.length === 0) {
        throw new Error(
          "plan.branching.active_branch_id is set but no branch candidate has status 'active' (decision.active_branch_id mismatch)",
        );
      }
      if (!activePairs.some(([d, b]) => d === did && b === bid)) {
        throw new Error(
          `plan.branching.active_branch_id '${s}' points to a branch that is not active in its decision`,
        );
      }
    }
  }

  /** Render plan to Markdown string.
   *  Matches Python render_plan_md (orchestrator_state.py L390-475). */
  renderPlanMd(plan: Record<string, unknown>): string {
    let steps = plan.steps;
    if (!Array.isArray(steps)) steps = [];

    const branching = (typeof plan.branching === 'object' && plan.branching !== null && !Array.isArray(plan.branching))
      ? plan.branching as Record<string, unknown>
      : null;

    const runId = plan.run_id ?? null;
    const workflowId = plan.workflow_id ?? null;
    const updatedAt = plan.updated_at ?? null;

    const lines: string[] = [];
    lines.push('# Plan (derived view)');
    lines.push('');
    lines.push(`- Run: ${runId || '(unknown)'}`);
    lines.push(`- Workflow: ${workflowId || '(unknown)'}`);
    if (updatedAt) {
      lines.push(`- Updated: ${updatedAt}`);
    }
    lines.push('');
    lines.push('SSOT: `.nullius/state.json#/plan`');
    lines.push('');
    lines.push('## Steps');
    lines.push('');

    let idx = 0;
    for (const rawStep of steps as unknown[]) {
      idx++;
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const step = rawStep as Record<string, unknown>;
      const stepId = String(step.step_id || '').trim();
      const desc = String(step.description || '').trim();
      const status = String(step.status || '').trim();
      let approvals = step.expected_approvals;
      if (!Array.isArray(approvals)) approvals = [];
      const approvalsStr = (approvals as unknown[])
        .filter((a) => a)
        .map((a) => String(a))
        .join(', ') || '-';
      lines.push(`${idx}. [${status || 'pending'}] ${stepId} — ${desc}`);
      lines.push(`   - expected_approvals: ${approvalsStr}`);
      const outs = step.expected_outputs;
      if (Array.isArray(outs) && outs.length > 0) {
        lines.push('   - expected_outputs:');
        for (const o of outs) {
          if (o) lines.push(`     - ${o}`);
        }
      }
      const rec = String(step.recovery_notes || '').trim();
      if (rec) {
        lines.push(`   - recovery_notes: ${rec}`);
      }
      const task = isDict(step.task) ? step.task : null;
      if (task) {
        const taskKind = String(task.task_kind || '').trim();
        const taskIntent = String(task.task_intent || '').trim();
        const taskTitle = String(task.title || '').trim();
        const taskCapabilities = task.required_capabilities;
        const taskDependsOn = task.depends_on_task_ids;
        const taskExpectedArtifacts = task.expected_artifacts;
        const taskPreconditions = task.preconditions;
        if (taskKind) lines.push(`   - task_kind: ${taskKind}`);
        if (taskIntent) lines.push(`   - task_intent: ${taskIntent}`);
        if (taskTitle && taskTitle !== desc) lines.push(`   - task_title: ${taskTitle}`);
        if (Array.isArray(taskCapabilities) && taskCapabilities.length > 0) {
          lines.push(`   - task_required_capabilities: ${(taskCapabilities as unknown[]).map(item => String(item)).join(', ')}`);
        }
        if (Array.isArray(taskDependsOn) && taskDependsOn.length > 0) {
          lines.push(`   - task_depends_on: ${(taskDependsOn as unknown[]).map(item => String(item)).join(', ')}`);
        }
        if (Array.isArray(taskExpectedArtifacts) && taskExpectedArtifacts.length > 0) {
          lines.push('   - task_expected_artifacts:');
          for (const artifact of taskExpectedArtifacts as unknown[]) {
            if (artifact) lines.push(`     - ${String(artifact)}`);
          }
        }
        if (Array.isArray(taskPreconditions) && taskPreconditions.length > 0) {
          lines.push(`   - task_preconditions: ${(taskPreconditions as unknown[]).map(item => String(item)).join(', ')}`);
        }
      }
      const execution = isDict(step.execution) ? step.execution : null;
      if (execution) {
        const action = String(execution.action || '').trim();
        const tool = String(execution.tool || '').trim();
        const provider = String(execution.provider || '').trim();
        const degradeMode = String(execution.degrade_mode || '').trim();
        if (action) lines.push(`   - execution_action: ${action}`);
        if (tool) lines.push(`   - execution_tool: ${tool}`);
        if (provider) lines.push(`   - execution_provider: ${provider}`);
        const capabilities = execution.required_capabilities;
        if (Array.isArray(capabilities) && capabilities.length > 0) {
          lines.push(`   - required_capabilities: ${(capabilities as unknown[]).map(item => String(item)).join(', ')}`);
        }
        const dependsOn = execution.depends_on;
        if (Array.isArray(dependsOn) && dependsOn.length > 0) {
          lines.push(`   - depends_on: ${(dependsOn as unknown[]).map(item => String(item)).join(', ')}`);
        }
        if (degradeMode) lines.push(`   - degrade_mode: ${degradeMode}`);
      }
    }

    if (branching) {
      lines.push('');
      lines.push('## Branching');
      lines.push('');
      const active = String(branching.active_branch_id || '').trim() || '-';
      const maxPer = branching.max_branches_per_decision;
      const maxPerStr = maxPer !== undefined && maxPer !== null ? String(maxPer) : '-';
      lines.push(`- active_branch_id: ${active}`);
      lines.push(`- max_branches_per_decision: ${maxPerStr}`);

      const decisions = branching.decisions;
      if (Array.isArray(decisions) && decisions.length > 0) {
        lines.push('');
        lines.push('### Decisions');
        lines.push('');
        let didx = 0;
        for (const rawDec of decisions) {
          didx++;
          if (!rawDec || typeof rawDec !== 'object' || Array.isArray(rawDec)) continue;
          const dec = rawDec as Record<string, unknown>;
          const decisionId = String(dec.decision_id || '').trim() || 'DECISION';
          const title = String(dec.title || '').trim() || '(missing title)';
          const stepId = String(dec.step_id || '').trim() || '-';
          lines.push(`${didx}. ${decisionId} — ${title}`);
          lines.push(`   - step_id: ${stepId}`);
          lines.push(`   - max_branches: ${dec.max_branches}`);
          if (dec.cap_override !== undefined && dec.cap_override !== null) {
            lines.push(`   - cap_override: ${dec.cap_override}`);
          }
          const activeBranch = String(dec.active_branch_id || '').trim() || '-';
          lines.push(`   - active_branch_id: ${activeBranch}`);
          const decBranches = dec.branches;
          if (Array.isArray(decBranches) && decBranches.length > 0) {
            lines.push('   - branches:');
            for (const rawBr of decBranches) {
              if (!rawBr || typeof rawBr !== 'object' || Array.isArray(rawBr)) continue;
              const branch = rawBr as Record<string, unknown>;
              const bid = String(branch.branch_id || '').trim() || 'BRANCH';
              const label = String(branch.label || '').trim() || bid;
              const bStatus = String(branch.status || '').trim() || 'candidate';
              const bDesc = String(branch.description || '').trim() || '(missing description)';
              lines.push(`     - [${bStatus}] ${bid} — ${label}: ${bDesc}`);
            }
          }
        }
      }
    }

    lines.push('');
    return lines.join('\n');
  }

  /** Validate plan, render to Markdown, and durably + atomically write
   *  to .nullius/plan.md.
   *  Matches Python write_plan_md (orchestrator_state.py L478-495).
   *  Stage 1: writeBytesAtomicDurable persists the staged file with full
   *  file fsync + parent-dir fsync (so the staged bytes survive a crash
   *  before the commit). Stage 2: commitStagedFileWithRetry renames into
   *  place with a final parent-dir fsync. Returns relative path. */
  writePlanMd(plan: Record<string, unknown>, preRenderedContent?: string): string {
    this.validatePlan(plan);
    fs.mkdirSync(this.dir, { recursive: true });
    const content = preRenderedContent ?? this.renderPlanMd(plan);
    const p = this.planMdPath;
    const tmp = uniqueSiblingPath(p, 'tmp');
    writeBytesAtomicDurable(tmp, content);
    try {
      commitStagedFileWithRetry({
        stagedPath: tmp,
        finalPath: p,
        label: 'plan_md',
      });
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
      throw e;
    }
    return this.planMdRelativePath;
  }

  /** Sync plan.current_step_id to a new step.
   *  Matches Python _sync_plan_current_step (orchestrator_cli.py L1955-1999). */
  syncPlanCurrentStep(state: RunState, stepId: string, title: string): void {
    const plan = state.plan;
    if (!isDict(plan)) return;

    const now = utcNowIso();
    plan.updated_at = now;
    plan.current_step_id = String(stepId);

    let steps: unknown[] = plan.steps as unknown[];
    if (!Array.isArray(plan.steps)) {
      steps = [];
      plan.steps = steps;
    }

    let found = false;
    for (const rawStep of steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const step = rawStep as Record<string, unknown>;
      if (String(step.step_id) === String(stepId)) {
        found = true;
        if (step.status !== 'in_progress') {
          step.status = 'in_progress';
        }
        if (!step.started_at) {
          step.started_at = now;
        }
        step.completed_at = null;
        if (!step.description) {
          step.description = String(title).trim() || '(missing description)';
        }
      } else if (step.status === 'in_progress') {
        step.status = 'completed';
        if (!step.completed_at) {
          step.completed_at = now;
        }
      }
    }

    if (!found) {
      steps.push(
        makePlanStep(String(stepId), String(title), 'in_progress', now, null),
      );
    }
    // plan_md_path is derived and written on saveState / saveStateWithLedger
  }

  /** Sync a plan step to terminal status.
   *  Matches Python _sync_plan_terminal (orchestrator_cli.py L2002-2039). */
  syncPlanTerminal(state: RunState, stepId: string, title: string, status: string): void {
    const plan = state.plan;
    if (!isDict(plan)) return;

    const now = utcNowIso();
    plan.updated_at = now;

    let steps: unknown[] = plan.steps as unknown[];
    if (!Array.isArray(plan.steps)) {
      steps = [];
      plan.steps = steps;
    }

    let found = false;
    for (const rawStep of steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const step = rawStep as Record<string, unknown>;
      if (String(step.step_id) !== String(stepId)) continue;
      found = true;
      step.status = String(status);
      if (status === 'completed' || status === 'failed') {
        if (!step.completed_at) {
          step.completed_at = now;
        }
      }
      if (!step.description) {
        step.description = String(title).trim() || '(missing description)';
      }
    }

    if (!found) {
      steps.push(
        makePlanStep(
          String(stepId),
          String(title),
          String(status),
          null,
          (status === 'completed' || status === 'failed') ? now : null,
        ),
      );
    }
    // plan_md_path is derived and written on saveState / saveStateWithLedger
  }
}

/** Build a plan step object matching Python _plan_step (orchestrator_cli.py L1692-1717). */
function makePlanStep(
  stepId: string,
  description: string,
  status: string,
  startedAt: string | null,
  completedAt: string | null,
): Record<string, unknown> {
  const sid = stepId.trim() || 'STEP';
  const desc = description.trim() || '(missing description)';
  const st = status.trim() || 'pending';
  return {
    step_id: sid,
    description: desc,
    status: st,
    expected_approvals: [],
    expected_outputs: [],
    recovery_notes: '',
    started_at: startedAt,
    completed_at: completedAt,
  };
}

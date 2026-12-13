import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import {
  evaluateVerificationKernelGateV1, invalidParams, type ComputationResultV1,
} from '@nullius/shared';
import { makeRunArtifactUri } from '../computation/artifact-refs.js';
import { executionReceiptDigest, readExecutionHistory } from '../computation/execution-history.js';
import { sha256Text } from '../computation/io.js';
import { assertNoSymlinkComponents, resolveWithinRoot } from '../computation/path-safety.js';
import { assertComputationResultValid } from '../computation/result-schema.js';
import { notebookBodySections } from '../notebook-run-links.js';
import { checkNotebookResultLinks, localTarget } from '../notebook-result-links.js';
import { checkNotebookContentReview } from '../notebook-content-review.js';
import { validateResultRegistry } from '../result-registry.js';
import { runDirFor } from '../run-paths.js';
import { canonicalJson } from '../validity-ledger.js';
import { readVerificationIndex, resolveVerifiedRunArtifact, sha256Bytes } from './validation-chain-binding.js';

const text = z.string().trim().min(1);
const requirement = z.object({
  result_id: text, quantity_id: text, layer_id: text, criterion: text,
  disputed_dimensions: z.array(text).nonempty(),
  controls: z.array(z.object({
    id: text, change: text, expected: text, observed: text, artifact: text,
  }).strict()).nonempty(),
}).strict();
const candidate = z.object({
  statement: text, scope: text, purpose: text, limitations: text, independence: text,
  requirements: z.array(requirement).nonempty(),
  unresolved_dependencies: z.array(text).optional(),
}).strict();

export const dependencyLimit = 'Dependency/import closure is explicitly incomplete. This decision covers the declared evidence only, not environment completeness or portable reproduction.';

export function readClaim(projectRoot: string, relative: string) {
  if (path.isAbsolute(relative)) throw invalidParams('Use a project-relative claim file.');
  const file = resolveWithinRoot(projectRoot, relative, 'claim');
  assertNoSymlinkComponents(projectRoot, file, 'claim');
  if (!fs.lstatSync(file).isFile()) throw invalidParams('The claim must be a local file.');
  return candidate.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

type Gate = ReturnType<typeof evaluateVerificationKernelGateV1>;
type Index = ReturnType<typeof readVerificationIndex>;
const prose = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim();

function matchCheck(req: z.infer<typeof requirement>, row: { artifact_target: string | null; artifact_sha256: string },
  runDir: string, runId: string, projectRoot: string, checks: Index['decisive']) {
  if (!row.artifact_target) return;
  const output = makeRunArtifactUri(runId, path.relative(runDir, path.join(projectRoot, row.artifact_target)));
  return checks.find(({ binding }) => {
    if (binding.quantity_id !== req.quantity_id || binding.layer_id !== req.layer_id
      || !req.disputed_dimensions.every(dim => binding.disputed_dimensions.includes(dim))
      || !binding.input_refs.some(ref => ref.uri === output && ref.sha256 === row.artifact_sha256)
      || !binding.required_negative_control_ids.every(id => req.controls.some(control => control.id === id))) return false;
    // A named "pass" in a verdict is not a control record. Locate observations
    // in the very checker execution under review. Their meaning is for the reader.
    const logs = [binding.execution.stdout_ref, binding.execution.stderr_ref];
    return req.controls.every(control => {
      if (path.isAbsolute(control.artifact) || !binding.required_negative_control_ids.includes(control.id)) return false;
      const file = resolveWithinRoot(runDir, control.artifact, 'control evidence');
      return logs.some(ref => {
        const log = resolveVerifiedRunArtifact(runDir, runId, ref, 'control evidence');
        return log.filePath === file && !!log.bytes.toString('utf8').trim();
      });
    });
  });
}

function bindClaim(root: string, runDir: string, runId: string, result: ComputationResultV1,
  original: string, index: Index, claim: z.infer<typeof candidate>) {
  if (claim.unresolved_dependencies?.length) throw new Error('Resolve material dependencies before A5.');
  const history = readExecutionHistory(root, runId);
  const execution = history.observations[0];
  if (!execution || executionReceiptDigest(execution.computationResult) !== executionReceiptDigest(result)) {
    throw new Error('No active matching execution: ' + (history.excluded.find(e => e.run_id === runId)?.reason ?? runId));
  }
  const registry = validateResultRegistry(root);
  if (!registry.block_found || registry.issues.length || !registry.current.length
    || checkNotebookResultLinks(root, registry.current).status !== 'linked') {
    throw new Error('A5 requires current registered results with direct notebook links and valid sources.');
  }
  const review = checkNotebookContentReview(root);
  const notebook = fs.readFileSync(path.join(root, 'research_notebook.md'));
  if (review.status !== 'accepted' || !review.run_id || !review.evidence.length
    || review.reviewed_notebook_sha256 !== sha256Bytes(notebook) || review.sections_reviewed !== review.sections_total) {
    throw new Error('Current whole-notebook review required. ' + review.reason);
  }
  const sentence = prose(claim.statement);
  const sections = notebookBodySections(notebook.toString('utf8'));
  // A quotation may span sentences or contain abbreviations. Require both
  // boundaries so a matching substring of a negated assertion is insufficient.
  const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  const matches = sections.flatMap(section => section.prose.split('\n\n').flatMap(paragraph => {
    const body = prose(paragraph);
    const parts = [...segmenter.segment(body)];
    const ends = new Set(parts.map(part => part.index + part.segment.trimEnd().length));
    return parts.filter(({ index }) => body.startsWith(sentence, index) && ends.has(index + sentence.length))
      .map(() => section);
  }));
  if (matches.length !== 1 || sentence === prose(result.summary)) {
    throw new Error('Locate one scientific statement in the reviewed notebook body. An execution summary is insufficient.');
  }
  const links = matches[0]!.targets.map(localTarget);
  for (const { binding } of index.decisive) {
    for (const ref of binding.reference_provenance) {
      const { bytes } = resolveVerifiedRunArtifact(runDir, runId, ref, 'A5 reference snapshot');
      if (!bytes.length) throw new Error('Empty A5 reference snapshot.');
    }
  }
  const missing: string[] = [];
  const selected = claim.requirements.map(req => {
    const row = registry.current.find(item => item.result_id === req.result_id && item.run_id === runId);
    const check = row && !row.source && row.checked_workspace_inputs && links.includes(row.artifact_target)
      && matchCheck(req, row, runDir, runId, root, index.decisive);
    if (!check) {
      missing.push([req.result_id, req.quantity_id, req.layer_id, ...req.disputed_dimensions].join('/'));
      return null;
    }
    return { row, check: check.ref, references: check.binding.reference_provenance,
      control_logs: [check.binding.execution.stdout_ref, check.binding.execution.stderr_ref] };
  });
  if (missing.length) throw new Error(`Covered ${selected.length - missing.length}/${selected.length} requirements. Check result links, dimensions and control records for ${missing.join(', ')}.`);
  const content = {
    claim, run_id: runId, origin_event_id: execution.origin, source_sha256: sha256Text(original),
    verification_index_sha256: history.verificationHeads.get(runId), selected,
    ...(index.superseded.length ? { superseded: index.superseded } : {}),
    notebook: { sha256: review.reviewed_notebook_sha256, review_run_id: review.run_id, evidence: review.evidence },
    dependency_closure_status: index.decisive[0]!.binding.dependency_closure_status,
  };
  const binding = { content, sha256: sha256Text(canonicalJson(content)) };
  const summary = `Covered ${selected.length}/${selected.length} claim requirements. ${index.decisive.length} active decisive checks passed. ${dependencyLimit}`;
  return { gate: { decision: 'pass', summary } as const, binding, original, result };
}

export type ConclusionEvidence = ReturnType<typeof bindClaim>;
export function evaluateConclusion(projectRoot: string, runId: string, claim?: unknown): ConclusionEvidence | { gate: Gate; binding?: undefined } {
  try {
    const runDir = runDirFor(projectRoot, runId);
    const file = path.join(runDir, 'artifacts/computation_result_v1.json');
    assertNoSymlinkComponents(projectRoot, file, 'computation result');
    const original = fs.readFileSync(file, 'utf8');
    const result = assertComputationResultValid(JSON.parse(original));
    const index = readVerificationIndex({ projectRoot, runDir, runId, computationResult: result });
    const { subject, verdict, coverage, decisive } = index;
    if (decisive.some(({ check }) => check.status === 'failed' || check.status === 'blocked')) {
      return { gate: { decision: 'block', summary: 'At least one content-bound decisive check run failed or was blocked.' } };
    }
    if (!decisive.length || decisive.some(({ check }) => check.status !== 'passed')) {
      throw new Error('A5 requires conclusive decisive checks.');
    }
    const gate = evaluateVerificationKernelGateV1({ expected_run_id: runId, subject, verdict, coverage });
    if (gate.decision !== 'pass') return { gate };
    const counts = coverage.summary;
    if (counts.subjects_total !== 1 || counts.subjects_verified !== 1 || counts.subjects_failed
      || counts.subjects_partial || counts.subjects_not_attempted || counts.subjects_blocked
      || coverage.missing_decisive_checks.length || verdict.missing_decisive_checks.length) {
      throw new Error('Coverage counts or missing checks contradict one verified subject.');
    }
    if (!claim) throw new Error('Provide a supported scientific statement with --claim. ' + dependencyLimit);
    return bindClaim(projectRoot, runDir, runId, result, original, index, candidate.parse(claim));
  } catch (error) {
    return { gate: { decision: 'unavailable', summary: error instanceof Error ? error.message : String(error) } };
  }
}

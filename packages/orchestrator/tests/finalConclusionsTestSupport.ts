import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
import type { ComputationResultV1 } from '@nullius/shared';
import { runCli } from '../src/cli.js';
import { createRunArtifactRef } from '../src/computation/artifact-refs.js';
import * as notebook from '../src/notebook-content-review.js';
import { handleOrchRunApprove } from '../src/orch-tools/approval.js';
import { handleOrchRunExport } from '../src/orch-tools/control.js';
import { handleOrchRunStatus } from '../src/orch-tools/create-status-list.js';
import { handleOrchRunRequestFinalConclusions } from '../src/orch-tools/final-conclusions.js';
import { handleOrchRunRecordVerification } from '../src/orch-tools/verification.js';
import { RESULT_REGISTRY_END, RESULT_REGISTRY_START, setCurrentResult } from '../src/result-registry.js';
import { createManifest, createPythonStep, initRunState, markA3Satisfied, writeJson } from './executeManifestTestUtils.js';

export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8'));
export const makeTempProjectRoot = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conclusions-')));
export const emptyRegistry = [RESULT_REGISTRY_START, RESULT_REGISTRY_END, ''].join('\n');
export const statement = 'The integers from two through five sum to fourteen.';
const output = 'computation/result.json';
const resultId = 'inclusive-sum';
const controlId = 'omit-last';
const original = 'verification/definition.json';

const calculation = `import json
from pathlib import Path
start, stop = json.loads(Path('bounds.json').read_text())
values = list(range(start, stop))
Path('result.json').write_text(json.dumps(dict(values=values, total=sum(values), count=len(values))))
`;

// Reconstruct the inputs in reverse from the original inclusive definition.
// Preserve the rejected input and both values in the actual checker output.
const checker = `import argparse, hashlib, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--nullius-request')
p.add_argument('--nullius-verdict')
a = p.parse_args()
raw = Path(a.nullius_request).read_bytes()
r = json.loads(raw)
target, = r['output_targets']
data = Path(target['path']).read_bytes()
result = json.loads(data)
definition = json.loads(Path('${original}').read_bytes())
lo, hi = definition['first'], definition['last']
n = hi - lo + 1
expected = {'total': n * (lo + hi) // 2, 'count': n}
q = r['quantity_id']
def accepts(values, answer):
    return values[::-1] == [hi-i for i in range(n)] and answer == expected[q]
short = result['values'][:-1]
wrong = sum(short) if q == 'total' else len(short)
rejected = not accepts(short, wrong)
print(json.dumps(dict(input=short, expected=expected[q], actual=wrong, rejected=rejected)))
status = 'blocked' if 'units' in r['disputed_dimensions'] and 'units' not in definition else (
    'pass' if accepts(result['values'], result[q]) and rejected else 'fail')
verdict = dict(schema_version=1, request_sha256=hashlib.sha256(raw).hexdigest(), check_kind=r['check_kind'],
    status=status, summary=f'{q} check: {status}', quantity_id=q, layer_id=r['layer_id'],
    disputed_dimensions=r['disputed_dimensions'],
    consumed_output_observations=[dict(**target, sha256=hashlib.sha256(data).hexdigest())],
    negative_control_results=[dict(control_id='${controlId}', status='pass' if rejected else 'fail')])
Path(a.nullius_verdict).write_text(json.dumps(verdict))
raise SystemExit({'pass': 0, 'fail': 1, 'blocked': 2}[status])
`;

type Verification = Parameters<typeof handleOrchRunRecordVerification>[0];
type Check = { recorded: boolean; status: string; subject_status: string; check_run_uri: string; validation_chain_binding_uri: string };
export function requirement(check: Check) {
  const dir = path.posix.dirname(decodeURIComponent(check.check_run_uri.split('/artifact/')[1]!));
  return {
    result_id: resultId, quantity_id: 'total', layer_id: 'output', disputed_dimensions: ['value', 'endpoints'],
    criterion: 'Both endpoints and the exact integer sum must match the definition.',
    controls: [{
      id: controlId, change: 'Omit the last integer.', expected: 'Reject nine.',
      observed: 'Rejected nine in place of fourteen.', artifact: dir + '/checker_stdout.txt',
    }],
  };
}

export async function prepareCompletedRun(options: { omitLast?: boolean } = {}) {
  const projectRoot = makeTempProjectRoot();
  const runId = 'M-A5-1';
  const scope = { project_root: projectRoot, run_id: runId };
  const runDir = path.join(projectRoot, 'artifacts/runs', runId);
  const manager = initRunState(projectRoot, runId);
  markA3Satisfied(manager, 'A3-0001');
  const cli = async (...args: string[]) => {
    const stdout: string[] = [], stderr: string[] = [];
    const code = await runCli(args, { cwd: projectRoot, stdout: text => stdout.push(text), stderr: text => stderr.push(text) });
    expect(code, stderr.join('')).toBe(0);
    return stdout.join('');
  };
  const file = (relative: string) => path.join(runDir, relative);
  createPythonStep(runDir, 'sum.py', calculation);
  writeJson(file('computation/bounds.json'), [2, options.omitLast ? 5 : 6]);
  writeJson(file(original), { first: 2, last: 5 });
  const manifest = createManifest(runDir, {
    schema_version: 1, entry_point: { script: 'sum.py', tool: 'python' },
    steps: [{ id: 'sum', tool: 'python', script: 'sum.py', expected_outputs: ['result.json'] }],
    environment: { platform: 'any' }, dependencies: { data_files: ['bounds.json'] },
  });
  const execution = await cli('run', '--workflow-id', 'computation', '--run-id', runId, '--run-dir', runDir, '--manifest', manifest);
  expect(JSON.parse(execution)).toMatchObject({ status: 'completed', run_id: runId });
  expect(manager.readState().run_status).toBe('completed');
  const resultFile = file('artifacts/computation_result_v1.json');
  const result = () => readJson<ComputationResultV1>(resultFile);
  fs.writeFileSync(file('verification/check.py'), checker);
  const { uri, sha256: digest } = createRunArtifactRef(runId, runDir, file(original), 'definition');
  const args: Verification = {
    ...scope, status: 'passed', summary: 'Check inclusive integers.', evidence_paths: [output],
    checker_path: 'verification/check.py', checker_runtime: 'python3', check_kind: 'decisive_verification',
    quantity_id: 'total', layer_id: 'output', disputed_dimensions: ['value', 'endpoints'],
    reference_provenance: [{ reference_id: 'definition', uri, sha256: digest }],
    required_negative_control_ids: [controlId], confidence_level: 'high',
  };
  const verify = (overrides: Partial<Verification> = {}) => handleOrchRunRecordVerification({ ...args, ...overrides }) as Promise<Check>;
  const request = (claim?: string) => handleOrchRunRequestFinalConclusions({ ...scope, claim }) as Promise<Record<string, unknown>>;
  const status = () => handleOrchRunStatus({ project_root: projectRoot }) as Promise<Record<string, unknown>>;
  const exportRun = () => handleOrchRunExport({
    project_root: projectRoot, _confirm: true, include_state: true, include_artifacts: true,
  }) as Promise<Record<string, unknown>>;
  return { projectRoot, runId, runDir, manager, scope, cli, file, resultFile, result, args, verify, request, status, exportRun };
}

// Substitute only the semantic review. A new notebook version needs a new
// review, and a change to the linked result invalidates the earlier review.
function reviewNotebook(root: string, inputs: string[], id: string) {
  const dir = path.join(root, 'artifacts/runs', id);
  const report = path.join(dir, 'review.json');
  const digests = () => inputs.map(file => sha256(fs.readFileSync(file)));
  const reviewed = digests();
  writeJson(report, { reviewed });
  const evidence = [createRunArtifactRef(id, dir, report, 'notebook_review')];
  vi.spyOn(notebook, 'checkNotebookContentReview').mockImplementation(projectRoot => {
    expect(fs.realpathSync(projectRoot)).toBe(root);
    const current = digests();
    return {
      status: current.every((hash, i) => hash === reviewed[i]) ? 'accepted' : 'stale',
      current_notebook_sha256: current[0]!, reviewed_notebook_sha256: reviewed[0]!, run_id: id, evidence,
      reason: 'Test content review.', scope: 'whole notebook', sections_total: 1, sections_reviewed: 1,
      findings: [], independence: null,
    };
  });
}

export async function prepareClaim(options: { referenceRun?: string; linkResult?: boolean } = {}) {
  const run = await prepareCompletedRun();
  const { projectRoot, runId, manager, file } = run;
  const ref = run.args.reference_provenance[0]!;
  const check = await run.verify(options.referenceRun ? {
    reference_provenance: [{ ...ref, uri: ref.uri.replace(runId, options.referenceRun) }],
  } : {});
  expect(check).toMatchObject({ recorded: true, status: 'passed', subject_status: 'verified' });
  const claim = {
    statement, scope: 'One closed interval of integers.', purpose: 'Determine the exact total.',
    limitations: 'No other intervals or environments are covered.',
    independence: 'The checker uses the original endpoints in reverse and a closed sum. Both scripts use Python. No model comparison.',
    requirements: [requirement(check)],
  };
  const control = file(claim.requirements[0]!.controls[0]!.artifact);
  expect(readJson(control)).toEqual({ input: [2, 3, 4], expected: 14, actual: 9, rejected: true });
  const index = path.join(projectRoot, 'project_index.md');
  const notebookFile = path.join(projectRoot, 'research_notebook.md');
  const claimFile = path.join(projectRoot, 'claim.json');
  const target = `artifacts/runs/${runId}/${output}`;
  fs.writeFileSync(index, emptyRegistry);
  setCurrentResult(projectRoot, { runId, resultId, artifactRelPath: target });
  const rawLink = options.linkResult ? `[Execution](artifacts/runs/${runId}/artifacts/computation_result_v1.json)` : '';
  const text = `## Sum\n\n${statement} [Result](${target}) ${rawLink}\n`;
  fs.writeFileSync(notebookFile, text);
  const review = (id: string) => reviewNotebook(projectRoot, [notebookFile, file(output), ...(options.linkResult ? [run.resultFile] : [])], id);
  review('review');
  writeJson(claimFile, claim);
  const submit = () => run.request('claim.json');
  const id = 'A5-0001';
  const approvalDir = `approvals/${id}`;
  const packet = file(`${approvalDir}/approval_packet_v1.json`);
  const artifact = file(`${approvalDir}/final_conclusions_v1.json`);
  const record = () => manager.recordIntegrityReceipt(manager.readState(), id, ['M3'], 'Checked inclusive endpoints.', []);
  const approve = (digest = sha256(fs.readFileSync(packet))) => handleOrchRunApprove({
    _confirm: true, approval_id: id, approval_packet_sha256: digest, project_root: projectRoot,
  });
  return { ...run, check, claim, claimFile, control, reference: file(original), index, notebookFile, text,
    review, submit, id, approvalDir, packet, artifact, record, approve };
}

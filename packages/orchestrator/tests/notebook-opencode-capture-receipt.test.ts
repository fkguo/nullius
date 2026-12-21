import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtime from '../src/cli-runtime.js';
import { runCli } from '../src/cli.js';
import { createRunArtifactRef } from '../src/computation/artifact-refs.js';
import { checkNotebookContentReview } from '../src/notebook-content-review.js';
import { notebookCloseoutGate } from '../src/notebook-result-links.js';
import { assessNotebookRequestCapacity, NotebookRequestCapacityError } from '../src/notebook-review-batches.js';

const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

// Deterministic OpenCode transport fixture emitting opencode `run --format json`
// stream events for single-attempt and same-session `--continue-on-length` runs.
const opencodeTransport = String.raw`#!/usr/bin/env python3
import hashlib, json, os, re, sys, uuid
from pathlib import Path

args = sys.argv[1:]
session_id = None
if '-s' in args:
    session_id = args[args.index('-s') + 1]

root = Path(os.environ['OPENCODE_TEST_ROOT'])
state_dir = Path(os.environ['OPENCODE_TEST_STATE_DIR'])
mode = os.environ.get('OPENCODE_TEST_MODE', 'single')
compact_mode = os.environ.get('OPENCODE_TEST_COMPACT', '')
token_specs = json.loads(os.environ.get('OPENCODE_TEST_TOKENS', '[]'))
packet = sys.stdin.read()

def build_report(text: str) -> str:
    inv_match = re.search(r'^=== ADDITIONAL CONTEXT: (.+/inventory\.json) ===$', text, re.M)
    if inv_match:
        p = Path(inv_match.group(1))
        inv = json.loads(p.read_text())
        base = {
            'schema_version': 1,
            'review_kind': inv['review_kind'],
            'inventory_sha256': hashlib.sha256(p.read_bytes()).hexdigest(),
            'verdict': 'PASS',
            'summary': 'Deterministic OpenCode transport fixture only.',
            'coverage_status': 'complete',
            'blocking_issues': [],
            'missing_dependencies': [],
        }
        if inv['review_kind'] == 'notebook_batch':
            units = []
            for u in inv['units']:
                data = (root / u['path']).read_bytes()[u['start_byte']:u['end_byte']]
                body = data[u['body_start_byte'] - u['start_byte']:].decode('utf-8')
                line = next((ln for ln in body.splitlines() if ln.strip().strip('\ufeff') and not ln.startswith('#')), body)
                quote = line.encode('utf-8')
                start = u['start_byte'] + data.find(quote, u['body_start_byte'] - u['start_byte'])
                a = {'path': u['path'], 'quote': line, 'start_byte': start, 'end_byte': start + len(quote)}
                nonempty = bool(data.decode('utf-8').strip().strip('\ufeff'))
                units.append({
                    'unit_id': u['unit_id'],
                    'status': 'complete',
                    'reasoning': 'Deterministic OpenCode interval fixture.',
                    'anchors': [a] if nonempty else [],
                    'cross_context': [a] if nonempty else [],
                })
            base['units'] = units
        else:
            coverage = []
            for u in inv['units']:
                data = (root / u['path']).read_bytes()[u['start_byte']:u['end_byte']]
                body_offset = u['body_start_byte'] - u['start_byte']
                body = data[body_offset:].decode('utf-8')
                line = next((ln for ln in body.splitlines() if ln.strip().strip('\ufeff') and not ln.startswith('#')), body)
                quote = line.encode('utf-8')
                start = u['start_byte'] + data.find(quote, body_offset)
                nonempty = bool(data.decode('utf-8').strip().strip('\ufeff'))
                anchors = [{'path': u['path'], 'start_byte': start, 'end_byte': start + len(quote), 'quote': line}] if nonempty else []
                coverage.append({'unit_id': u['unit_id'], 'reasoning': 'Deterministic joint OpenCode fixture.', 'anchors': anchors})
            base.update({
                'original_unit_coverage': coverage,
                'dependency_closure': 'complete',
                'opaque_sources': [],
                'cross_section_reasoning': 'Deterministic joint OpenCode fixture.',
            })
        return json.dumps(base)

    scope_match = re.search(r'^=== ADDITIONAL CONTEXT: (.+/notebook-scope\.json) ===$', text, re.M)
    scope_path = Path(scope_match.group(1)) if scope_match else max(root.glob('artifacts/runs/*/inputs/notebook-scope.json'), key=lambda q: q.stat().st_mtime_ns)
    scope = json.loads(scope_path.read_text())
    source = (root / scope['notebook']['path']).read_text()
    lines = source.split('\n')

    def anchor(content: str, lo: int, hi: int):
        pieces = content.split('\n')
        nonblank = [idx for idx in range(lo, hi + 1) if pieces[idx - 1].replace('\ufeff', '').strip()]
        if not nonblank:
            return []
        ln = nonblank[0]
        return [{'start_line': ln, 'end_line': ln, 'quote': pieces[ln - 1]}]

    def section_anchor(sec):
        body = sec['start_line'] if sec['heading'] == '(front matter)' else sec['start_line'] + len(sec['heading'].split('\n'))
        if not any(ln.replace('\ufeff', '').strip() for ln in lines[body - 1:sec['end_line']]):
            body = sec['start_line']
        return anchor(source, body, sec['end_line'])

    sections = [{
        'section_id': s['section_id'],
        'status': 'complete',
        'anchors': section_anchor(s),
        'reasoning': 'Deterministic OpenCode whole-notebook fixture.',
    } for s in scope['sections']]
    deps = [{
        'path': d['path'],
        'sha256': d['sha256'],
        'anchors': anchor((root / d['path']).read_text(), 1, len((root / d['path']).read_text().split('\n'))),
        'reasoning': 'Deterministic OpenCode dependency fixture.',
    } for d in scope['dependencies']]
    return json.dumps({
        'schema_version': 1,
        'review_kind': 'notebook',
        'scope_sha256': hashlib.sha256(scope_path.read_bytes()).hexdigest(),
        'verdict': 'PASS',
        'summary': 'Deterministic OpenCode whole-notebook fixture.',
        'coverage_status': 'complete',
        'dependency_closure': 'complete',
        'missing_dependencies': [],
        'blocking_issues': [],
        'cross_section_reasoning': 'Deterministic OpenCode transport assertion.',
        'sections': sections,
        'dependencies': deps,
        'opaque_sources': [],
    })

def emit_step(sid: str, message_id: str, reason: str, text: str | None, tokens):
    print(json.dumps({'type': 'step_start', 'sessionID': sid, 'part': {'sessionID': sid, 'messageID': message_id}}), flush=True)
    if compact_mode == 'top':
        print(json.dumps({'type': 'compaction', 'sessionID': sid}), flush=True)
    elif compact_mode == 'part':
        print(json.dumps({'type': 'system', 'sessionID': sid, 'part': {'type': 'compaction', 'sessionID': sid}}), flush=True)
    if text is not None:
        print(json.dumps({'type': 'text', 'sessionID': sid, 'part': {'sessionID': sid, 'messageID': message_id, 'text': text}}), flush=True)
    part = {'sessionID': sid, 'messageID': message_id, 'reason': reason}
    if tokens is not None:
        part['tokens'] = tokens
    print(json.dumps({'type': 'step_finish', 'sessionID': sid, 'part': part}), flush=True)

if session_id is None:
    sid = 'sess-' + uuid.uuid4().hex[:8]
    report = build_report(packet)
    if mode == 'length-continue':
        (state_dir / f'{sid}.json').write_text(json.dumps({'report': report, 'step': 1}), encoding='utf-8')
        t0 = token_specs[0] if len(token_specs) > 0 else {'input': 50000, 'output': 10000, 'reasoning': 30192, 'cache': {'read': 10680, 'write': 0}}
        emit_step(sid, 'msg-1', 'length', 'thinking before continuation', t0)
    else:
        t0 = token_specs[0] if len(token_specs) > 0 else {'input': 42000, 'output': 3500, 'reasoning': 1500, 'cache': {'read': 5000, 'write': 0}}
        if mode in ('retry-start', 'foreign-start', 'retry-after-text'):
            earlier = 'other' if mode == 'foreign-start' else 'msg-1'
            print(json.dumps({'type': 'step_start', 'sessionID': sid, 'part': {'messageID': earlier}}), flush=True)
            if mode == 'retry-after-text':
                print(json.dumps({'type': 'text', 'sessionID': sid, 'part': {'messageID': earlier, 'text': 'partial'}}), flush=True)
        if mode in ('unfinished-step', 'unfinished-reasoning'):
            previous = {'sessionID': sid, 'messageID': 'msg-previous'}
            if mode == 'unfinished-step':
                print(json.dumps({'type': 'step_start', 'sessionID': sid, 'part': previous}), flush=True)
            print(json.dumps({'type': 'reasoning', 'sessionID': sid, 'part': {**previous, 'text': 'Examining the definitions.'}}), flush=True)
        elif mode in ('multiple-steps', 'multiple-steps-one-message'):
            previous_message = 'msg-1' if mode == 'multiple-steps-one-message' else 'msg-previous'
            emit_step(sid, previous_message, 'tool-calls', None, t0)
            t0 = token_specs[1]
        emit_step(sid, 'msg-1', 'stop', report, t0)
else:
    saved = json.loads((state_dir / f'{session_id}.json').read_text(encoding='utf-8'))
    t1 = token_specs[1] if len(token_specs) > 1 else {'input': 90000, 'output': 5000, 'reasoning': 3699, 'cache': {'read': 11519, 'write': 0}}
    emit_step(session_id, 'msg-2', 'stop', saved['report'], t1)
`;

let root: string;
let stateDir: string;
let stubDir: string | undefined;

const block = 'A finite anonymous derivation specifies its domains, conventions, hypotheses and intermediate steps. UTF-8 λ and Γ remain exact.\n\n';

function write(name: string, text: string | Buffer): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function cli(args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['--project-root', root, ...args], {
    stdout: chunk => { stdout += chunk; },
    stderr: chunk => { stderr += chunk; },
  });
  return { code, stdout, stderr, value: args.includes('--json') && stdout.trim() ? JSON.parse(stdout) : null };
}

function review(extra: string[] = []) {
  return cli(['notebook', 'review', '--model', 'fixture/opencode-test', '--context-tokens', '200000', '--json', ...extra]);
}

function stubObservationVerifier(payload: Record<string, unknown>): void {
  if (stubDir) fs.rmSync(stubDir, { recursive: true, force: true });
  stubDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nullius-opencode-stub-')));
  const scriptDir = path.join(stubDir, 'skills/review-swarm/scripts/bin');
  fs.mkdirSync(scriptDir, { recursive: true });
  const scriptPath = path.join(scriptDir, 'verify_capture_observation.py');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env python3\nimport sys\nsys.stdout.write(${JSON.stringify(JSON.stringify(payload) + '\n')})\n`, { mode: 0o755 });
  vi.spyOn(runtime, 'installedRuntimeRoot').mockReturnValue(stubDir);
}

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nullius-opencode-')));
  stateDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nullius-opencode-state-')));
  stubDir = undefined;
  expect((await cli(['init', '--mode', 'file'])).code).toBe(0);
  write('research_notebook.md', '# Anonymous notebook\n\nDefinitions and complete derivations are supplied.\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  write('test-bin/opencode', opencodeTransport);
  fs.chmodSync(path.join(root, 'test-bin/opencode'), 0o755);
  vi.stubEnv('PATH', path.join(root, 'test-bin') + path.delimiter + process.env.PATH);
  vi.stubEnv('OPENCODE_TEST_ROOT', root);
  vi.stubEnv('OPENCODE_TEST_STATE_DIR', stateDir);
}, 30000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
  if (stubDir) fs.rmSync(stubDir, { recursive: true, force: true });
});

describe('opencode_review_stream_json capture-receipt verification', () => {
  it.each(['single', 'retry-start'])('binds the complete OpenCode report and observed usage for %s', async mode => {
    vi.stubEnv('OPENCODE_TEST_MODE', mode);
    vi.stubEnv('OPENCODE_TEST_TOKENS', JSON.stringify([
      { input: 42000, output: 3500, reasoning: 1500, cache: { read: 5000, write: 1000 } },
    ]));
    const result = await review();
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.value.status).toBe('accepted');
    expect(result.value.progress.capacity_evidence.observed).toEqual({
      input_tokens: 48000,
      output_tokens: 5000,
      window_tokens: 53000,
      step_usage: [{ input_tokens: 48000, output_tokens: 5000, window_tokens: 53000 }],
    });
    expect(checkNotebookContentReview(root).status).toBe('accepted');
    expect((await cli(['notebook', 'check', '--json'])).code).toBe(0);
    expect(notebookCloseoutGate(root).decision).toBe('pass');
  }, 30000);

  it.each([
    { name: 'a started reasoning step without a matching finish', mode: 'unfinished-step', input: 42000, output: 3500 },
    { name: 'a repeated start after partial text', mode: 'retry-after-text', input: 42000, output: 3500 },
    { name: 'a start belonging to another message', mode: 'foreign-start', input: 42000, output: 3500 },
    { name: 'reasoning for another message without a matching start or finish', mode: 'unfinished-reasoning', input: 42000, output: 3500 },
    { name: 'a full input window and zero output for a nonempty report without provider total', mode: 'single', input: 200000, output: 0 },
  ])('rejects $name at review, notebook check and closeout', async ({ mode, input, output }) => {
    vi.stubEnv('OPENCODE_TEST_MODE', mode);
    vi.stubEnv('OPENCODE_TEST_TOKENS', JSON.stringify([{ input, output, reasoning: 0, cache: { read: 0, write: 0 } }]));
    const sourceFile = path.join(root, 'research_notebook.md');
    const source = fs.readFileSync(sourceFile);
    const result = await review();
    const check = await cli(['notebook', 'check', '--json']);
    expect({ reviewCode: result.code, reviewStatus: result.value.status, checkCode: check.code, closeout: notebookCloseoutGate(root).decision })
      .toEqual({ reviewCode: 2, reviewStatus: 'unavailable', checkCode: 2, closeout: 'unavailable' });
    expect(fs.readFileSync(sourceFile)).toEqual(source);
  }, 30000);

  const largerFirstUsage = JSON.stringify([
    { input: 46000, output: 2000, reasoning: 0, cache: { read: 0, write: 0 } },
    { input: 42000, output: 3500, reasoning: 0, cache: { read: 0, write: 0 } },
  ]);

  it.each(['multiple-steps', 'multiple-steps-one-message'])('rejects a tool-calls finish in a text-only review (%s)', async mode => {
    vi.stubEnv('OPENCODE_TEST_MODE', mode);
    vi.stubEnv('OPENCODE_TEST_TOKENS', largerFirstUsage);
    const result = await review();
    expect(result.code).toBe(2);
    expect(result.value.status).toBe('unavailable');
    expect((await cli(['notebook', 'check', '--json'])).code).toBe(2);
    expect(notebookCloseoutGate(root).decision).toBe('unavailable');
  }, 30000);

  it('uses the larger first response for capacity after a text-only continuation', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'length-continue');
    vi.stubEnv('OPENCODE_TEST_TOKENS', largerFirstUsage);
    const result = await review();
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.value.progress.capacity_evidence.observed).toEqual({
      input_tokens: 46000, output_tokens: 2000, window_tokens: 48000,
      step_usage: [
        { input_tokens: 46000, output_tokens: 2000, window_tokens: 48000 },
        { input_tokens: 42000, output_tokens: 3500, window_tokens: 45500 },
      ],
    });
    expect((await cli(['notebook', 'check', '--json'])).code).toBe(0);
    expect(notebookCloseoutGate(root).decision).toBe('pass');
  }, 30000);

  it('accepts a complete single response without usage when the conservative bound fits', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'single');
    vi.stubEnv('OPENCODE_TEST_TOKENS', '[null]');
    const result = await review();
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const evidence = result.value.progress.capacity_evidence;
    expect(evidence.observed).toBeNull();
    expect(evidence.conservative_input_token_upper_bound + evidence.output_token_reserve).toBeLessThanOrEqual(evidence.declared_context_tokens);
    expect((await cli(['notebook', 'check', '--json'])).code).toBe(0);
    expect(notebookCloseoutGate(root).decision).toBe('pass');
  }, 30000);

  it('rejects a complete single response without usage when the conservative bound exceeds the window', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'single');
    vi.stubEnv('OPENCODE_TEST_TOKENS', '[null]');
    // The declared window leaves one token after the protocol and output reserves.
    const result = await review(['--context-bytes', '160000', '--context-tokens', '40961']);
    expect(result.code, result.stdout + result.stderr).toBe(2);
    expect(result.value.status).toBe('unavailable');
    expect(result.value.reason).toContain('conservative byte bound exceeds the window');
    expect((await cli(['notebook', 'check', '--json'])).code).toBe(2);
    expect(notebookCloseoutGate(root).decision).toBe('unavailable');
  }, 30000);

  it('accepts a valid multi-attempt (responses: 2) opencode review in both whole-notebook and batched modes', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'length-continue');
    vi.stubEnv('OPENCODE_TEST_TOKENS', JSON.stringify([
      { input: 50000, output: 10000, reasoning: 30192, cache: { read: 10680, write: 0 } },
      { input: 90000, output: 5000, reasoning: 3699, cache: { read: 11519, write: 0 } },
    ]));

    // Whole-notebook review
    const whole = await review();
    expect(whole.code, whole.stdout + whole.stderr).toBe(0);
    expect(whole.value.status).toBe('accepted');
    expect(whole.value.progress.capacity_evidence.observed).toEqual({
      input_tokens: 101519,
      output_tokens: 8699,
      window_tokens: 110218,
      step_usage: [
        { input_tokens: 60680, output_tokens: 40192, window_tokens: 100872 },
        { input_tokens: 101519, output_tokens: 8699, window_tokens: 110218 },
      ],
    });

    // Batched review (forces source + cross-section batches)
    write('research_notebook.md', '# Notebook\n\n' + block.repeat(25));
    const batched = await review(['--context-bytes', '20000']);
    expect(batched.code, batched.stdout + batched.stderr).toBe(0);
    expect(batched.value.status).toBe('accepted');
    expect(batched.value.progress.capacity_evidence.batches.length).toBeGreaterThanOrEqual(2);
    for (const batch of batched.value.progress.capacity_evidence.batches) {
      expect(batch.observed).toEqual({
        input_tokens: 101519,
        output_tokens: 8699,
        window_tokens: 110218,
        step_usage: [
          { input_tokens: 60680, output_tokens: 40192, window_tokens: 100872 },
          { input_tokens: 101519, output_tokens: 8699, window_tokens: 110218 },
        ],
      });
    }
    expect(checkNotebookContentReview(root).status).toBe('accepted');
    expect(notebookCloseoutGate(root).decision).toBe('pass');
  }, 60000);

  it('rejects missing frozen attempt_*.stdout from capturedRefs even when present on disk', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'length-continue');
    const result = await review();
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const runId = result.value.run_id as string;
    const runDir = path.join(root, 'artifacts/runs', runId);
    const execution = JSON.parse(fs.readFileSync(path.join(runDir, 'review_execution.json'), 'utf8'));
    const binding = { report: execution.report_ref, meta: execution.meta_ref, manifest: execution.manifest_ref };

    const withoutAttempt2 = execution.captured_refs.filter((ref: any) => !ref.uri.endsWith('attempt_2.stdout'));
    expect(withoutAttempt2.length).toBe(execution.captured_refs.length - 1);
    expect(() => assessNotebookRequestCapacity(runDir, runId, withoutAttempt2, [execution.scope_ref], 200000, binding))
      .toThrow(NotebookRequestCapacityError);
    expect(() => assessNotebookRequestCapacity(runDir, runId, withoutAttempt2, [execution.scope_ref], 200000, binding))
      .toThrow('complete original output is not bound to frozen runtime capture evidence');
  }, 30000);

  it('rejects observed token usage exceeding contextTokens (per-step sum and provider total)', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'length-continue');
    vi.stubEnv('OPENCODE_TEST_TOKENS', JSON.stringify([
      { input: 50000, output: 10000, reasoning: 10000, cache: { read: 10000, write: 0 } },
      { input: 150000, output: 30000, reasoning: 25000, cache: { read: 0, write: 0 } },
    ]));
    const overage = await review(['--context-tokens', '200000']);
    expect(overage.code).toBe(2);
    expect(overage.value.status).toBe('unavailable');
    expect(overage.value.reason).toContain('exceeds the declared context window');
    expect(notebookCloseoutGate(root).decision).not.toBe('pass');

    // Provider-reported `total` alone exceeds contextTokens
    vi.stubEnv('OPENCODE_TEST_MODE', 'single');
    vi.stubEnv('OPENCODE_TEST_TOKENS', JSON.stringify([
      { input: 10000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 }, total: 200001 },
    ]));
    const totalOverage = await review(['--context-tokens', '200000']);
    expect(totalOverage.code).toBe(2);
    expect(totalOverage.value.status).toBe('unavailable');
    expect(totalOverage.value.reason).toContain('exceeds the declared context window');
  }, 45000);

  it('rejects multi-attempt opencode capture when a step has missing token usage', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'length-continue');
    vi.stubEnv('OPENCODE_TEST_TOKENS', JSON.stringify([
      { input: 40000, output: 5000, reasoning: 5000, cache: { read: 0, write: 0 } },
      null,
    ]));
    const missingUsage = await review(['--context-tokens', '200000']);
    expect(missingUsage.code).toBe(2);
    expect(missingUsage.value.status).toBe('unavailable');
    expect(missingUsage.value.reason).toContain('no complete per-step token usage');
  }, 30000);

  it.each(['top', 'part'] as const)('rejects opencode capture containing a %s-level compaction event', async kind => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'single');
    vi.stubEnv('OPENCODE_TEST_COMPACT', kind);
    const result = await review();
    expect(result.code).not.toBe(0);
    expect(checkNotebookContentReview(root).status).not.toBe('accepted');
    expect(notebookCloseoutGate(root).decision).not.toBe('pass');
  }, 30000);

  it('independently rejects invalid receipt fields, incomplete steps, contradictory usage, compaction and altered reports', async () => {
    vi.stubEnv('OPENCODE_TEST_MODE', 'single');
    const result = await review();
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const runId = result.value.run_id as string;
    const runDir = path.join(root, 'artifacts/runs', runId);
    const execution = JSON.parse(fs.readFileSync(path.join(runDir, 'review_execution.json'), 'utf8'));
    const binding = { report: execution.report_ref, meta: execution.meta_ref, manifest: execution.manifest_ref };
    const reportPath = path.join(runDir, decodeURIComponent(execution.report_ref.uri.split('/artifact/')[1]));
    const observation = JSON.parse(fs.readFileSync(reportPath + '.runtime-observation.json', 'utf8')).payload;
    const validComplete = observation.capture.complete_output;

    // 1. Mismatched report_text_sha256
    stubObservationVerifier({
      valid: true,
      backend: 'opencode',
      observation_id: observation.observation_id,
      complete_output: { ...validComplete, report_text_sha256: '0'.repeat(64) },
    });
    expect(() => assessNotebookRequestCapacity(runDir, runId, execution.captured_refs, [execution.scope_ref], 200000, binding))
      .toThrow('digest differs from the frozen report bytes');
    vi.restoreAllMocks();

    // 2. provider_terminal_event !== true
    stubObservationVerifier({
      valid: true,
      backend: 'opencode',
      observation_id: observation.observation_id,
      complete_output: { ...validComplete, provider_terminal_event: false },
    });
    expect(() => assessNotebookRequestCapacity(runDir, runId, execution.captured_refs, [execution.scope_ref], 200000, binding))
      .toThrow('complete original output is not bound to frozen runtime capture evidence');
    vi.restoreAllMocks();

    // 3. Unknown protocol
    stubObservationVerifier({
      valid: true,
      backend: 'opencode',
      observation_id: observation.observation_id,
      complete_output: { ...validComplete, protocol: 'unknown_stream_protocol_v99' },
    });
    expect(() => assessNotebookRequestCapacity(runDir, runId, execution.captured_refs, [execution.scope_ref], 200000, binding))
      .toThrow('unsupported complete original output protocol');
    vi.restoreAllMocks();

    // 4. Tampered step_usage disagreeing with frozen attempt_1.stdout
    stubObservationVerifier({
      valid: true,
      backend: 'opencode',
      observation_id: observation.observation_id,
      complete_output: { ...validComplete, step_usage: [{ input_tokens: 1, output_tokens: 1, window_tokens: 2 }] },
    });
    expect(() => assessNotebookRequestCapacity(runDir, runId, execution.captured_refs, [execution.scope_ref], 200000, binding))
      .toThrow('step token usage differs from frozen stream events');
    vi.restoreAllMocks();

    // Rebind the changed bytes and substitute a favorable verifier response to exercise TS replay.
    const stdoutRef = execution.captured_refs.find((ref: any) => ref.uri.endsWith('attempt_1.stdout'));
    const stdoutPath = path.join(runDir, decodeURIComponent(stdoutRef.uri.split('/artifact/')[1]));
    const originalStdout = fs.readFileSync(stdoutPath, 'utf8');
    function replayChangedStream(stream: string, completeOutput: Record<string, unknown>, expectedError: string) {
      fs.writeFileSync(stdoutPath, stream);
      const refs = execution.captured_refs.map((ref: any) =>
        ref === stdoutRef ? createRunArtifactRef(runId, runDir, stdoutPath, 'review_capture') : ref);
      stubObservationVerifier({ valid: true, backend: 'opencode', observation_id: observation.observation_id, complete_output: completeOutput });
      expect(() => assessNotebookRequestCapacity(runDir, runId, refs, [execution.scope_ref], 200000, binding)).toThrow(expectedError);
      vi.restoreAllMocks();
      return refs;
    }
    const sessionID = validComplete.session_id;
    for (const reason of ['tool-calls', 'length', 'stop']) {
      const tokens = { input: 100, output: 2, reasoning: 0, cache: { read: 0, write: 0 } };
      const extra = { type: 'step_finish', sessionID, part: { sessionID, messageID: 'earlier', reason, tokens } };
      replayChangedStream(JSON.stringify(extra) + '\n' + originalStdout, {
        ...validComplete, step_usage: [{ input_tokens: 100, output_tokens: 2, window_tokens: 102 }, ...validComplete.step_usage],
      }, reason === 'tool-calls' ? 'expected text-only OpenCode review' : 'multiple terminal events');
    }
    const orphan = { type: 'reasoning', sessionID, part: { sessionID, messageID: 'unclosed', text: 'Examining a premise.' } };
    replayChangedStream(JSON.stringify(orphan) + '\n' + originalStdout, validComplete, 'no matching finish');

    const zeroOutput = originalStdout.trimEnd().split('\n').map(line => {
      const event = JSON.parse(line);
      if (event.type === 'step_finish') event.part.tokens = { input: 200000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      return JSON.stringify(event);
    });
    replayChangedStream(zeroOutput.join('\n') + '\n', {
      ...validComplete, step_usage: [{ input_tokens: 200000, output_tokens: 0, window_tokens: 200000 }],
    }, 'zero output tokens for nonempty output');
    const compactedLine = JSON.stringify({ type: 'compaction', sessionID }) + '\n';
    const rehashedRefs = replayChangedStream(compactedLine + originalStdout, validComplete, 'compacted original review context');

    // The real verifier also rejects the changed stream.
    expect(() => assessNotebookRequestCapacity(runDir, runId, rehashedRefs, [execution.scope_ref], 200000, binding))
      .toThrow(NotebookRequestCapacityError);

    // Restoring the stream but altering the report breaks digest binding even with updated refs.
    fs.writeFileSync(stdoutPath, originalStdout);
    const reportBytes = fs.readFileSync(reportPath);
    fs.writeFileSync(reportPath, Buffer.concat([reportBytes, Buffer.from(' ')]));
    const rehashedReport = createRunArtifactRef(runId, runDir, reportPath, 'notebook_reviewer_report');
    const rehashedWithReport = execution.captured_refs.map((ref: any) =>
      path.join(runDir, decodeURIComponent(ref.uri.split('/artifact/')[1])) === reportPath
        ? createRunArtifactRef(runId, runDir, reportPath, 'review_capture')
        : ref);
    expect(digest(fs.readFileSync(reportPath))).not.toBe(validComplete.report_text_sha256);
    expect(() => assessNotebookRequestCapacity(runDir, runId, rehashedWithReport, [execution.scope_ref], 200000, {
      ...binding,
      report: rehashedReport,
    })).toThrow(NotebookRequestCapacityError);
  }, 30000);
});

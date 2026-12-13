import { sha256File } from '../src/computation/io.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { payloadHash } from '@nullius/idea-engine';
import { assumptionClaim } from './reviewedMethodFixture.js';
import { afterEach, describe, expect, it } from 'vitest';
import { handleToolCall } from '../src/tooling.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
}

function extractPayload(res: unknown): Record<string, unknown> {
  const result = res as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

const CLEANUP_DIRS: string[] = [];

afterEach(() => {
  while (CLEANUP_DIRS.length > 0) {
    fs.rmSync(CLEANUP_DIRS.pop()!, { recursive: true, force: true });
  }
});

describe('orch_run_stage_idea', () => {
  it('stages outline and hints artifacts into an existing run directory', async () => {
    const tmpDir = makeTmpDir('orch-run-stage-idea-');
    CLEANUP_DIRS.push(tmpDir);
    const runDir = path.join(tmpDir, 'artifacts', 'runs', 'run-1');
    const handoffPath = path.join(tmpDir, 'idea_handoff_c2_v1.json');
    const handoff = {
      campaign_id: 'cccccc01',
      node_id: 'nnnnnn02',
      idea_id: 'dddddd03',
      promoted_at: '2026-03-13T00:00:00Z',
      grounding_audit: {
        status: 'pass',
        folklore_risk_score: 0.1,
        failures: [],
        timestamp: '2026-03-13T00:00:00Z',
      },
      idea_card: {
        thesis_statement: 'Stage an idea into an existing run without provider-owned orchestration policy.',
        claims: [assumptionClaim('Claim A')],
        minimal_compute_plan: [{ step: 'Check Hypothesis A', method: 'direct evaluation', estimated_difficulty: 'moderate' }],
        testable_hypotheses: ['Hypothesis A'],
        required_observables: ['observable_a'],
      },
    };
    writeJson(handoffPath, handoff);

    const res = await handleToolCall('orch_run_stage_idea', {
      run_id: 'run-1',
      project_root: tmpDir,
      run_dir: runDir,
      handoff_path: handoffPath, external_handoff_sha256: sha256File(handoffPath),
    }, 'full');

    const payload = extractPayload(res);
    expect(payload.status).toBe('staged');
    expect(payload.outline_seed_path).toBe('artifacts/outline_seed_v1.json');
    expect(payload.hints_snapshot_path).toBe('artifacts/idea_handoff_hints_v1.json');
    expect((payload.next_actions as Array<{ tool: string }>)[0]?.tool).toBe('orch_run_plan_computation');

    const outlineSeed = JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts', 'outline_seed_v1.json'), 'utf-8')) as {
      source_handoff_uri: string;
      thesis: string;
    };
    expect(outlineSeed.source_handoff_uri).toBe(handoffPath);
    expect(outlineSeed.thesis).toContain('existing run');
    const { hints } = JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts', 'idea_handoff_hints_v1.json'), 'utf8'));
    expect(hints.handoff_sha256).toBe(payloadHash(handoff));
    expect(hints).not.toHaveProperty('method_spec');
  });
});

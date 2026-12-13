import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ORCH_TOOL_SPECS } from '../src/index.js';
import { getFrontDoorAuthoritySurface } from '../../../scripts/lib/front-door-authority-map.mjs';

function repoRootFromThisFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..');
}

function readText(root: string, relPath: string): string {
  return fs.readFileSync(path.join(root, relPath), 'utf-8');
}

function extractOrchToolNamesFromText(text: string): string[] {
  const out: string[] = [];
  const re = /\borch_[a-z0-9]+(?:_[a-z0-9]+)*\b/g;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    out.push(String(match[0] ?? ''));
  }
  return Array.from(new Set(out));
}

function expectContainsAll(text: string, snippets: string[], label: string): void {
  const missing = snippets.filter(snippet => !text.includes(snippet));
  expect(missing, `${label}: missing required wording: ${missing.join(' | ')}`).toEqual([]);
}

function expectContainsNone(text: string, snippets: string[], label: string): void {
  const present = snippets.filter(snippet => text.includes(snippet));
  expect(present, `${label}: forbidden wording still present: ${present.join(' | ')}`).toEqual([]);
}

describe('orchestrator MCP tools spec drift guard', () => {
  const root = repoRootFromThisFile();

  it('front-door authority map records the orchestrator-owned spec lock', () => {
    expect(getFrontDoorAuthoritySurface('orchestrator_mcp_tools_spec')).toMatchObject({
      classification: 'canonical_public',
      surface_kind: 'exact_doc_inventory',
      owner: '@nullius/orchestrator',
      exact_inventory_source: 'meta/docs/orchestrator-mcp-tools-spec.md',
      live_registry_source: 'packages/orchestrator/src/orch-tools/index.ts / @nullius/orchestrator exported ORCH_TOOL_SPECS',
      drift_test_source: 'packages/orchestrator/tests/orchestrator-mcp-tools-spec.test.ts',
    });
  });

  it('meta/docs/orchestrator-mcp-tools-spec.md publishes the exact live orch_* inventory', () => {
    const live = ORCH_TOOL_SPECS
      .map(tool => tool.name)
      .filter(name => name.startsWith('orch_'))
      .sort((left, right) => left.localeCompare(right));

    const md = readText(root, 'meta/docs/orchestrator-mcp-tools-spec.md');
    const referenced = extractOrchToolNamesFromText(md).sort((left, right) => left.localeCompare(right));

    expect(referenced).toEqual(live);
  });

  it('documents the required method at the generic computation planning entry', () => {
    const md = readText(root, 'meta/docs/orchestrator-mcp-tools-spec.md');
    const row = md.split('\n').find(line => line.startsWith('| `orch_run_plan_computation` |'));
    expect(row).toContain('requiring `method_path` and `method_sha256` for a reviewed JSON with `handoff_sha256`, files and `run_card`');
    expect(row).toContain('missing methods are refused before executable artifacts are written');
    const live = ORCH_TOOL_SPECS.find(tool => tool.name === 'orch_run_plan_computation');
    expect(live?.description).toContain('requiring method_path and method_sha256 for a reviewed JSON with handoff_sha256, files and run_card');
    expect(live?.description).toContain('missing methods are refused before executable artifacts are written');
  });

  it('keeps the optional claim path and local A5 decision boundary in the live catalog', () => {
    const md = readText(root, 'meta/docs/orchestrator-mcp-tools-spec.md');
    const tool = ORCH_TOOL_SPECS.find(spec => spec.name === 'orch_run_request_final_conclusions')!;
    const row = md.split('\n').find(line => line.startsWith('| `orch_run_request_final_conclusions` |'));
    expect(row).toContain('project-relative `claim`');
    expect(tool.description).toContain('cannot grant approval');
    const request = { project_root: '/example', run_id: 'sample' };
    expect(tool.zodSchema.parse(request)).toMatchObject(request);
    expect(tool.zodSchema.parse({ ...request, claim: 'claim.json' })).toMatchObject({ claim: 'claim.json' });
    expect(tool.zodSchema.safeParse({ ...request, claim: {} }).success).toBe(false);
    expect(md).toContain('exposes neither `orch_run_approve` nor `orch_run_reject`');
    expect(md).toContain('`nullius integrity-record`');
    expect(md).toContain('`requires_approval`');
  });

  it('meta/docs/orchestrator-mcp-tools-spec.md keeps orchestrator-owned narrative invariants', () => {
    const md = readText(root, 'meta/docs/orchestrator-mcp-tools-spec.md');

    expectContainsAll(
      md,
      [
        '**Rule**: `orch_*` owns lifecycle state, approvals, queueing, and orchestration policy.',
        '5. `nullius` remains the generic front door for lifecycle / workflow-plan / bounded computation; `orch_*` is the MCP/operator counterpart of that control plane rather than a competing product identity.',
        '`hep://` and `orch://` are intentionally separate owned namespaces. Cross-scheme correlation must be carried explicitly by workflow metadata or operator context, not by implicit aliasing.',
        '2. The provider-local Python parser package has been retired. Do not recreate provider-local Python control-plane authority.',
        'A recorded pass does not prove actual output reads, negative-control execution, semantic independence, or complete dependencies.',
        'Dependency/import closure remains incomplete.',
        'packages/orchestrator/tests/orchestrator-mcp-tools-spec.test.ts',
      ],
      'meta/docs/orchestrator-mcp-tools-spec.md',
    );
    expectContainsNone(
      md,
      [
        'packages/hep-mcp/tests/docs/docToolDrift.test.ts',
        'can unlock A5 pass',
        'creates no pending A5 state',
        'return A5 unavailable while dependency closure is incomplete',
        'validate the production/checker chain and record decisive verification truth',
      ],
      'meta/docs/orchestrator-mcp-tools-spec.md',
    );
  });
});

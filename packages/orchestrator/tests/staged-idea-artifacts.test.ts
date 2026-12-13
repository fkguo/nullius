import { stageIdeaArtifactsIntoRun } from '../src/computation/staged-idea-artifacts.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { payloadHash } from '@nullius/idea-engine';
import { afterEach, describe, expect, it } from 'vitest';

import {
  loadStagedIdeaSurfaceFromRunDir,
  parseIdeaHandoffRecord,
  readIdeaHandoffRecord,
} from '../src/index.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
}

function makeHandoff(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    campaign_id: 'cccccc01',
    node_id: 'nnnnnn02',
    idea_id: 'dddddd03',
    promoted_at: '2026-03-13T00:00:00Z',
    idea_card: {
      thesis_statement: 'Canonical staged-idea parsing should stay generic and fail closed.',
      claims: [{ claim_text: 'Claim A', support_type: 'literature', evidence_uris: ['https://inspirehep.net/literature/1'] }],
      testable_hypotheses: ['Hypothesis A'],
      required_observables: ['observable_a'],
      candidate_formalisms: ['dispersion'],
      minimal_compute_plan: [
        {
          step: 'Derive a consistency relation',
          method: 'structured derivation',
          estimated_difficulty: 'moderate',
        },
      ],
    },
    grounding_audit: {
      status: 'pass',
      folklore_risk_score: 0.1,
      failures: [],
      timestamp: '2026-03-13T00:00:00Z',
    },
    ...overrides,
  };
}

const CLEANUP_DIRS: string[] = [];

afterEach(() => {
  while (CLEANUP_DIRS.length > 0) {
    fs.rmSync(CLEANUP_DIRS.pop()!, { recursive: true, force: true });
  }
});

describe('staged idea artifacts contract', () => {
  it('exposes only checked path staging and rejects a false project attribution', async () => {
    const entry = await import('../src/index.js');
    expect(entry).toHaveProperty('stageIdeaArtifactsIntoRunFromPath');
    expect(entry).not.toHaveProperty('stageIdeaArtifactsIntoRun');
    const root = makeTmpDir('external-identity-');
    try {
      const runDir = path.join(root, 'artifacts/runs/probe');
      fs.mkdirSync(runDir, { recursive: true });
      const handoffUri = 'project://copied.json#sha256:' + 'a'.repeat(64);
      stageIdeaArtifactsIntoRun({ runDir, handoffRecord: makeHandoff(), handoffUri });
      expect(() => loadStagedIdeaSurfaceFromRunDir(runDir, root)).toThrow(/external handoffs/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('owns canonical IdeaHandoffC2 to outline/hints mapping, including provenance and the complete handoff hash', () => {
    const handoffUri = '/tmp/idea_handoff_c2_v1.json';
    const { outlineSeed, hintsSnapshot } = parseIdeaHandoffRecord({
      handoffRecord: makeHandoff(),
      handoffUri,
    });

    expect(outlineSeed).toMatchObject({
      thesis: 'Canonical staged-idea parsing should stay generic and fail closed.',
      claims: [{ claim_text: 'Claim A' }],
      hypotheses: ['Hypothesis A'],
      source_handoff_uri: handoffUri,
    });
    expect(hintsSnapshot).toMatchObject({
      version: 1,
      source_handoff_uri: handoffUri,
      hints: {
        campaign_id: 'cccccc01',
        node_id: 'nnnnnn02',
        idea_id: 'dddddd03',
        promoted_at: '2026-03-13T00:00:00Z',
        required_observables: ['observable_a'],
        candidate_formalisms: ['dispersion'],
        handoff_sha256: payloadHash(makeHandoff()),
      },
    });
    expect(hintsSnapshot.hints).not.toHaveProperty('method_spec');
    expect(hintsSnapshot.hints?.minimal_compute_plan).toEqual([
      {
        step: 'Derive a consistency relation',
        method: 'structured derivation',
        estimated_difficulty: 'moderate',
      },
    ]);
  });

  it('binds the revision of a promoted handoff even when its visible outline is unchanged', () => {
    const handoffUri = 'fixture://same-outline';
    const parse = (revision: number) => parseIdeaHandoffRecord({ handoffRecord: makeHandoff({ revision }), handoffUri });
    const first = parse(1);
    const second = parse(2);
    expect(second.outlineSeed).toEqual(first.outlineSeed);
    expect(first.hintsSnapshot.hints).toMatchObject({ handoff_sha256: payloadHash(makeHandoff({ revision: 1 })) });
    expect(second.hintsSnapshot.hints).toMatchObject({ handoff_sha256: payloadHash(makeHandoff({ revision: 2 })) });
  });

  it('validates generic IdeaHandoffC2 guardrails before any provider-local staging runs', () => {
    const cases: Array<{ label: string; handoffRecord: Record<string, unknown>; message: RegExp }> = [
      {
        label: 'missing campaign_id',
        handoffRecord: (() => {
          const handoff = makeHandoff();
          delete handoff.campaign_id;
          return handoff;
        })(),
        message: /missing campaign_id/i,
      },
      {
        label: 'non-short-id node_id',
        handoffRecord: makeHandoff({ node_id: 'not-a-short-id' }),
        message: /node_id.*short handle id/i,
      },
      {
        label: 'non-iso promoted_at',
        handoffRecord: makeHandoff({ promoted_at: 'not-a-datetime' }),
        message: /promoted_at.*date-time/i,
      },
      {
        label: 'grounding audit fail',
        handoffRecord: makeHandoff({
          grounding_audit: {
            status: 'fail',
            folklore_risk_score: 0.9,
            failures: ['unsupported claim'],
            timestamp: '2026-03-13T00:00:00Z',
          },
        }),
        message: /grounding_audit\.status=pass/i,
      },
      {
        label: 'reduction audit missing',
        handoffRecord: makeHandoff({
          reduction_report: {
            abstract_problem: 'bridge_problem',
            reduction_map: Array.from({ length: 8 }, (_, i) => ({ source: 'x' + i, target: 'y' + i, mapping: 'identity' })),
            assumptions_and_limits: [{ assumption_id: 'bounded', statement: 'The input is bounded.' }],
            known_solutions: ['direct', 'iterative'].map(name => ({
              name, prerequisites: ['finite input'], failure_modes: ['overflow'], reference_uris: ['https://example.org/' + name],
            })),
            transfer_plan: [{ step: 'Map inputs', expected_output: 'coordinates', acceptance: 'round trip' }],
            compatibility_checks: ['units', 'limits'],
            minimal_toy_check: { setup: 'zero', expected_result: 'zero', pass_fail_criteria: 'equality' },
            kill_criteria: ['irreversible mapping'],
          },
        }),
        message: /requires reduction_audit/i,
      },
      {
        label: 'missing idea_card',
        handoffRecord: (() => {
          const handoff = makeHandoff();
          delete handoff.idea_card;
          return handoff;
        })(),
        message: /missing idea_card/i,
      },
      {
        label: 'embedded method',
        handoffRecord: makeHandoff({
          idea_card: {
            ...(makeHandoff().idea_card as Record<string, unknown>),
            method_spec: { files: [], run_card: {} },
          },
        }),
        message: /method_spec|additional properties/i,
      },
      {
        label: 'claim without support type',
        handoffRecord: makeHandoff({
          idea_card: {
            ...(makeHandoff().idea_card as Record<string, unknown>),
            claims: [{ claim_text: 'Claim A', evidence_uris: [] }],
          },
        }),
        message: /support_type/i,
      },
      {
        label: 'empty claims',
        handoffRecord: makeHandoff({
          idea_card: {
            ...(makeHandoff().idea_card as Record<string, unknown>),
            claims: [],
          },
        }),
        message: /claims/i,
      },
      {
        label: 'non-string hypothesis',
        handoffRecord: makeHandoff({
          idea_card: {
            ...(makeHandoff().idea_card as Record<string, unknown>),
            testable_hypotheses: ['valid', 42, null],
          },
        }),
        message: /testable_hypotheses\[1\].*string/i,
      },
    ];

    for (const testCase of cases) {
      expect(() => parseIdeaHandoffRecord({
        handoffRecord: testCase.handoffRecord,
        handoffUri: `/tmp/${testCase.label}.json`,
      })).toThrow(testCase.message);
    }
  });

  it('does not bypass the original ledger through an alias or write another run’s handoff through a link', () => {
    const project = makeTmpDir('staged-idea-owner-');
    CLEANUP_DIRS.push(project);
    const runs = path.join(project, 'artifacts/runs');
    const stage = (runDir: string) => stageIdeaArtifactsIntoRun({ runDir, handoffRecord: makeHandoff(), handoffUri: 'file:///method.json' });
    fs.mkdirSync(path.join(runs, 'next'), { recursive: true });
    fs.mkdirSync(path.join(project, '.nullius'));
    fs.writeFileSync(path.join(project, '.nullius/ledger.jsonl'), JSON.stringify({ event_type: 'native_execution_abandoned', run_id: 'closed' }) + '\n');
    fs.symlinkSync(runs, path.join(project, 'alias'), 'dir');
    expect(() => stage(path.join(project, 'alias/closed'))).toThrow(/abandoned/);
    const old = path.join(runs, 'closed/artifacts');
    fs.mkdirSync(old, { recursive: true });
    fs.symlinkSync(old, path.join(runs, 'next/artifacts'), 'dir');
    expect(() => stage(path.join(runs, 'next'))).toThrow(/symbolic link/);
    expect(fs.readdirSync(old)).toEqual([]);
  });

  it('stages canonical artifacts and loads planning-visible hints from the snapshot without reparsing the source handoff', () => {
    const tmpDir = makeTmpDir('staged-idea-artifacts-');
    CLEANUP_DIRS.push(tmpDir);
    const runDir = path.join(tmpDir, 'run-001');
    const handoffPath = path.join(tmpDir, 'idea_handoff_c2_v1.json');
    writeJson(handoffPath, makeHandoff());

    stageIdeaArtifactsIntoRun({
      handoffRecord: readIdeaHandoffRecord(handoffPath),
      handoffUri: handoffPath,
      runDir,
    });

    fs.rmSync(handoffPath, { force: true });

    const staged = loadStagedIdeaSurfaceFromRunDir(runDir);
    expect(staged.outline_seed_path).toBe('artifacts/outline_seed_v1.json');
    expect(staged.outline).toMatchObject({
      thesis: 'Canonical staged-idea parsing should stay generic and fail closed.',
      source_handoff_uri: handoffPath,
    });
    expect(staged.hints).not.toHaveProperty('method_spec');
    expect(staged.hints).toMatchObject({
      campaign_id: 'cccccc01',
      handoff_sha256: payloadHash(makeHandoff()),
    });
  });

  it('fails closed when the staged hints snapshot is missing instead of falling back to source handoff parsing', () => {
    const tmpDir = makeTmpDir('staged-idea-artifacts-');
    CLEANUP_DIRS.push(tmpDir);
    const runDir = path.join(tmpDir, 'run-002');
    const handoffPath = path.join(tmpDir, 'idea_handoff_c2_v1.json');
    writeJson(handoffPath, makeHandoff());

    stageIdeaArtifactsIntoRun({
      handoffRecord: readIdeaHandoffRecord(handoffPath),
      handoffUri: handoffPath,
      runDir,
    });
    fs.rmSync(path.join(runDir, 'artifacts', 'idea_handoff_hints_v1.json'), { force: true });

    expect(() => loadStagedIdeaSurfaceFromRunDir(runDir)).toThrow(/idea_handoff_hints_v1\.json missing for run/i);
  });

  it('fails closed when staged hints provenance drifts from outline provenance', () => {
    const tmpDir = makeTmpDir('staged-idea-artifacts-');
    CLEANUP_DIRS.push(tmpDir);
    const runDir = path.join(tmpDir, 'run-003');
    const handoffPath = path.join(tmpDir, 'idea_handoff_c2_v1.json');
    writeJson(handoffPath, makeHandoff());

    stageIdeaArtifactsIntoRun({
      handoffRecord: readIdeaHandoffRecord(handoffPath),
      handoffUri: handoffPath,
      runDir,
    });

    const hintsSnapshotPath = path.join(runDir, 'artifacts', 'idea_handoff_hints_v1.json');
    const hintsSnapshot = JSON.parse(fs.readFileSync(hintsSnapshotPath, 'utf-8')) as {
      source_handoff_uri: string;
    };
    hintsSnapshot.source_handoff_uri = 'provider://records/other-run/artifact/other_handoff.json';
    writeJson(hintsSnapshotPath, hintsSnapshot);

    expect(() => loadStagedIdeaSurfaceFromRunDir(runDir)).toThrow(
      /source_handoff_uri does not match outline_seed_v1\.json provenance/i,
    );
  });
});

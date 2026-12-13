import { describe, expect, it } from 'vitest';
import type { ReproducibilityProjection, ResearchOutcome } from '../src/index.js';
import { assignContentAddress, sha256Hex } from '../src/index.js';
import {
  deriveReproducibilityProjection,
  evaluateRdiGate,
  validateAsset,
  type CurrentRdiEligibility,
} from '../src/validation/index.js';
import { createOutcome, createStrategy } from './fixtures.js';
import { createVerificationProjectionFixture } from './verification-fixtures.js';

const scores = { novelty: 1, generality: 1, significance: 1, citation_impact: 1 };

function current(outcome: ResearchOutcome, projection: ReproducibilityProjection): CurrentRdiEligibility {
  return {
    run_id: outcome.produced_by.run_id ?? 'run-1',
    outcome_id: outcome.outcome_id,
    subject_verdict_ref: { ...projection.refs.subject_verdict },
    validity: 'active',
    decision: 'allow',
  };
}

function verified(outcome: ResearchOutcome, linkedOutcomeId?: string) {
  return createVerificationProjectionFixture('verified', {
    sourceRefs: outcome.artifacts,
    linkedIdentifiers: linkedOutcomeId ? [{ id_kind: 'outcome_id', id_value: linkedOutcomeId }] : undefined,
    checkRunRefs: [{ uri: 'rep://run-1/check', sha256: sha256Hex('matched') }],
    missingDecisiveChecks: [],
    verdictSummary: 'The original result passed.',
  });
}

describe('RDI gate', () => {
  it('admits only the verified source set and an eligible status for one fixed projection', () => {
    const original = createOutcome(createStrategy(), { status: 'pending' });
    const projection = deriveReproducibilityProjection(verified(original));
    const [artifact] = original.artifacts;
    const changed = { ...artifact, sha256: sha256Hex('changed') };
    const alternate = { ...artifact, uri: 'rep://run-1/other' };
    const other = { ...original.produced_by, run_id: 'run-2' };
    const missing = { agent_id: original.produced_by.agent_id };

    function score(edit: Partial<ResearchOutcome>) {
      const outcome = assignContentAddress({ ...original, ...edit }, 'outcome_id');
      expect(validateAsset('outcome', outcome).ok).toBe(true);
      return evaluateRdiGate({
        outcome, reproducibilityProjection: projection, currentEligibility: current(outcome, projection), scores,
      });
    }

    expect(score({})).toMatchObject({ passed: true, ranking: { rank_score: 1 } });
    const cases: [Partial<ResearchOutcome>, RegExp][] = [
      [{ produced_by: other, artifacts: [changed] }, /run_id must match/],
      [{ artifacts: [changed], metrics: { sum: { value: 56 } } }, /complete verified source set/],
      [{ artifacts: [alternate] }, /complete verified source set/],
      [{ artifacts: [artifact, alternate] }, /complete verified source set/],
      [{ artifacts: [artifact, artifact] }, /complete verified source set/],
      [{ artifacts: [] }, /artifacts/],
      [{ produced_by: missing, artifacts: [changed] }, /nonblank outcome run_id/],
      [{ produced_by: missing }, /nonblank outcome run_id/],
      [{ produced_by: { ...missing, run_id: ' ' } }, /nonblank outcome run_id/],
      [{ status: 'rejected', artifacts: [changed] }, /rejected/],
      [{ status: 'rejected' }, /rejected/],
      [{ status: 'superseded' }, /superseded/],
      [{ superseded_by: sha256Hex('replacement') }, /superseded_by/],
      [{ reproducibility_status: 'failed' }, /reproducibility_status/],
    ];
    for (const [edit, reason] of cases) {
      const result = score(edit);
      expect(result).toMatchObject({ passed: false, ranking: null });
      expect(result.checks).toContainEqual(expect.objectContaining({
        passed: false, message: expect.stringMatching(reason),
      }));
    }
  });

  it('compares the entire reference set independent of order and respects explicit outcome identity', () => {
    const first = createOutcome(createStrategy());
    const [ref] = first.artifacts;
    const second = { ...ref, uri: 'rep://run-1/extra', sha256: sha256Hex('extra') };
    const outcome = assignContentAddress({ ...first, artifacts: [ref, second] }, 'outcome_id');
    const fixture = verified({ ...outcome, artifacts: [second, ref] }, outcome.outcome_id);
    const projection = deriveReproducibilityProjection(fixture);
    const score = (asset: ResearchOutcome) => evaluateRdiGate({
      outcome: asset, reproducibilityProjection: projection, currentEligibility: current(asset, projection), scores,
    });
    expect(score(outcome).passed).toBe(true);
    expect(score(first)).toMatchObject({ passed: false, ranking: null });
    const changed = assignContentAddress({ ...outcome, metrics: { sum: { value: 56 } } }, 'outcome_id');
    expect(score(changed).checks).toContainEqual(expect.objectContaining({
      passed: false, message: expect.stringMatching(/different outcome_id/),
    }));
    expect(score({ ...outcome, metrics: changed.metrics }).checks)
      .toContainEqual(expect.objectContaining({ passed: false, name: 'outcome_content_address' }));
  });

  it('keeps historical scores readable while checking the current outcome, verdict, validity and decision', () => {
    const outcome = createOutcome(createStrategy());
    const projection = deriveReproducibilityProjection(verified(outcome));
    const before = JSON.stringify(outcome);
    const permit = current(outcome, projection);
    const checks: [CurrentRdiEligibility | null, RegExp][] = [
      [null, /required/],
      [{ ...permit, run_id: 'another' }, /run_id/],
      [{ ...permit, outcome_id: sha256Hex('another') }, /outcome_id/],
      [{ ...permit, subject_verdict_ref: { ...permit.subject_verdict_ref, sha256: sha256Hex('prior') } }, /verdict/],
      [{ ...permit, validity: 'void' }, /void/],
      [{ ...permit, validity: 'superseded' }, /superseded/],
      [{ ...permit, validity: 'unknown' }, /unknown/],
      [{ ...permit, decision: 'pending' }, /pending/],
      [{ ...permit, decision: 'reject' }, /reject/],
    ];
    for (const [currentEligibility, reason] of checks) {
      const result = evaluateRdiGate({ outcome, reproducibilityProjection: projection, currentEligibility, scores });
      expect(result).toMatchObject({ passed: false, ranking: null });
      expect(result.checks).toContainEqual({
        name: 'current_reuse_eligibility', passed: false, message: expect.stringMatching(reason),
      });
    }
    expect(JSON.stringify(outcome)).toBe(before);
    expect(validateAsset('outcome', JSON.parse(before)).data?.rdi_scores?.rank_score).toBe(0.6);

    const historical = assignContentAddress({
      ...outcome, produced_by: { agent_id: outcome.produced_by.agent_id },
    }, 'outcome_id');
    expect(validateAsset('outcome', historical).data?.rdi_scores?.rank_score).toBe(0.6);
    expect(evaluateRdiGate({
      outcome: historical, reproducibilityProjection: projection, currentEligibility: current(historical, projection), scores,
    })).toMatchObject({ passed: false, ranking: null });
  });

  it('fails closed on unbound or contradictory projections', () => {
    const outcome = createOutcome(createStrategy());
    const projection = deriveReproducibilityProjection(verified(outcome));
    const changes: Partial<ReproducibilityProjection>[] = [
      { source_artifacts_sha256: null },
      { source_artifacts_sha256: undefined },
      { subject_kind: 'forbidden_proxy' },
      { verdict_status: 'failed' },
      { decisive_check_missing: true },
      { coverage_summary: { ...projection.coverage_summary, subjects_verified: 0 } },
      { coverage_summary: { ...projection.coverage_summary, subjects_failed: 1 } },
      { coverage_summary: { ...projection.coverage_summary, subjects_total: 2 } },
    ];
    for (const change of changes) {
      expect(evaluateRdiGate({
        outcome, reproducibilityProjection: { ...projection, ...change }, currentEligibility: current(outcome, projection), scores,
      })).toMatchObject({ passed: false, ranking: null });
    }
  });

  it('keeps every emitted rank finite, within the unit interval and storable under the outcome schema', () => {
    const outcome = createOutcome(createStrategy());
    const projection = deriveReproducibilityProjection(verified(outcome));
    const input = { outcome, reproducibilityProjection: projection, currentEligibility: current(outcome, projection), scores };
    for (const bad of [NaN, Infinity, -Infinity, -0.5, 1.01]) {
      expect(() => evaluateRdiGate({ ...input, scores: { ...scores, novelty: bad } })).toThrow(/novelty/);
      expect(() => evaluateRdiGate({ ...input, weights: { citation_impact: bad } })).toThrow(/weights.citation_impact/);
    }
    expect(() => evaluateRdiGate({ ...input, weights: { novelty: 0.8 } })).toThrow(/sum to 1/);
    expect(() => evaluateRdiGate({ ...input, weights: { novelty: 0.2 } })).toThrow(/sum to 1/);
    for (const weights of [
      { novelty: 0.5, generality: 0.1, significance: 0.1, citation_impact: 0.3 },
      { novelty: 0.7, generality: 0.1, significance: 0.1, citation_impact: 0.1 },
      { novelty: 0.3, generality: 0.3 },
    ]) {
      const { ranking } = evaluateRdiGate({ ...input, weights });
      expect(ranking?.rank_score).toBe(1);
      const stored = assignContentAddress({ ...outcome, rdi_scores: ranking }, 'outcome_id');
      expect(validateAsset('outcome', stored).ok).toBe(true);
    }
    expect(evaluateRdiGate({
      ...input, scores: { ...scores, novelty: 0 },
      weights: { novelty: 1, generality: 0, significance: 0, citation_impact: 0 },
    }).ranking?.rank_score).toBe(0);
  });

  it('passes only structurally backed decisive verification truth and computes a rank for passed assets', () => {
    const strategy = createStrategy();
    const outcome = createOutcome(strategy, { reproducibility_status: 'verified' });
    const projection = deriveReproducibilityProjection(createVerificationProjectionFixture('verified', {
      sourceRefs: outcome.artifacts,
      checkRunRefs: [{
        uri: 'rep://run-1/artifacts/verification_check_run_result.json',
        kind: 'verification_check_run',
        sha256: 'a'.repeat(64),
      }],
      missingDecisiveChecks: [],
      verdictSummary: 'Decisive verification completed successfully.',
    }));

    const gateResult = evaluateRdiGate({
      outcome,
      reproducibilityProjection: projection,
      currentEligibility: current(outcome, projection),
      scores: {
        novelty: 0.5,
        generality: 0.25,
        significance: 0.75,
        citation_impact: 1,
      },
    });

    expect(gateResult.passed).toBe(true);
    expect(gateResult.ranking?.rank_score).toBeCloseTo(0.6);
    expect(gateResult.ranking?.gate_passed).toBe(true);
    expect(gateResult.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'verification_projection_present', passed: true }),
      expect.objectContaining({ name: 'verification_projection_source', passed: true }),
      expect.objectContaining({ name: 'verification_projection_matches_outcome', passed: true }),
      expect.objectContaining({ name: 'integrity_gate_ready', passed: true }),
    ]));
  });

  it('fails closed when the verification projection is missing', () => {
    const strategy = createStrategy();
    const outcome = createOutcome(strategy, { reproducibility_status: 'verified' });

    const gateResult = evaluateRdiGate({
      outcome,
      reproducibilityProjection: null,
      currentEligibility: null,
    });

    expect(gateResult.passed).toBe(false);
    expect(gateResult.ranking).toBeNull();
    expect(gateResult.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'verification_projection_present',
        passed: false,
        message: 'Verification projection is required before RDI reuse.',
      }),
      expect.objectContaining({
        name: 'verification_projection_source',
        passed: false,
      }),
      expect.objectContaining({
        name: 'verification_projection_matches_outcome',
        passed: false,
      }),
      expect.objectContaining({
        name: 'integrity_gate_ready',
        passed: false,
        message: 'Verification projection is required before gate evaluation.',
      }),
    ]));
  });

  it('fails closed when decisive verification is still pending', () => {
    const strategy = createStrategy();
    const outcome = createOutcome(strategy, { reproducibility_status: 'verified' });
    const projection = deriveReproducibilityProjection(createVerificationProjectionFixture('not_attempted', { sourceRefs: outcome.artifacts }));

    const gateResult = evaluateRdiGate({
      outcome,
      reproducibilityProjection: projection,
      currentEligibility: current(outcome, projection),
    });

    expect(gateResult.passed).toBe(false);
    expect(gateResult.ranking).toBeNull();
    expect(gateResult.checks).toContainEqual({
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Integrity gate is pending decisive verification: Decisive verification is still pending.',
    });
  });

  it('fails closed when verification is blocked by execution failure', () => {
    const strategy = createStrategy();
    const outcome = createOutcome(strategy, { reproducibility_status: 'verified' });
    const projection = deriveReproducibilityProjection(createVerificationProjectionFixture('blocked', { sourceRefs: outcome.artifacts }));

    const gateResult = evaluateRdiGate({
      outcome,
      reproducibilityProjection: projection,
      currentEligibility: current(outcome, projection),
    });

    expect(gateResult.passed).toBe(false);
    expect(gateResult.ranking).toBeNull();
    expect(gateResult.checks).toContainEqual({
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Integrity gate is blocked: Execution failed before decisive verification completed.',
    });
  });

  it('fails closed when decisive verification completed with a failed verdict', () => {
    const strategy = createStrategy();
    const outcome = createOutcome(strategy, { reproducibility_status: 'verified' });
    const projection = deriveReproducibilityProjection(createVerificationProjectionFixture('failed', {
      sourceRefs: outcome.artifacts,
      checkRunRefs: [{
        uri: 'rep://run-1/artifacts/verification_check_run_result.json',
        kind: 'verification_check_run',
        sha256: 'd'.repeat(64),
      }],
      missingDecisiveChecks: [],
      verdictSummary: 'Decisive verification found a mismatch.',
    }));

    const gateResult = evaluateRdiGate({
      outcome,
      reproducibilityProjection: projection,
      currentEligibility: current(outcome, projection),
    });

    expect(gateResult.passed).toBe(false);
    expect(gateResult.ranking).toBeNull();
    expect(gateResult.checks).toContainEqual({
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Integrity gate is blocked: Decisive verification found a mismatch.',
    });
  });

  it('fails closed when the verification projection run_id does not match the outcome provenance', () => {
    const strategy = createStrategy();
    const outcome = createOutcome(strategy, { reproducibility_status: 'verified' });
    outcome.produced_by.run_id = 'run-2';
    outcome.outcome_id = assignContentAddress(outcome, 'outcome_id').outcome_id;
    const projection = deriveReproducibilityProjection(createVerificationProjectionFixture('verified', {
      sourceRefs: outcome.artifacts,
      checkRunRefs: [{
        uri: 'rep://run-1/artifacts/verification_check_run_result.json',
        kind: 'verification_check_run',
        sha256: 'c'.repeat(64),
      }],
      missingDecisiveChecks: [],
      verdictSummary: 'Decisive verification completed successfully.',
    }));

    const gateResult = evaluateRdiGate({
      outcome,
      reproducibilityProjection: projection,
      currentEligibility: current(outcome, projection),
    });

    expect(gateResult.passed).toBe(false);
    expect(gateResult.checks).toContainEqual({
      name: 'verification_projection_matches_outcome',
      passed: false,
      message: 'Verification projection run_id must match outcome provenance.',
    });
    expect(gateResult.checks).toContainEqual({
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Integrity gate cannot evaluate until the verification projection matches outcome provenance.',
    });
    expect(gateResult.checks.filter((check) => check.name === 'verification_projection_matches_outcome')).toHaveLength(1);
    expect(gateResult.checks.filter((check) => check.name === 'integrity_gate_ready')).toHaveLength(1);
  });
});

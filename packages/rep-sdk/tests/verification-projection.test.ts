import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveReproducibilityProjection } from '../src/validation/index.js';
import { createVerificationProjectionFixture } from './verification-fixtures.js';

describe('verification projection', () => {
  it('refuses a decisive gap with only one matching subject identifier', () => {
    for (const conflict of ['subject_id', 'subject_ref']) {
      const fixture = createVerificationProjectionFixture('verified', {
        checkRunRefs: [{ uri: 'rep://A/check', sha256: 'a'.repeat(64) }],
        missingDecisiveChecks: [],
      });
      fixture.coverage.missing_decisive_checks = [{
        subject_id: conflict === 'subject_id' ? 'other' : fixture.subject.subject_id,
        subject_ref: conflict === 'subject_ref' ? { ...fixture.subjectRef, sha256: '1'.repeat(64) } : fixture.subjectRef,
        check_kind: 'independent', reason: 'not done', priority: 'high',
      }];
      expect(() => deriveReproducibilityProjection(fixture)).toThrow(/gap.*subject_id.*subject_ref/);
    }
  });

  it('allows several gaps per subject but rejects conflicting IDs or references across other subjects', () => {
    const fixture = createVerificationProjectionFixture('verified', {
      checkRunRefs: [{ uri: 'rep://A/check', sha256: 'a'.repeat(64) }],
      missingDecisiveChecks: [],
    });
    const { coverage } = fixture;
    const other = (id: string) => {
      const ref = { uri: 'rep://A/' + id, sha256: id.repeat(64) };
      coverage.subject_refs.push(ref);
      coverage.subject_verdict_refs.push({ ...ref, uri: ref.uri + '-verdict' });
      return {
        subject_id: id, subject_ref: ref, check_kind: 'repeat', priority: 'medium' as const, reason: 'missing',
      };
    };
    const b = other('b');
    const c = other('c');
    Object.assign(coverage.summary, { subjects_total: 3, subjects_partial: 2 });
    coverage.missing_decisive_checks = [b, c, { ...b, check_kind: 'alternative' }];
    expect(deriveReproducibilityProjection(fixture).integrity.gate_decision).toBe('pass');
    for (const conflict of [{ ...b, subject_ref: c.subject_ref }, { ...b, subject_id: 'd' }]) {
      for (const order of [[b, c, conflict], [conflict, c, b]]) {
        coverage.missing_decisive_checks = order;
        expect(() => deriveReproducibilityProjection(fixture)).toThrow(/gap.*subject_id.*subject_ref/);
      }
    }
  });

  it('checks the count partition against distinct references, while allowing other failed subjects', () => {
    const make = () => createVerificationProjectionFixture('verified', {
      checkRunRefs: [{ uri: 'rep://A/check', sha256: 'a'.repeat(64) }],
      missingDecisiveChecks: [],
    });
    for (const changes of [
      { subjects_failed: 1 },
      { subjects_total: 2 },
      { subjects_total: 2, subjects_failed: 1 },
      { subjects_verified: 0, subjects_failed: 1 },
      { subjects_partial: -1, subjects_blocked: 1 },
    ]) {
      const fixture = make();
      Object.assign(fixture.coverage.summary, changes);
      expect(() => deriveReproducibilityProjection(fixture)).toThrow(/coverage counts/);
    }

    const fixture = make();
    const { coverage, subjectRef, verdictRef } = fixture;
    const other = { uri: 'rep://A/other', sha256: 'b'.repeat(64) };
    coverage.subject_refs.push(other);
    coverage.subject_verdict_refs.push({ uri: 'rep://A/other-verdict', sha256: 'c'.repeat(64) });
    Object.assign(coverage.summary, { subjects_total: 2, subjects_failed: 1 });
    expect(deriveReproducibilityProjection(fixture).integrity.gate_decision).toBe('pass');
    coverage.subject_refs[1] = subjectRef;
    expect(() => deriveReproducibilityProjection(fixture)).toThrow(/coverage counts/);
    coverage.subject_refs[1] = other;
    coverage.subject_verdict_refs[1] = verdictRef;
    expect(() => deriveReproducibilityProjection(fixture)).toThrow(/coverage counts/);
  });

  it('binds the complete source set to an unambiguous canonical digest and snapshots the references', () => {
    const first = { uri: 'rep://A/1', sha256: 'a'.repeat(64) };
    const second = { uri: 'rep://A/2', sha256: 'b'.repeat(64) };
    const fixture = createVerificationProjectionFixture('not_attempted', { sourceRefs: [second, first] });
    const expected = createHash('sha256')
      .update(JSON.stringify([[first.uri, first.sha256], [second.uri, second.sha256]]))
      .digest('hex');
    const projection = deriveReproducibilityProjection(fixture);
    first.sha256 = '0'.repeat(64);
    fixture.verdictRef.uri = 'rep://A/replaced';
    expect(projection.source_artifacts_sha256).toBe(expected);
    expect(projection.refs.subject_verdict.uri).not.toBe(fixture.verdictRef.uri);

    for (const sourceRefs of [[], [first, first], [{ ...first, sha256: 'bad' }], [{ ...first, uri: '' }]]) {
      const unbound = createVerificationProjectionFixture('not_attempted', { sourceRefs });
      expect(deriveReproducibilityProjection(unbound).source_artifacts_sha256).toBeNull();
    }
  });

  it('does not accept a malformed check reference or an empty verdict digest', () => {
    const fixture = createVerificationProjectionFixture('verified', {
      checkRunRefs: [{ uri: 'rep://A/check', sha256: 'bad' }],
      missingDecisiveChecks: [],
    });
    expect(() => deriveReproducibilityProjection(fixture)).toThrow(/check_run_refs/);
    const unbound = createVerificationProjectionFixture('not_attempted');
    unbound.verdictRef.sha256 = '';
    expect(() => deriveReproducibilityProjection(unbound)).toThrow(/subject_verdict_refs/);
  });

  it('refuses ambiguous explicit outcome links', () => {
    const linkedIdentifiers = ['a', 'b'].map((letter) => ({ id_kind: 'outcome_id', id_value: letter.repeat(64) }));
    const fixture = createVerificationProjectionFixture('not_attempted', { linkedIdentifiers });
    expect(() => deriveReproducibilityProjection(fixture)).toThrow(/unambiguous linked outcome_id/);
  });

  it('derives pending reproducibility truth from not_attempted verification artifacts', () => {
    const fixture = createVerificationProjectionFixture('not_attempted');

    const projection = deriveReproducibilityProjection(fixture);

    expect(projection.reproducibility_status).toBe('pending');
    expect(projection.verdict_status).toBe('not_attempted');
    expect(projection.decisive_check_missing).toBe(true);
    expect(projection.missing_decisive_checks).toEqual([
      {
        check_kind: 'decisive_verification_pending',
        reason: 'Decisive verification has not run yet.',
        priority: 'high',
      },
    ]);
    expect(projection.integrity).toEqual({
      status: 'pending_decisive_verification',
      gate_decision: 'hold',
      summary: 'Decisive verification is still pending.',
    });
    expect(projection.refs).toEqual({
      subject: fixture.subjectRef,
      subject_verdict: fixture.verdictRef,
      coverage: fixture.coverageRef,
    });
  });

  it('derives blocked reproducibility truth without fabricating report or check-run authority', () => {
    const fixture = createVerificationProjectionFixture('blocked');

    const projection = deriveReproducibilityProjection(fixture);

    expect(projection.reproducibility_status).toBe('blocked');
    expect(projection.summary).toContain('Execution failed');
    expect(projection.integrity).toEqual({
      status: 'blocked_by_execution_failure',
      gate_decision: 'block',
      summary: 'Execution failed before decisive verification completed.',
    });
    expect(Object.keys(projection.refs).sort()).toEqual(['coverage', 'subject', 'subject_verdict']);
    expect('check_run_refs' in projection).toBe(false);
    expect('reproducibility_report_ref' in projection).toBe(false);
    expect('integrity_report_ref' in projection).toBe(false);
  });

  it('derives decisive failed truth when executed checks back a failed verdict', () => {
    const fixture = createVerificationProjectionFixture('failed', {
      checkRunRefs: [{
        uri: 'rep://run-1/artifacts/verification_check_run_result.json',
        kind: 'verification_check_run',
        sha256: 'f'.repeat(64),
      }],
      missingDecisiveChecks: [],
      verdictSummary: 'Decisive verification found a mismatch.',
    });

    const projection = deriveReproducibilityProjection(fixture);

    expect(projection.reproducibility_status).toBe('failed');
    expect(projection.integrity).toEqual({
      status: 'decisive_verification_failed',
      gate_decision: 'block',
      summary: 'Decisive verification found a mismatch.',
    });
  });

  it('derives pending truth from partial verdicts', () => {
    const fixture = createVerificationProjectionFixture('partial', {
      verdictSummary: 'One supporting check ran, but decisive verification is still incomplete.',
    });

    const projection = deriveReproducibilityProjection(fixture);

    expect(projection.reproducibility_status).toBe('pending');
    expect(projection.integrity).toEqual({
      status: 'pending_decisive_verification',
      gate_decision: 'hold',
      summary: 'One supporting check ran, but decisive verification is still incomplete.',
    });
  });

  it.each(['verified', 'failed'] as const)(
    'fails closed when a decisive %s verdict lacks executed check refs',
    (status) => {
      const fixture = createVerificationProjectionFixture(status, {
        missingDecisiveChecks: [],
        verdictSummary: `A decisive ${status} verification was claimed without backing checks.`,
      });

      expect(() => deriveReproducibilityProjection(fixture)).toThrow(
        'Verification projection requires verdict.check_run_refs for decisive verified/failed verdicts.',
      );
    },
  );

  it('fails closed when decisive verdicts still carry missing decisive checks', () => {
    const fixture = createVerificationProjectionFixture('verified', {
      checkRunRefs: [{
        uri: 'rep://run-1/artifacts/verification_check_run_result.json',
        kind: 'verification_check_run',
        sha256: 'b'.repeat(64),
      }],
      verdictSummary: 'A decisive verification succeeded, but decisive gaps were still reported.',
    });

    expect(() => deriveReproducibilityProjection(fixture)).toThrow(
      'Verification projection cannot claim a decisive verified/failed verdict while missing decisive checks remain.',
    );
  });

  it('fails closed when coverage linkage does not include the subject ref', () => {
    const fixture = createVerificationProjectionFixture('not_attempted');
    fixture.coverage.subject_refs = [];

    expect(() => deriveReproducibilityProjection(fixture)).toThrow(
      'Verification projection requires coverage.subject_refs to include the supplied subjectRef.',
    );
  });
});

import type { ArtifactRef } from '../model/artifact.js';
import { hashCanonicalValue } from '../protocol/content-hash.js';
import type {
  MissingDecisiveCheck,
  ReproducibilityProjection,
  ReproducibilityProjectionStatus,
  VerificationCoverage,
  VerificationCoverageSummary,
  VerificationIntegritySemantics,
  VerificationSubject,
  VerificationSubjectVerdict,
} from '../model/verification-projection.js';

export interface DeriveReproducibilityProjectionInput {
  subject: VerificationSubject;
  subjectRef: ArtifactRef;
  verdict: VerificationSubjectVerdict;
  verdictRef: ArtifactRef;
  coverage: VerificationCoverage;
  coverageRef: ArtifactRef;
}

function hasArtifactIdentity(ref: ArtifactRef): boolean {
  return typeof ref?.uri === 'string' && !!ref.uri.trim()
    && typeof ref.sha256 === 'string' && /^[0-9a-f]{64}$/.test(ref.sha256);
}

// The same URI cannot denote two sources within one verified set.
export function artifactSetDigest(refs: readonly ArtifactRef[]): string | null {
  if (!Array.isArray(refs) || !refs.length) return null;
  const byUri = new Map<string, string>();
  for (const ref of refs) {
    if (!hasArtifactIdentity(ref) || byUri.has(ref.uri)) return null;
    byUri.set(ref.uri, ref.sha256);
  }
  return hashCanonicalValue([...byUri.keys()].sort().map((uri) => [uri, byUri.get(uri)]));
}

export function sameArtifactRef(left: ArtifactRef, right: ArtifactRef): boolean {
  return hasArtifactIdentity(left) && hasArtifactIdentity(right) && left.uri === right.uri && left.sha256 === right.sha256;
}

function hasArtifactRef(refs: readonly ArtifactRef[], target: ArtifactRef): boolean {
  return refs.some((ref) => sameArtifactRef(ref, target));
}

export function hasConsistentCoverage(
  summary: VerificationCoverageSummary,
  status: VerificationSubjectVerdict['status'],
): boolean {
  if (!summary || !Number.isSafeInteger(summary.subjects_total)) return false;
  const counts = {
    verified: summary.subjects_verified,
    partial: summary.subjects_partial,
    failed: summary.subjects_failed,
    blocked: summary.subjects_blocked,
    not_attempted: summary.subjects_not_attempted,
  };
  return counts[status] > 0
    && Object.values(counts).every((value) => Number.isSafeInteger(value) && value >= 0)
    && Object.values(counts).reduce((sum, value) => sum + value, 0) === summary.subjects_total;
}

function dedupeMissingChecks(checks: readonly MissingDecisiveCheck[]): MissingDecisiveCheck[] {
  const seen = new Set<string>();
  const unique: MissingDecisiveCheck[] = [];

  for (const check of checks) {
    const key = `${check.check_kind}:${check.reason}:${check.priority}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(check);
  }

  return unique;
}

function deriveIntegritySemantics(
  verdict: VerificationSubjectVerdict,
  missingChecks: readonly MissingDecisiveCheck[],
): VerificationIntegritySemantics {
  switch (verdict.status) {
    case 'blocked':
      return {
        status: 'blocked_by_execution_failure',
        gate_decision: 'block',
        summary: verdict.summary,
      };
    case 'verified':
    case 'failed':
      // Decisive terminal truth must stay backed by executed-check evidence.
      if (verdict.check_run_refs.length === 0 || !verdict.check_run_refs.every(hasArtifactIdentity)) {
        throw new Error(
          'Verification projection requires verdict.check_run_refs for decisive verified/failed verdicts.',
        );
      }
      if (missingChecks.length > 0) {
        throw new Error(
          'Verification projection cannot claim a decisive verified/failed verdict while missing decisive checks remain.',
        );
      }
      return {
        status:
          verdict.status === 'verified'
            ? 'decisive_verification_complete'
            : 'decisive_verification_failed',
        gate_decision: verdict.status === 'verified' ? 'pass' : 'block',
        summary: verdict.summary,
      };
    case 'partial':
    case 'not_attempted':
      return {
        status: 'pending_decisive_verification',
        gate_decision: 'hold',
        summary: verdict.summary,
      };
  }
}

function projectVerdictStatus(
  integrityStatus: VerificationIntegritySemantics['status'],
): ReproducibilityProjectionStatus {
  switch (integrityStatus) {
    case 'decisive_verification_complete':
      return 'verified';
    case 'decisive_verification_failed':
      return 'failed';
    case 'blocked_by_execution_failure':
      return 'blocked';
    case 'pending_decisive_verification':
      return 'pending';
  }
}

export function deriveReproducibilityProjection(
  input: DeriveReproducibilityProjectionInput,
): ReproducibilityProjection {
  const { subject, subjectRef, verdict, verdictRef, coverage, coverageRef } = input;

  if (!hasArtifactIdentity(coverageRef)) {
    throw new Error('Verification projection requires a valid coverageRef.');
  }
  if (!subject.run_id.trim() || subject.run_id !== verdict.run_id || subject.run_id !== coverage.run_id) {
    throw new Error('Verification projection requires subject, verdict, and coverage to share one run_id.');
  }
  if (!subject.subject_id.trim() || subject.subject_id !== verdict.subject_id) {
    throw new Error('Verification projection requires verdict.subject_id to match subject.subject_id.');
  }
  if (!sameArtifactRef(verdict.subject_ref, subjectRef)) {
    throw new Error('Verification projection requires verdict.subject_ref to match the supplied subjectRef.');
  }
  if (!hasArtifactRef(coverage.subject_refs, subjectRef)) {
    throw new Error('Verification projection requires coverage.subject_refs to include the supplied subjectRef.');
  }
  if (!hasArtifactRef(coverage.subject_verdict_refs, verdictRef)) {
    throw new Error(
      'Verification projection requires coverage.subject_verdict_refs to include the supplied verdictRef.',
    );
  }

  if (!hasConsistentCoverage(coverage.summary, verdict.status)
      || coverage.summary.subjects_total !== coverage.subject_refs.length
      || coverage.summary.subjects_total !== coverage.subject_verdict_refs.length
      || !artifactSetDigest(coverage.subject_refs) || !artifactSetDigest(coverage.subject_verdict_refs)) {
    throw new Error('Verification coverage counts must agree with the verdict and distinct subject and verdict references.');
  }

  const outcomes = subject.linked_identifiers?.filter((item) => item.id_kind === 'outcome_id') ?? [];
  if (outcomes.length > 1 || (outcomes.length && !/^[0-9a-f]{64}$/.test(outcomes[0].id_value))) {
    throw new Error('Verification projection requires an unambiguous linked outcome_id.');
  }

  // Each URI is already unique in the coverage table. Require every gap,
  // including gaps on other subjects, to preserve the same ID ↔ reference map.
  const listed = new Map(coverage.subject_refs.map((ref) => [ref.uri, ref]));
  const uriById = new Map([[subject.subject_id, subjectRef.uri]]);
  const idByUri = new Map([[subjectRef.uri, subject.subject_id]]);
  const coverageChecks: MissingDecisiveCheck[] = [];
  for (const gap of coverage.missing_decisive_checks) {
    const { subject_id: id, subject_ref: ref } = gap;
    const entry = listed.get(ref.uri);
    if (!id.trim() || !entry || !sameArtifactRef(entry, ref)
        || (uriById.has(id) && uriById.get(id) !== ref.uri)
        || (idByUri.has(ref.uri) && idByUri.get(ref.uri) !== id)) {
      throw new Error('Verification coverage gap has inconsistent subject_id and subject_ref.');
    }
    uriById.set(id, ref.uri);
    idByUri.set(ref.uri, id);
    if (id === subject.subject_id) {
      coverageChecks.push({ check_kind: gap.check_kind, reason: gap.reason, priority: gap.priority });
    }
  }
  const missingDecisiveChecks = dedupeMissingChecks([
    ...verdict.missing_decisive_checks,
    ...coverageChecks,
  ]);
  const integrity = deriveIntegritySemantics(verdict, missingDecisiveChecks);

  return {
    source: 'verification_kernel_v1',
    run_id: subject.run_id,
    subject_id: subject.subject_id,
    subject_kind: subject.subject_kind,
    subject_title: subject.title,
    source_artifacts_sha256: artifactSetDigest(subject.source_refs),
    ...(outcomes.length ? { linked_outcome_id: outcomes[0].id_value } : {}),
    verdict_status: verdict.status,
    reproducibility_status: projectVerdictStatus(integrity.status),
    summary: verdict.summary,
    decisive_check_missing: missingDecisiveChecks.length > 0,
    missing_decisive_checks: missingDecisiveChecks,
    coverage_summary: { ...coverage.summary },
    integrity,
    refs: {
      subject: { ...subjectRef },
      subject_verdict: { ...verdictRef },
      coverage: { ...coverageRef },
    },
  };
}

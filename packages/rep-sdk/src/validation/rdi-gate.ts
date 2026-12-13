import type { ReproducibilityProjection } from '../model/verification-projection.js';
import type { ResearchOutcome, RdiScores } from '../model/research-outcome.js';
import type { ArtifactRef } from '../model/artifact.js';
import { validateAsset } from './asset-validation.js';
import { formatValidationIssues } from './result.js';
import { getSchemaValidator, toValidationIssues } from './schema-registry.js';
import { artifactSetDigest, hasConsistentCoverage, sameArtifactRef } from './verification-projection.js';

const isCurrentCandidate = getSchemaValidator('research_outcome_v1', 'CurrentRdiCandidate');

export interface RdiWeights {
  novelty: number;
  generality: number;
  significance: number;
  citation_impact: number;
}

export interface RdiGateCheck {
  name: string;
  passed: boolean;
  message: string;
}

/** Current observation supplied by the caller, separate from the stored outcome. */
export interface CurrentRdiEligibility {
  run_id: string;
  outcome_id: string;
  subject_verdict_ref: ArtifactRef;
  validity: 'active' | 'void' | 'superseded' | 'unknown';
  decision: 'allow' | 'reject' | 'pending';
}

export interface EvaluateRdiGateOptions {
  outcome: ResearchOutcome;
  // This projection must come from a verification_kernel_v1 structural read.
  reproducibilityProjection: ReproducibilityProjection | null;
  currentEligibility: CurrentRdiEligibility | null;
  scores?: Omit<RdiScores, 'gate_passed' | 'rank_score'>;
  weights?: Partial<RdiWeights>;
}

export interface RdiGateResult {
  passed: boolean;
  checks: RdiGateCheck[];
  ranking: RdiScores | null;
}

const DEFAULT_WEIGHTS: RdiWeights = {
  novelty: 0.4,
  generality: 0.2,
  significance: 0.2,
  citation_impact: 0.2,
};

function assertUnitInterval(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be between 0 and 1.`);
  }
}

function projectionMismatch(
  outcome: ResearchOutcome,
  projection: ReproducibilityProjection | null,
): string | undefined {
  if (!projection) return 'Verification projection is required before provenance matching.';
  const runId = outcome.produced_by?.run_id;
  if (typeof runId !== 'string' || !runId.trim()) return 'A nonblank outcome run_id is required.';
  if (projection.run_id !== runId) {
    return 'Verification projection run_id must match outcome provenance.';
  }
  if (projection.subject_kind !== 'result') return 'Verification must concern a result.';
  if (!projection.source_artifacts_sha256
      || projection.source_artifacts_sha256 !== artifactSetDigest(outcome.artifacts)) {
    return 'Outcome artifacts must match the complete verified source set by URI and SHA-256.';
  }
  if (projection.linked_outcome_id !== undefined && projection.linked_outcome_id !== outcome.outcome_id) {
    return 'Verification subject links a different outcome_id.';
  }
  return undefined;
}

function eligibilityFailure(options: EvaluateRdiGateOptions): string | undefined {
  const { outcome, currentEligibility: current, reproducibilityProjection: projection } = options;
  if (!current) return 'A current reuse decision is required.';
  if (current.run_id !== outcome.produced_by?.run_id || current.outcome_id !== outcome.outcome_id) {
    return 'Reuse decision must match both run_id and outcome_id.';
  }
  if (!current.subject_verdict_ref || !projection?.refs?.subject_verdict
      || !sameArtifactRef(current.subject_verdict_ref, projection.refs.subject_verdict)) {
    return 'Reuse decision must match the current subject verdict reference.';
  }
  if (current.validity !== 'active') return `Current validity is ${current.validity}.`;
  if (current.decision !== 'allow') return `Current reuse decision is ${current.decision}.`;
  return undefined;
}

function evaluateReproducibilityCheck(
  matchesOutcome: boolean,
  projection: ReproducibilityProjection | null,
): RdiGateCheck {
  if (!projection) {
    return {
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Verification projection is required before gate evaluation.',
    };
  }

  if (!projection.integrity || projection.source !== 'verification_kernel_v1') {
    return {
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Integrity gate cannot evaluate until the verification projection derives from verification_kernel_v1 artifacts.',
    };
  }

  if (!matchesOutcome) {
    return {
      name: 'integrity_gate_ready',
      passed: false,
      message: 'Integrity gate cannot evaluate until the verification projection matches outcome provenance.',
    };
  }

  if (projection.integrity.gate_decision === 'pass') {
    if (projection.integrity.status !== 'decisive_verification_complete'
        || projection.verdict_status !== 'verified' || projection.reproducibility_status !== 'verified'
        || projection.decisive_check_missing !== false || projection.missing_decisive_checks?.length !== 0
        || !hasConsistentCoverage(projection.coverage_summary, 'verified')) {
      return {
        name: 'integrity_gate_ready',
        passed: false,
        message: 'A pass requires consistent decisive verification and coverage.',
      };
    }
    return {
      name: 'integrity_gate_ready',
      passed: true,
      message: `Integrity gate is satisfied by verification truth: ${projection.integrity.summary}`,
    };
  }

  return {
    name: 'integrity_gate_ready',
    passed: false,
    message:
      projection.integrity.gate_decision === 'block'
        ? `Integrity gate is blocked: ${projection.integrity.summary}`
        : `Integrity gate is pending decisive verification: ${projection.integrity.summary}`,
  };
}

export function evaluateRdiGate(options: EvaluateRdiGateOptions): RdiGateResult {
  const { outcome, reproducibilityProjection, scores } = options;
  const weights = { ...DEFAULT_WEIGHTS, ...options.weights };

  const asset = validateAsset('outcome', outcome);
  const candidate: boolean = isCurrentCandidate(outcome);
  const candidateIssues = outcome.superseded_by
    ? 'superseded_by is set.'
    : formatValidationIssues(toValidationIssues(isCurrentCandidate.errors));
  const mismatch = projectionMismatch(outcome, reproducibilityProjection);
  const ineligible = eligibilityFailure(options);
  const kernel = reproducibilityProjection?.source === 'verification_kernel_v1';
  const checks: RdiGateCheck[] = [
    {
      name: 'outcome_content_address',
      passed: asset.ok,
      message: asset.ok ? 'Outcome content address is valid.' : formatValidationIssues(asset.issues),
    },
    {
      name: 'outcome_current_candidate',
      passed: candidate,
      message: candidate
        ? 'Outcome status and provenance permit evaluation.'
        : `Ineligible outcome (${outcome.status}). ${candidateIssues}`,
    },
    {
      name: 'verification_projection_present',
      passed: !!reproducibilityProjection,
      message: reproducibilityProjection
        ? 'Verification projection is present.'
        : 'Verification projection is required before RDI reuse.',
    },
    {
      name: 'verification_projection_source',
      passed: kernel,
      message: kernel
        ? 'Verification projection source is verification_kernel_v1.'
        : 'Verification projection must derive from verification_kernel_v1 artifacts.',
    },
    {
      name: 'verification_projection_matches_outcome',
      passed: mismatch === undefined,
      message: mismatch ?? 'Verification projection matches outcome provenance and artifacts.',
    },
    {
      name: 'current_reuse_eligibility',
      passed: ineligible === undefined,
      message: ineligible ?? 'Current reuse decision allows this outcome and verdict.',
    },
    evaluateReproducibilityCheck(mismatch === undefined, reproducibilityProjection),
  ];

  const passed = checks.every((check) => check.passed);
  if (!passed || !scores) {
    return { passed, checks, ranking: null };
  }

  const dimensions = Object.keys(DEFAULT_WEIGHTS) as (keyof RdiWeights)[];
  let total = 0;
  let weighted = 0;
  for (const key of dimensions) {
    assertUnitInterval(key, scores[key]);
    assertUnitInterval(`weights.${key}`, weights[key]);
    total += weights[key];
    weighted += scores[key] * weights[key];
  }
  // Allow roundoff in the three additions only. A partial override must
  // preserve a unit sum after the remaining defaults are applied.
  if (Math.abs(total - 1) > 2 * Number.EPSILON) {
    throw new RangeError('RDI weights must sum to 1.');
  }
  const rank_score = weighted / total;
  assertUnitInterval('rank_score', rank_score);

  return {
    passed,
    checks,
    ranking: {
      gate_passed: true,
      novelty: scores.novelty,
      generality: scores.generality,
      significance: scores.significance,
      citation_impact: scores.citation_impact,
      rank_score,
    },
  };
}

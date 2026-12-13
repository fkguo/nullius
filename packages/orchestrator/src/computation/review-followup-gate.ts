import { evaluateVerificationKernelGateV1, type ComputationResultV1, type WritingReviewBridgeV1 } from '@nullius/shared';
import { readVerificationIndex } from '../orch-tools/validation-chain-binding.js';

export type ReviewFollowupGateDecision = 'pass' | 'block' | 'advisory_only' | 'unavailable';

export type ReviewFollowupGateResult = {
  decision: ReviewFollowupGateDecision;
  reason?: string;
};

export function evaluateReviewFollowupGate(params: {
  bridge: WritingReviewBridgeV1;
  computationResult: ComputationResultV1;
  projectRoot: string;
  runDir: string;
}): ReviewFollowupGateResult {
  if (params.bridge.bridge_kind !== 'review') {
    return { decision: 'unavailable' };
  }

  // A bridge is a snapshot of a draft. Verification can advance after the
  // draft is staged, so follow the current result index, never the snapshot.
  const refs = params.computationResult.verification_refs;
  if (!refs?.subject_refs?.length || !refs.subject_verdict_refs?.length || !refs.coverage_refs?.length) {
    return { decision: 'unavailable' };
  }

  try {
    const { subject, verdict, coverage, decisive } = readVerificationIndex({
      ...params, runId: params.bridge.run_id,
    });
    if (decisive.some(item => item.check.status === 'failed' || item.check.status === 'blocked')) {
      return { decision: 'block', reason: 'Decisive verification found a mismatch or was blocked.' };
    }
    const gate = evaluateVerificationKernelGateV1({
      expected_run_id: params.bridge.run_id,
      subject,
      verdict,
      coverage,
    });

    if (gate.decision === 'block') {
      return {
        decision: 'block',
        reason: gate.summary,
      };
    }
    if (gate.decision === 'hold') {
      return {
        decision: 'advisory_only',
        reason: gate.summary,
      };
    }
    if (gate.decision === 'pass') {
      if (!decisive.length || decisive.some(item => item.check.status !== 'passed')) {
        return { decision: 'unavailable', reason: 'Verified subject lacks passing decisive checks.' };
      }
      return { decision: 'pass' };
    }
    return {
      decision: 'unavailable',
      reason: gate.summary,
    };
  } catch (error) {
    return {
      decision: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

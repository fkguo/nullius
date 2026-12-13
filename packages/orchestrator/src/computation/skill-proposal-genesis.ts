import { runDirFor } from '../run-paths.js';
import { makeRunArtifactUri } from './artifact-refs.js';
import { createHash } from 'node:crypto';
import { shortId } from '@nullius/shared';
import * as path from 'node:path';
import type { ComputationManifestV1, ComputationResultV1, SkillProposalV2 } from '@nullius/shared';
import { writeJsonAtomic } from './io.js';
import { matchingExecutions, readExecutionHistory, type ExecutionHistory } from './execution-history.js';
import { shouldSuppressProposal, skillProposalFingerprint } from '../proposal-decisions.js';

function proposalArtifactPath(projectRoot: string, runId: string): string {
  return path.join(runDirFor(projectRoot, runId), 'skill_proposal_v2.json');
}

function artifactUriToPseudoTraceId(uri: string): string {
  // Deterministic short handle id: first 8 hex chars are a valid short-id
  // (hex is a strict subset of the Crockford base32 alphabet).
  return createHash('sha1').update(uri).digest('hex').slice(0, 8);
}

export function maybeGenerateSkillProposal(params: {
  projectRoot: string;
  runId: string;
  manifest: ComputationManifestV1;
  computationResult: ComputationResultV1;
  history?: ExecutionHistory;
}): {
  proposalPath: string;
  proposal: SkillProposalV2;
  suppressed?: false;
} | {
  suppressed: true;
  proposalFingerprint: string;
  priorProposalId: string;
  decision: string;
} | null {
  if (params.computationResult.execution_status !== 'completed') {
    return null;
  }
  if (params.runId !== params.computationResult.run_id) return null;
  const matches = matchingExecutions(params.history ?? readExecutionHistory(params.projectRoot), params.computationResult);
  const signature = matches.find(row => row.runId === params.runId);
  if (!signature?.packageNames.length || matches.length < 2) return null;

  const evidence = matches.flatMap((match) => {
    const computationUri = makeRunArtifactUri(match.runId, 'artifacts/computation_result_v1.json');
    const computationTrace = {
      trace_id: artifactUriToPseudoTraceId(`${computationUri}#result`),
      run_id: match.runId,
      file_path: path.relative(params.projectRoot, path.join(match.directory, 'artifacts', 'computation_result_v1.json')).split(path.sep).join('/'),
      timestamp: match.computationResult.finished_at,
      artifact_uri: computationUri,
    };
    if (match.runId === params.runId) {
      const manifestUri = match.computationResult.manifest_ref.uri;
      return [
        computationTrace,
        {
          trace_id: artifactUriToPseudoTraceId(`${manifestUri}#manifest`),
          run_id: match.runId,
          file_path: path.relative(params.projectRoot, match.manifestPath).split(path.sep).join('/'),
          timestamp: match.computationResult.finished_at,
          artifact_uri: manifestUri,
        },
      ];
    }
    return [computationTrace];
  });

  if (evidence.length < 3) {
    return null;
  }

  const proposal: SkillProposalV2 = {
    proposal_id: `sp_${shortId()}`,
    proposal_type: 'new_skill',
    origin: 'agent_trace',
    name: `package-playbook-${createHash('sha1').update(signature.workflowSignature).digest('hex').slice(0, 8)}`,
    description: `Repeated completed executions declaring ${signature.packageNames.join(', ')} may warrant review for a reusable package playbook.`,
    trigger: {
      description: `Repeated completed executions declaring ${signature.packageNames.join(', ')}`,
      pattern_kind: 'package_usage_pattern',
      tool_names: signature.toolNames,
      package_names: signature.packageNames,
      workflow_signature: signature.workflowSignature,
      signal_pattern: signature.packageNames.join('|'),
    },
    action: {
      type: 'package_playbook',
      rule: `Review the recorded execution evidence before deciding whether to reuse this ${signature.packageNames.join(', ')} workflow.`,
    },
    evidence_traces: evidence as SkillProposalV2['evidence_traces'],
    gate_level: 'A1',
    status: 'pending_review',
    created_at: new Date().toISOString(),
  };
  const proposalFingerprint = skillProposalFingerprint(proposal);
  const suppression = shouldSuppressProposal({
    projectRoot: params.projectRoot,
    proposalKind: 'skill',
    proposalFingerprint,
  });
  if (suppression.suppressed) {
    return {
      suppressed: true,
      proposalFingerprint,
      priorProposalId: suppression.decision!.proposal_id,
      decision: suppression.decision!.decision,
    };
  }

  const artifactPath = proposalArtifactPath(params.projectRoot, params.runId);
  writeJsonAtomic(artifactPath, proposal);
  return {
    proposalPath: artifactPath,
    proposal,
  };
}

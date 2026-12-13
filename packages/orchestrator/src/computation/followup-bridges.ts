import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  mintUlid,
  parseScopedArtifactUri,
  parseWritingReviewBridgeV1,
  withLedgerLock,
  writeBytesAtomicDurable,
  parseStagedContentArtifactV1,
  type ArtifactRefV1,
  type ComputationResultV1,
  type WritingReviewBridgeV1,
} from '@nullius/shared';
import type { ReviewHandoff, ResearchEdge, ResearchNode, ResearchTaskInput, WritingHandoff } from '../research-loop/index.js';
import { createRunArtifactRef, makeRunArtifactUri } from './artifact-refs.js';
import { loopNodeIdsFor } from './feedback-lowering.js';
import { detectDraftContext, slugFor } from './followup-bridge-context.js';
import { buildReviewFollowup } from './followup-bridge-review.js';
import { writeJsonAtomic } from './io.js';
import { assertComputationResultValid } from './result-schema.js';
import { assertNoSymlinkComponents } from './path-safety.js';
import { loadVerifiedRunJson } from '../orch-tools/validation-chain-binding.js';

type BridgeAuthorityInput = Pick<
  ComputationResultV1,
  'run_id' | 'objective_title' | 'summary' | 'manifest_ref' | 'produced_artifact_refs' | 'feedback_lowering' | 'verification_refs'
>;

type WritingHandoffSeed = {
  handoff_kind: 'writing';
  target_node_id: string;
  payload: WritingHandoff['payload'];
};

type ReviewHandoffSeed = {
  handoff_kind: 'review';
  target_node_id: string;
  payload: ReviewHandoff['payload'];
};

type ReviewTaskSeed = {
  task: ResearchTaskInput;
  handoff: ReviewHandoffSeed;
};

export type WritingFollowupWorkspaceSeed = {
  nodes: ResearchNode[];
  edges: ResearchEdge[];
  task: ResearchTaskInput;
  handoff?: WritingHandoffSeed;
  reviewTask?: ReviewTaskSeed;
};

type PlannedBridgeArtifact = {
  artifactName: string;
  uri: string;
  payload: WritingReviewBridgeV1;
};

export type ComputationFollowupBridges = {
  bridgePlans: PlannedBridgeArtifact[];
  writingSeed?: WritingFollowupWorkspaceSeed;
};

function selectLatestSectionOutputForTask(
  runDir: string,
  taskId: string,
): { artifactName: string; contentType: 'section_output' } | null {
  const artifactsDir = path.join(runDir, 'artifacts');
  if (!fs.existsSync(artifactsDir)) return null;
  let latest: { artifactName: string; stagedAtMs: number } | null = null;
  for (const artifactName of fs.readdirSync(artifactsDir).filter(name => name.startsWith('staged_') && name.endsWith('.json')).sort()) {
    const artifactPath = path.join(artifactsDir, artifactName);
    let parsed;
    try {
      parsed = parseStagedContentArtifactV1(JSON.parse(fs.readFileSync(artifactPath, 'utf-8')) as unknown);
    } catch {
      continue;
    }
    if (parsed.content_type !== 'section_output') continue;
    if (!parsed.task_ref || parsed.task_ref.task_kind !== 'draft_update' || parsed.task_ref.task_id !== taskId) continue;
    const stagedAtMs = Number.isFinite(Date.parse(parsed.staged_at))
      ? Date.parse(parsed.staged_at)
      : fs.statSync(artifactPath).mtimeMs;
    if (!latest || stagedAtMs > latest.stagedAtMs || (stagedAtMs === latest.stagedAtMs && artifactName.localeCompare(latest.artifactName) > 0)) {
      latest = { artifactName, stagedAtMs };
    }
  }
  return latest ? { artifactName: latest.artifactName, contentType: 'section_output' } : null;
}

export function planComputationFollowupBridges(runDir: string, input: BridgeAuthorityInput): ComputationFollowupBridges {
  if (input.feedback_lowering?.decision_kind !== 'capture_finding') {
    return { bridgePlans: [] };
  }
  const context = detectDraftContext(runDir);
  const ids = loopNodeIdsFor(input.run_id);
  const resultUri = makeRunArtifactUri(input.run_id, 'artifacts/computation_result_v1.json');
  const producedUris = input.produced_artifact_refs.map(ref => ref.uri);
  const draftSlug = context.draftSourceArtifactName ? slugFor(context.draftSourceArtifactName) : 'seed';
  const draftNodeId = context.mode === 'existing_draft' ? `draft:${input.run_id}:${draftSlug}` : `draft-seed:${input.run_id}`;
  const reviewNodeId = `review:${input.run_id}:${draftSlug}`;
  const writingBridgeUri = makeRunArtifactUri(input.run_id, 'artifacts/writing_followup_bridge_v1.json');
  const findingNodeIds = [ids.finding] as [string, ...string[]];
  const writingTaskTitle = context.mode === 'existing_draft'
    ? `Update draft from computation finding: ${input.objective_title}`
    : `Start draft update from computation finding: ${input.objective_title}`;

  const nodes: ResearchNode[] = [{
    node_id: draftNodeId,
    kind: 'draft_section',
    title: context.mode === 'existing_draft' ? `Draft context for ${input.objective_title}` : `Draft seed for ${input.objective_title}`,
    metadata: {
      computation_result_uri: resultUri,
      draft_context_mode: context.mode,
      source_artifact_name: context.draftSourceArtifactName ?? null,
      source_content_type: context.draftSourceContentType ?? null,
      writing_bridge_uri: writingBridgeUri,
    },
  }];
  const edges: ResearchEdge[] = [{
    edge_id: `edge:${input.run_id}:finding-supports-draft`,
    kind: 'supports',
    from_node_id: ids.finding,
    to_node_id: draftNodeId,
  }];
  const writingHandoff = context.mode === 'existing_draft'
    ? {
        handoff_kind: 'writing' as const,
        target_node_id: draftNodeId,
        payload: {
          draft_node_id: draftNodeId,
          finding_node_ids: findingNodeIds,
        },
      }
    : undefined;
  const writingTask: ResearchTaskInput = {
    kind: 'draft_update',
    title: writingTaskTitle,
    target_node_id: draftNodeId,
    source: 'system',
    actor_id: null,
    metadata: {
      bridge_uri: writingBridgeUri,
      computation_result_uri: resultUri,
      produced_artifact_uris: producedUris,
    },
  };
  const bridgePlans: PlannedBridgeArtifact[] = [{
    artifactName: 'writing_followup_bridge_v1.json',
    uri: writingBridgeUri,
    payload: {
      schema_version: 1,
      bridge_kind: 'writing',
      run_id: input.run_id,
      objective_title: input.objective_title,
      feedback_signal: input.feedback_lowering.signal,
      decision_kind: input.feedback_lowering.decision_kind,
      summary: input.summary,
      computation_result_uri: resultUri,
      manifest_ref: input.manifest_ref,
      produced_artifact_refs: input.produced_artifact_refs,
      ...(input.verification_refs ? { verification_refs: input.verification_refs } : {}),
      target: {
        task_kind: 'draft_update',
        title: writingTaskTitle,
        target_node_id: draftNodeId,
        suggested_content_type: 'section_output',
        seed_payload: {
          computation_result_uri: resultUri,
          manifest_uri: input.manifest_ref.uri,
          summary: input.summary,
          produced_artifact_uris: producedUris,
          finding_node_ids: findingNodeIds,
          draft_node_id: draftNodeId,
          ...(context.draftSourceArtifactName ? { source_artifact_name: context.draftSourceArtifactName } : {}),
          ...(context.draftSourceContentType ? { source_content_type: context.draftSourceContentType } : {}),
        },
      },
      ...(writingHandoff ? { handoff: writingHandoff } : {}),
      context: {
        draft_context_mode: context.mode,
        ...(context.draftSourceArtifactName ? { draft_source_artifact_name: context.draftSourceArtifactName } : {}),
        ...(context.draftSourceContentType ? { draft_source_content_type: context.draftSourceContentType } : {}),
      },
    },
  }];

  let reviewTask: ReviewTaskSeed | undefined;
  if (context.mode === 'existing_draft') {
    const reviewBridgeUri = makeRunArtifactUri(input.run_id, 'artifacts/review_followup_bridge_v1.json');
    const reviewFollowup = buildReviewFollowup({
      context: {
        ...context,
        mode: 'existing_draft',
        draftSourceArtifactName: context.draftSourceArtifactName!,
        draftSourceContentType: context.draftSourceContentType!,
      },
      runId: input.run_id,
      objectiveTitle: input.objective_title,
      summary: input.summary,
      feedbackLowering: input.feedback_lowering,
      resultUri,
      reviewBridgeUri,
      reviewNodeId,
      draftNodeId,
      producedArtifactRefs: input.produced_artifact_refs,
      producedUris,
      manifestUri: input.manifest_ref.uri,
      manifestRef: input.manifest_ref,
      verificationRefs: input.verification_refs,
    });
    nodes.push(reviewFollowup.node);
    edges.push(reviewFollowup.edge);
    reviewTask = {
      task: reviewFollowup.task,
      handoff: reviewFollowup.handoff,
    };
    bridgePlans.push(reviewFollowup.plan);
  }

  return { bridgePlans, writingSeed: { nodes, edges, task: writingTask, ...(writingHandoff ? { handoff: writingHandoff } : {}), ...(reviewTask ? { reviewTask } : {}) } };
}

export function writeComputationFollowupBridgeArtifacts(runId: string, runDir: string, plans: PlannedBridgeArtifact[], publication?: {writeJson:(file:string,payload:unknown)=>void;fileRef:(file:string,kind:string)=>ArtifactRefV1}): ArtifactRefV1[] {
  return plans.map(plan => {
    const artifactPath = path.join(runDir, 'artifacts', plan.artifactName);
    (publication?.writeJson ?? writeJsonAtomic)(artifactPath, plan.payload);
    return publication ? publication.fileRef(artifactPath,'writing_review_bridge') : createRunArtifactRef(runId, runDir, artifactPath, 'writing_review_bridge');
  });
}

/** A draft can finish after verification published a newer result. Apply
 * follow-up changes to the live record under the verification writer lock. */
export function editFollowupResult<T>(
  params: { runId: string; runDir: string },
  edit: (current: ComputationResultV1) => T,
): T {
  const file = path.join(params.runDir, 'artifacts', 'computation_result_v1.json');
  assertNoSymlinkComponents(params.runDir, file, 'follow-up result');
  return withLedgerLock(file, 'Inspect the current result and its writers before removing the lock.', () => {
    const original = fs.readFileSync(file);
    const current = assertComputationResultValid(JSON.parse(original.toString('utf8')));
    if (current.run_id !== params.runId) throw new Error('Follow-up result belongs to another run.');
    const before = JSON.stringify(current);
    const value = edit(current);
    if (JSON.stringify(current) !== before) {
      writeBytesAtomicDurable(file, JSON.stringify(assertComputationResultValid(current), null, 2) + '\n', undefined, () => {
        assertNoSymlinkComponents(params.runDir, file, 'follow-up result');
        if (!fs.readFileSync(file).equals(original)) throw new Error('Computation result changed during follow-up.');
      });
    }
    return value;
  });
}

export function reviewBridgeRef(result: ComputationResultV1): ArtifactRefV1 | undefined {
  const refs = result.followup_bridge_refs.filter(ref => {
    const parsed = parseScopedArtifactUri(ref.uri, { scheme: 'rep', scope: 'runs' });
    return parsed?.scopeId === result.run_id && /^artifacts\/review_followup_bridge_[^/]+\.json$/u.test(parsed.artifactName);
  });
  if (refs.length > 1) throw new Error('Multiple current review bridges.');
  return refs[0];
}

export function refreshReviewFollowupBridge(params: {
  runId: string;
  runDir: string;
  computationResult: ComputationResultV1;
  reviewTaskId: string;
  upstreamDraftTaskId: string;
}): WritingReviewBridgeV1 | null {
  const latestDraft = selectLatestSectionOutputForTask(params.runDir, params.upstreamDraftTaskId);
  if (!latestDraft) return null;
  const updated = editFollowupResult(params, current => {
    if (JSON.stringify(current.manifest_ref) !== JSON.stringify(params.computationResult.manifest_ref)
      || JSON.stringify(current.produced_artifact_refs) !== JSON.stringify(params.computationResult.produced_artifact_refs)) {
      throw new Error('Production changed during the draft update.');
    }
    const tasks = current.workspace_feedback.tasks;
    const review = tasks.find(task => task.kind === 'review' && task.task_id === params.reviewTaskId && task.status === 'pending');
    const ref = reviewBridgeRef(current);
    if (!ref || !review || !tasks.some(task => task.kind === 'draft_update' && task.task_id === params.upstreamDraftTaskId)) return null;
    const currentBridge = parseWritingReviewBridgeV1(
      loadVerifiedRunJson(params.runDir, params.runId, ref, 'review bridge'),
    );
    if (currentBridge.bridge_kind !== 'review' || currentBridge.run_id !== params.runId) return null;
    const draftSourceUnchanged = currentBridge.context.draft_source_artifact_name === latestDraft.artifactName
      && currentBridge.context.draft_source_content_type === latestDraft.contentType;
    const seedAlreadyBoundToLatestDraft = currentBridge.target.seed_payload.source_artifact_name === latestDraft.artifactName
      && currentBridge.target.seed_payload.source_content_type === latestDraft.contentType;
    if (draftSourceUnchanged && seedAlreadyBoundToLatestDraft && !currentBridge.context.review_source_artifact_name) {
      return { bridge: currentBridge, current };
    }
    const refreshedBridge: WritingReviewBridgeV1 = {
      ...currentBridge,
      verification_refs: current.verification_refs,
      target: {
        ...currentBridge.target,
        seed_payload: {
          ...currentBridge.target.seed_payload,
          source_artifact_name: latestDraft.artifactName,
          source_content_type: latestDraft.contentType,
        },
      },
      context: {
        draft_context_mode: 'existing_draft',
        draft_source_artifact_name: latestDraft.artifactName,
        draft_source_content_type: latestDraft.contentType,
      },
    };
    // Publish a new bridge before switching the sole mutable result index.
    // A failed index write must leave the previous draft reference readable.
    const bridgePath = path.join(params.runDir, 'artifacts', 'review_followup_bridge_' + mintUlid() + '.json');
    writeJsonAtomic(bridgePath, refreshedBridge);
    const updatedRef = createRunArtifactRef(params.runId, params.runDir, bridgePath, 'writing_review_bridge');
    current.followup_bridge_refs[current.followup_bridge_refs.indexOf(ref)] = updatedRef;
    review.metadata = { ...review.metadata, bridge_uri: updatedRef.uri };
    const node = current.workspace_feedback.workspace.nodes.find(item => item.node_id === review.target_node_id);
    if (node) node.metadata = {
      ...node.metadata, review_bridge_uri: updatedRef.uri,
      source_artifact_name: latestDraft.artifactName, source_content_type: latestDraft.contentType,
    };
    return { bridge: refreshedBridge, current };
  });
  if (!updated) return null;
  Object.assign(params.computationResult, updated.current);
  return updated.bridge;
}

import type { IdeaEngineContractCatalog } from '../contracts/catalog.js';
import { payloadHash as artifactPayloadHash } from '../hash/payload-hash.js';
import type { IdeaEngineStore } from '../store/engine-store.js';
import { handoffName, markCampaignEffect, type CampaignEffect } from './campaign-effects.js';
import { budgetSnapshot } from './budget-snapshot.js';
import { recordOrReplay, responseIdempotency, storeIdempotency } from './idempotency.js';
import { RpcError, schemaValidationError } from './errors.js';
import {
  PLACEHOLDER_EVIDENCE_URI,
  ensureNodeInCampaign,
  lifecycleEntryPreconditionFailure,
  nodeLifecycleState,
  nodePosterior,
  validateFormalizationTrace,
} from './node-shared.js';
import { ensureCampaignRunning, loadCampaignWithNodes, setCampaignRunningIfBudgetAvailable } from './campaign-state.js';

function reductionError(options: {
  campaignId: string;
  contracts: IdeaEngineContractCatalog;
  nodeId: string;
  reason: string;
}): RpcError {
  const data = { campaign_id: options.campaignId, node_id: options.nodeId, reason: options.reason };
  options.contracts.validateErrorData(data);
  return new RpcError(-32016, 'reduction_audit_failed', data);
}

function promotionBlockedError(options: {
  campaignId: string;
  contracts: IdeaEngineContractCatalog;
  nodeId: string;
  reason: 'posterior_missing' | 'node_not_admitted';
}): RpcError {
  const data = { campaign_id: options.campaignId, node_id: options.nodeId, reason: options.reason };
  options.contracts.validateErrorData(data);
  return new RpcError(-32017, 'promotion_blocked', data);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

function sanitizePromotedIdeaCard(ideaCard: Record<string, unknown>): Record<string, unknown> {
  const promotedIdeaCard = structuredClone(ideaCard);
  if (!Array.isArray(promotedIdeaCard.claims)) {
    return promotedIdeaCard;
  }
  promotedIdeaCard.claims = promotedIdeaCard.claims.map(claim => {
    if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
      return claim;
    }
    const promotedClaim = { ...(claim as Record<string, unknown>) };
    promotedClaim.evidence_uris = stringArray(promotedClaim.evidence_uris)
      .filter(uri => uri !== PLACEHOLDER_EVIDENCE_URI);
    return promotedClaim;
  });
  return promotedIdeaCard;
}

/**
 * node.promote gates: the idea_card must be structurally complete
 * (schema-valid, formalization trace intact, and still schema-valid after
 * placeholder evidence URIs are stripped), grounding_audit.status must be
 * pass, the node must be in the admitted lifecycle state, and the node must
 * carry a non-null posterior. Reviewers audit anchors, not scores, so no
 * numeric posterior threshold is applied here.
 */
export function executeNodePromote(options: {
  contracts: IdeaEngineContractCatalog;
  now: () => string;
  params: Record<string, unknown>;
  payloadHash: string;
  store: IdeaEngineStore;
}): Record<string, unknown> {
  const campaignId = String(options.params.campaign_id);
  const nodeId = String(options.params.node_id);
  const idempotencyKeyValue = String(options.params.idempotency_key);
  return options.store.withMutationLock(campaignId, () => {
    const replay = recordOrReplay({
      campaignId,
      idempotencyKeyValue,
      method: 'node.promote',
      payloadHash: options.payloadHash,
      store: options.store,
    });
    if (replay) {
      if (replay.kind === 'error') {
        throw new RpcError(-32603, 'internal_error', replay.payload);
      }
      return replay.payload;
    }

    const { campaign, nodes } = loadCampaignWithNodes(options.store, campaignId);
    ensureCampaignRunning(campaign);

    const node = ensureNodeInCampaign({
      campaignId,
      contracts: options.contracts,
      nodeId,
      nodes,
    });
    validateFormalizationTrace({ campaignId, node, nodeId });

    if (!node.idea_card || typeof node.idea_card !== 'object' || Array.isArray(node.idea_card)) {
      throw schemaValidationError('idea_card is required for promotion', {
        campaign_id: campaignId,
        node_id: nodeId,
      });
    }
    options.contracts.validateAgainstRef('./idea_card_v1.schema.json', node.idea_card, `node.promote/idea_card/${nodeId}`);

    const groundingAudit = node.grounding_audit;
    const groundingAuditRecord = (
      groundingAudit && typeof groundingAudit === 'object' && !Array.isArray(groundingAudit)
    )
      ? (groundingAudit as Record<string, unknown>)
      : null;
    if (!groundingAuditRecord || groundingAuditRecord.status !== 'pass' || !Array.isArray(groundingAuditRecord.failures) || groundingAuditRecord.failures.length) {
      const data = { campaign_id: campaignId, node_id: nodeId, reason: 'grounding_audit_not_pass' };
      options.contracts.validateErrorData(data);
      throw new RpcError(-32011, 'grounding_audit_failed', data);
    }

    if (nodeLifecycleState(node) !== 'admitted') {
      throw promotionBlockedError({ campaignId, contracts: options.contracts, nodeId, reason: 'node_not_admitted' });
    }
    const posterior = nodePosterior(node);
    if (!posterior) {
      throw promotionBlockedError({ campaignId, contracts: options.contracts, nodeId, reason: 'posterior_missing' });
    }

    if (lifecycleEntryPreconditionFailure('admitted', node)) {
      throw promotionBlockedError({ campaignId, contracts: options.contracts, nodeId, reason: 'node_not_admitted' });
    }
    const promotedIdeaCard = sanitizePromotedIdeaCard(node.idea_card as Record<string, unknown>);
    options.contracts.validateAgainstRef(
      './idea_card_v1.schema.json',
      promotedIdeaCard,
      `node.promote/promoted_idea_card/${nodeId}`,
    );

    const hasReductionReport = node.reduction_report !== null && node.reduction_report !== undefined;
    let reductionAuditSummary: Record<string, unknown> | null = null;
    if (hasReductionReport) {
      const reductionAudit = node.reduction_audit;
      if (!reductionAudit || typeof reductionAudit !== 'object' || Array.isArray(reductionAudit)) {
        throw reductionError({ campaignId, contracts: options.contracts, nodeId, reason: 'reduction_audit_missing' });
      }
      const auditRecord = reductionAudit as Record<string, unknown>;
      if (auditRecord.status !== 'pass') {
        throw reductionError({ campaignId, contracts: options.contracts, nodeId, reason: 'reduction_audit_not_pass' });
      }
      const registryEntries = (campaign.abstract_problem_registry as Record<string, unknown> | undefined)?.entries;
      const registryTypes = new Set(
        Array.isArray(registryEntries)
          ? registryEntries
            .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
            .map(entry => String(entry.abstract_problem_type))
          : [],
      );
      if (!registryTypes.has(String(auditRecord.abstract_problem))) {
        throw reductionError({ campaignId, contracts: options.contracts, nodeId, reason: 'abstract_problem_not_in_registry' });
      }
      reductionAuditSummary = {
        abstract_problem: String(auditRecord.abstract_problem),
        all_assumptions_satisfied: true,
        assumption_count: Array.isArray(auditRecord.assumptions) ? auditRecord.assumptions.length : 0,
        status: 'pass',
        toy_check_result: 'pass',
      };
    }

    const now = options.now();
    const revision = Number(node.revision) + 1;
    const handoffPayload: Record<string, unknown> = {
      campaign_id: campaignId,
      grounding_audit: groundingAudit,
      idea_card: promotedIdeaCard,
      idea_id: node.idea_id,
      node_id: nodeId,
      promoted_at: now,
      revision,
    };
    if (hasReductionReport) {
      handoffPayload.reduction_audit = node.reduction_audit as Record<string, unknown>;
      handoffPayload.reduction_report = node.reduction_report as Record<string, unknown>;
    }
    options.contracts.validateAgainstRef('./idea_handoff_c2_v1.schema.json', handoffPayload, `node.promote/handoff/${nodeId}`);
    const handoffArtifactName = handoffName(nodeId, revision, artifactPayloadHash(handoffPayload));
    const handoffArtifactPath = options.store.artifactPath(campaignId, 'handoff', handoffArtifactName);
    const handoffArtifactRef = options.store.portableArtifactRef(
      handoffArtifactPath,
      artifactPayloadHash(handoffPayload),
    );

    const plannedCampaign = structuredClone(campaign);
    plannedCampaign.usage.steps_used = Number(plannedCampaign.usage.steps_used ?? 0) + 1;
    setCampaignRunningIfBudgetAvailable(plannedCampaign);

    const result = {
      budget_snapshot: budgetSnapshot(plannedCampaign),
      campaign_id: campaignId,
      grounding_audit_summary: {
        failures: Array.isArray(groundingAuditRecord.failures)
          ? groundingAuditRecord.failures
          : [],
        folklore_risk_score: Number(groundingAuditRecord.folklore_risk_score ?? 0),
        status: 'pass',
      },
      handoff_artifact_ref: handoffArtifactRef,
      has_reduction_report: hasReductionReport,
      idea_id: String(node.idea_id),
      idempotency: responseIdempotency(idempotencyKeyValue, options.payloadHash),
      node_id: nodeId,
      reduction_audit_summary: reductionAuditSummary,
    };
    options.contracts.validateResult('node.promote', result);

    const promotedNode = structuredClone(node);
    promotedNode.revision = revision;
    promotedNode.updated_at = now;
    options.contracts.validateAgainstRef('./idea_node_v1.schema.json', promotedNode, `node.promote/node/${nodeId}`);
    nodes[nodeId] = promotedNode;
    const effect: CampaignEffect = {
      kind: 'promote', revision, before: artifactPayloadHash(node), after: artifactPayloadHash(promotedNode), ref: handoffArtifactRef,
    };
    const operationId = markCampaignEffect(plannedCampaign, idempotencyKeyValue, options.payloadHash, effect);

    storeIdempotency({
      campaignId,
      createdAt: now,
      idempotencyKeyValue,
      kind: 'result',
      method: 'node.promote',
      payload: result,
      payloadHash: options.payloadHash,
      state: 'prepared',
      effect,
      store: options.store,
    });

    options.store.writeArtifact(campaignId, 'handoff', handoffArtifactName, handoffPayload);
    options.store.saveNodes(campaignId, nodes);
    options.store.appendNodeLog(campaignId, promotedNode, 'promote', {
      operation_id: operationId, handoff_artifact_ref: handoffArtifactRef,
    });
    options.store.saveCampaign(plannedCampaign as Record<string, unknown> & { campaign_id: string });

    storeIdempotency({
      campaignId,
      createdAt: now,
      idempotencyKeyValue,
      kind: 'result',
      method: 'node.promote',
      payload: result,
      payloadHash: options.payloadHash,
      state: 'committed',
      store: options.store,
    });
    return result;
  });
}

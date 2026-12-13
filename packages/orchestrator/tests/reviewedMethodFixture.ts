import { createHash } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IdeaEngineRpcService, payloadHash } from '@nullius/idea-engine';

export function assumptionClaim(claim_text: string) {
  return {
    claim_text, support_type: 'assumption', evidence_uris: [],
    verification_plan: 'Check the proposed observable against the declared prediction.',
  };
}

/** Bind the complete handoff, then pin the exact bytes received by planning. */
export function writeReviewedMethod(
  projectRoot: string,
  handoff: Record<string, unknown> | string,
  method: Record<string, unknown>,
  name = 'reviewed-method.json',
) {
  const method_path = join(realpathSync(projectRoot), name);
  const handoff_sha256 = typeof handoff === 'string' ? handoff : payloadHash(handoff);
  const bytes = Buffer.from(JSON.stringify({ ...method, handoff_sha256 }, null, 2) + '\n');
  writeFileSync(method_path, bytes);
  return { method_path, method_sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Exercise the native promotion gate with isolated synthetic evidence records. */
export function promoteFixture(projectRoot: string) {
  const root = realpathSync(projectRoot);
  const service = new IdeaEngineRpcService({ projectRoot: root, rootDir: join(root, 'idea-store') });
  const source = 'https://example.org/synthetic-source';
  const campaignId = String(service.handle('campaign.init', {
    budget: { max_nodes: 4, max_steps: 15 },
    charter: { domain: 'example', scope: 'Synthetic computation handoff test.', approval_gate_ref: 'gate://a0.1' },
    idempotency_key: 'init',
    seed_pack: { seeds: [{
      content: 'The proposed observation is reproducible under the declared conditions.',
      seed_type: 'text', source_uris: [source],
    }] },
  }).campaign_id);
  const listing = service.handle('node.list', { campaign_id: campaignId });
  const nodeId = (listing.nodes as Array<{ node_id: string }>)[0]!.node_id;
  const target = { campaign_id: campaignId, node_id: nodeId };
  const store = service.read.store;
  function evidenceRef(name: string) {
    const record = { ...target, synthetic: true, name, source };
    store.writeArtifact(campaignId, 'evidence', name, record);
    return store.portableArtifactRef(store.artifactPath(campaignId, 'evidence', name), payloadHash(record));
  }
  service.handle('node.set_lifecycle', {
    ...target, idempotency_key: 'review', lifecycle_state: 'admission_review',
  });
  service.handle('node.set_posterior', {
    ...target, idempotency_key: 'posterior',
    posterior: {
      assessment_scope: 'scientific_merit',
      reviewed_revision: service.handle('node.get', target).revision,
      value: 0.45, evidence_count: 2,
    },
    literature_coverage: {
      status: 'saturated', survey_ref: evidenceRef('survey.json'), close_prior_matrix_ref: evidenceRef('matrix.json'),
    },
  });
  service.handle('node.set_grounding_audit', {
    ...target, idempotency_key: 'grounding', expected_revision: service.handle('node.get', target).revision,
    grounding_audit: { status: 'pass', failures: [], folklore_risk_score: 0.1, report_ref: evidenceRef('grounding.json') },
  });
  const promoted = service.handle('node.promote', { ...target, idempotency_key: 'promote' });
  const handoffUri = String(promoted.handoff_artifact_ref);
  const handoffPath = store.artifactPathFromRef(handoffUri);
  const handoffRecord = store.loadArtifactFromRef<Record<string, unknown>>(handoffUri);
  return { service, campaignId, nodeId, handoffPath, handoffUri, handoffRecord };
}

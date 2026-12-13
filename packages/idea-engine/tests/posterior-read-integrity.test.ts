import { createHash } from 'crypto';
import { readFileSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { RpcError } from '../src/service/errors.js';
import { currentNode, enterReview, fresh, initCampaign, reviseParams, setPosterior } from './helpers/revise-card-test-fixture.js';

type Data = Record<string, unknown>;
const tempDirs: string[] = [];
const pin = '#sha256:' + 'a'.repeat(64);
const graph = 'project://graph' + pin;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

// Fixed binary64 vector for 0.5. All fields are ASCII scalars, so a
// sorted JSON.stringify is independent of the engine's hash helper.
function bind(inputs: Data, includeScope = true): Data {
  const basis = {
    ...inputs, ...(includeScope ? { assessment_scope: 'scientific_merit' } : {}),
    value_hex: '3fe0000000000000', gaia_package_ref: graph, evidence_count: 2,
  };
  const encoded = JSON.stringify(basis, Object.keys(basis).sort());
  return { ...inputs, digest: 'sha256:' + createHash('sha256').update(encoded).digest('hex') };
}

function setup(external = false) {
  const { service } = fresh(tempDirs, 'idea-posterior-consume-');
  const { campaignId, nodeId } = initCampaign(service);
  const target = { campaign_id: campaignId, node_id: nodeId };
  const store = service.read.store;
  enterReview(service, campaignId, nodeId, 'review');
  const inputs = {
    ...target, revision: currentNode(service, campaignId, nodeId).revision, root_label: 'worth', version: 1,
    beliefs_ref: 'project://beliefs.json' + pin, ir_ref: 'project://ir.json' + pin,
  };
  if (external) {
    setPosterior(service, campaignId, nodeId, 'external');
  } else {
    service.handle('node.set_posterior', {
      ...target, idempotency_key: 'extract',
      posterior: {
        assessment_scope: 'scientific_merit',
        value: 0.5, evidence_count: 2, extraction: bind(inputs), gaia_package_ref: graph,
      },
      literature_coverage: {
        status: 'saturated', report_ref: 'project://report.md' + pin,
        survey_ref: 'project://survey.json' + pin, close_prior_matrix_ref: 'project://matrix.json' + pin,
      },
    });
  }
  service.handle('node.set_grounding_audit', {
    ...target, idempotency_key: 'audit', expected_revision: currentNode(service, campaignId, nodeId).revision,
    grounding_audit: {
      failures: [], folklore_risk_score: 0.1, status: 'pass', report_ref: 'project://grounding.json' + pin,
    },
  });
  const rank = (key: string) => service.handle('rank.compute', {
    campaign_id: campaignId, method: 'posterior', idempotency_key: key,
  });
  const promote = () => service.handle('node.promote', { ...target, idempotency_key: 'promote' });
  return { service, store, target, inputs, rank, promote };
}

function snapshot(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => {
      const path = join(file.parentPath, file.name);
      return [path, createHash('sha256').update(readFileSync(path)).digest('hex')];
    })
    .sort();
}

function attempt(operation: () => Data) {
  try {
    return operation();
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    return { code: error.code, ...error.data };
  }
}

it('rejects a late external score after card replacement while replaying the original receipt', () => {
  const { service } = fresh(tempDirs, 'idea-score-revision-');
  const { campaignId, nodeId } = initCampaign(service);
  const target = { campaign_id: campaignId, node_id: nodeId };
  const get = () => service.handle('node.get', target);
  const dir = service.read.store.campaignDir(campaignId);
  enterReview(service, campaignId, nodeId, 'original-review');
  const original = get();
  const submit = (idempotency_key: string, reviewed: Data, value: number) => service.handle('node.set_posterior', {
    ...target, idempotency_key,
    posterior: {
      assessment_scope: 'scientific_merit',
      reviewed_revision: reviewed.revision, value, evidence_count: 2,
    },
    literature_coverage: {
      status: 'saturated', survey_ref: 'project://survey.json' + pin, close_prior_matrix_ref: 'project://matrix.json' + pin,
    },
  });
  const first = submit('original', original, 0.7);
  expect(first.node).toMatchObject({ lifecycle_state: 'admitted', posterior: { value: 0.7 } });
  expect((first.node as Data).posterior).not.toHaveProperty('reviewed_revision');
  expect(get().posterior).not.toHaveProperty('reviewed_revision');

  service.handle('node.revise_card', reviseParams(campaignId, nodeId, get(), 'replace'));
  enterReview(service, campaignId, nodeId, 'replacement-review');
  const replacement = get();
  expect(replacement).toMatchObject({ ...target, lifecycle_state: 'admission_review', posterior: null });
  expect(replacement.idea_card).not.toEqual(original.idea_card);
  expect(replacement.revision).toBeGreaterThan(Number(original.revision));

  // Another assessment of the original card arrives after review has reopened.
  // The same node ID and legal lifecycle cannot make that assessment current.
  const before = snapshot(dir);
  expect(attempt(() => submit('late', original, 0.95))).toMatchObject({
    code: -32019, reason: 'stale_revision', ...target,
    details: { expected_revision: original.revision, current_revision: replacement.revision },
  });
  expect(get()).toEqual(replacement);
  expect(submit('original', original, 0.7)).toMatchObject({ idempotency: { is_replay: true }, node: first.node });
  expect(snapshot(dir)).toEqual(before);

  expect(submit('fresh', replacement, 0.31).node).toMatchObject({
    lifecycle_state: 'admitted', posterior: { value: 0.31 },
  });
  const admitted = get();
  expect(attempt(() => submit('late-again', original, 0.95))).toMatchObject({ code: -32019, reason: 'stale_revision' });
  expect(get()).toEqual(admitted);
});

describe('consuming an extracted posterior from the store', () => {
  it.each([
    'value', 'count', 'node', 'future', 'other campaign with matching digest',
    'other node with matching digest', 'future with matching digest', 'same revision with matching digest',
    'missing report', 'belief pin', 'invalid extraction',
  ])('rejects %s before ranking, reuse or promotion while retaining the historical receipt', fault => {
    const { service, store, target, inputs, rank, promote } = setup();
    const { campaign_id: campaign, node_id: id } = target;
    const first = rank('first');
    expect(first.ranked_nodes).toMatchObject([{ node_id: id, posterior_value: 0.5 }]);
    const nodes = store.loadNodes<Data>(campaign);
    const node = nodes[id]!;
    const posterior = node.posterior as Data;
    const extraction = posterior.extraction as Data;
    const other = ['00000000', '11111111', '22222222'].find(key => key !== campaign && key !== id)!;
    switch (fault) {
      case 'value': posterior.value = 0.998; break;
      case 'count': posterior.evidence_count = 77; break;
      case 'node': extraction.node_id = other; break;
      case 'future': extraction.revision = Number(node.revision) + 1; break;
      case 'other campaign with matching digest': posterior.extraction = bind({ ...inputs, campaign_id: other }); break;
      case 'other node with matching digest': posterior.extraction = bind({ ...inputs, node_id: other }); break;
      case 'future with matching digest': posterior.extraction = bind({ ...inputs, revision: Number(node.revision) + 1 }); break;
      case 'same revision with matching digest': posterior.extraction = bind({ ...inputs, revision: node.revision }); break;
      case 'missing report': delete (node.literature_coverage as Data).report_ref; break;
      case 'belief pin': extraction.beliefs_ref = 'project://other.json' + pin; break;
      case 'invalid extraction': posterior.extraction = null; break;
    }
    store.saveNodes(campaign, nodes);
    const dir = store.campaignDir(campaign);
    const before = snapshot(dir);
    expect(service.handle('node.get', target).posterior).toEqual(posterior);
    expect(rank('first')).toMatchObject({
      idempotency: { is_replay: true }, ranked_nodes: first.ranked_nodes,
      ranking_artifact_ref: first.ranking_artifact_ref,
    });
    // Node ID and revision do not themselves change the projected digest.
    // A new key must validate the stored extraction before reusing any rows.
    const rejected = { code: -32002, reason: 'schema_invalid', ...target };
    expect([attempt(() => rank('second')), attempt(() => rank('repeat')), attempt(promote)])
      .toMatchObject([rejected, rejected, rejected]);
    expect(snapshot(dir)).toEqual(before);
  });

  it.each(['campaign_id', 'node_id'] as const)('checks the enclosing %s before using a self-consistent row', field => {
    const { store, target, rank, promote } = setup();
    const { campaign_id, node_id } = target;
    rank('original');
    const nodes = store.loadNodes<Data>(campaign_id);
    const node = nodes[node_id]!;
    const other = target[field] === '00000000' ? '11111111' : '00000000';
    node[field] = other;
    const posterior = node.posterior as Data;
    const { digest: _digest, ...inputs } = posterior.extraction as Data;
    posterior.extraction = bind({ ...inputs, [field]: other });
    store.saveNodes(campaign_id, nodes);
    const before = snapshot(store.campaignDir(campaign_id));
    expect(attempt(() => rank('new-key'))).toMatchObject({ reason: 'node_not_in_campaign' });
    expect(attempt(promote)).toMatchObject({ reason: 'node_not_in_campaign' });
    expect(snapshot(store.campaignDir(campaign_id))).toEqual(before);
  });

  it('reads older records without extraction or status without treating them as current', () => {
    const { service, store, target, rank } = setup(true);
    const { campaign_id: campaign, node_id: id } = target;
    const nodes = store.loadNodes<Data>(campaign);
    const node = nodes[id]!;
    delete (node.posterior as Data).status;
    store.saveNodes(campaign, nodes);
    const before = snapshot(store.campaignDir(campaign));
    expect(service.handle('node.get', target)).toEqual(node);
    expect(service.handle('node.list', { campaign_id: campaign }).nodes).toEqual([node]);
    expect(snapshot(store.campaignDir(campaign))).toEqual(before);
    expect(rank('historical')).toMatchObject({
      ranked_nodes: [], skipped_nodes: [{ node_id: id, reason: 'posterior_not_current' }],
    });
  });

  it.each([false, true])('keeps unscoped current scores readable but ineligible (external %s)', external => {
    const { service, store, target, inputs, rank, promote } = setup(external);
    const { campaign_id: campaign, node_id: id } = target;
    const first = rank('scoped');
    expect(first.ranked_nodes).toMatchObject([{ node_id: id }]);

    // Reconstruct the earlier digest from its original inputs. For an external
    // score only the scope changes, which must still invalidate ranking reuse.
    const nodes = store.loadNodes<Data>(campaign);
    const node = nodes[id]!;
    const posterior = node.posterior as Data;
    expect(posterior.status).toBe('current');
    delete posterior.assessment_scope;
    if (!external) posterior.extraction = bind(inputs, false);
    store.saveNodes(campaign, nodes);

    const dir = store.campaignDir(campaign);
    const before = snapshot(dir);
    const originalBytes = readFileSync(store.nodesLatestPath(campaign));
    expect(service.handle('node.get', target)).toEqual(node);
    expect(service.handle('node.list', { campaign_id: campaign }).nodes).toEqual([node]);
    expect(attempt(promote)).toMatchObject({ code: -32017, reason: 'node_not_admitted', ...target });
    expect(snapshot(dir)).toEqual(before);
    const unscoped = rank('unscoped');
    expect(unscoped).toMatchObject({
      ranked_nodes: [],
      skipped_nodes: [{ node_id: id, reason: 'assessment_scope_unknown', allocation_eligible: false }],
    });
    expect(unscoped.store_digest).not.toBe(first.store_digest);
    expect(unscoped.ranking_artifact_ref).not.toBe(first.ranking_artifact_ref);
    expect(readFileSync(store.nodesLatestPath(campaign))).toEqual(originalBytes);
  });

  it('rejects a scientific merit label added to an extraction with an unscoped digest', () => {
    const { store, target, inputs, rank, promote } = setup();
    const nodes = store.loadNodes<Data>(target.campaign_id);
    const posterior = nodes[target.node_id]!.posterior as Data;
    expect(posterior.assessment_scope).toBe('scientific_merit');
    posterior.extraction = bind(inputs, false);
    store.saveNodes(target.campaign_id, nodes);
    const dir = store.campaignDir(target.campaign_id);
    const before = snapshot(dir);
    const rejected = {
      code: -32002, reason: 'schema_invalid', ...target,
      details: { message: 'posterior extraction digest mismatch' },
    };
    expect([attempt(() => rank('relabelled')), attempt(promote)]).toMatchObject([rejected, rejected]);
    expect(snapshot(dir)).toEqual(before);
  });

  it.each([false, true])('allows review revisions, ranking reuse and promotion (external %s)', external => {
    const { service, target, rank, promote } = setup(external);
    const node = service.handle('node.get', target);
    expect(node.revision).toBe(4);
    expect(node.posterior).toMatchObject({ assessment_scope: 'scientific_merit' });
    const value = external ? 0.71 : 0.5;
    if (external) expect(node.posterior).not.toHaveProperty('extraction');
    else expect(node.posterior).toMatchObject({ extraction: { revision: 2 } });
    const first = rank('first');
    expect(first.ranked_nodes).toMatchObject([{ posterior_value: value }]);
    expect(rank('second')).toMatchObject({
      unchanged_since: first.generated_at, ranking_artifact_ref: first.ranking_artifact_ref,
      idempotency: { is_replay: false },
    });
    expect(promote().handoff_artifact_ref).toBeTypeOf('string');
    expect(rank('after-promotion').ranked_nodes).toEqual(first.ranked_nodes);
  });
});

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { payloadHash } from '../src/hash/payload-hash.js';
import { IdeaEngineRpcService } from '../src/service/rpc-service.js';
import { sha256Hex } from '../src/service/sha256-hex.js';
import { enterReview, setPosterior } from './helpers/revise-card-test-fixture.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(max_nodes = 2) {
  const rootDir = mkdtempSync(join(tmpdir(), 'import-budget-'));
  roots.push(rootDir);
  const service = new IdeaEngineRpcService({ rootDir });
  const source = 'https://example.org/review';
  const campaign_id = String(service.handle('campaign.init', {
    idempotency_key: 'init', budget: { max_nodes, max_steps: 4 },
    charter: { approval_gate_ref: 'gate://budget', campaign_name: 'budget', domain: 'test', scope: 'test imports' },
    seed_pack: { seeds: [{ content: 'Estimate errors for all measurements', seed_type: 'text', source_uris: [source] }] },
  }).campaign_id);
  const store = service.node.store;
  const node_id = Object.keys(store.loadNodes(campaign_id))[0]!;
  enterReview(service, campaign_id, node_id, 'review');
  setPosterior(service, campaign_id, node_id, 'posterior');
  service.handle('node.set_grounding_audit', {
    campaign_id, node_id, idempotency_key: 'audit',
    expected_revision: service.handle('node.get', { campaign_id, node_id }).revision,
    grounding_audit: { status: 'pass', folklore_risk_score: 0.1, failures: [], report_ref: source },
  });

  const nodes = store.loadNodes(campaign_id);
  const timestamp = '2026-08-01T00:00:00Z';
  const content = 'Refine the estimate using repeated observations.';
  const hash = 'sha256:' + sha256Hex(content);
  const delta = 'Bound the error in the subset with repeated measurements.';
  const candidate = {
    rationale_draft: { rationale: delta, risks: ['bias'], kill_criteria: ['bound violated'] },
    card_fields: {
      claims: [{ claim_text: delta, support_type: 'assumption', verification_plan: 'compare repeats', evidence_uris: [] }],
      testable_hypotheses: [delta], required_observables: ['error'],
      minimal_compute_plan: [{ step: 'compare observations', method: 'subsample', estimated_difficulty: 'moderate' }],
    },
    provenance: {
      operator_family: 'Mutation', operator_id: 'mutate.refine.v1', parent_node_ids: [node_id],
      origin: { model: 'test', role: 'Generator', temperature: 0, prompt_hash: hash, timestamp },
      prompt_snapshot_hash: hash, trace_params: {}, evidence_uris_used: [source],
      trace_inputs: {
        trigger_artifact_ref: source, parent_delta_statement: delta,
        retrieval_receipts: [{ uri: source, source: 'review' }],
      },
    },
    novelty_delta: {
      closest_prior: source, delta_type: 'new_method', overlap_summary: 'same measurements',
      falsifiable_delta_statement: delta,
    },
    target_admission_route: 'method',
  };
  const request = {
    campaign_id, idempotency_key: 'import',
    pack: {
      campaign_id, created_at: timestamp, trigger: { kind: 'manual' },
      prompt_snapshots: [{ content, hash }], evidence_snapshot: { parent_revisions: { [node_id]: nodes[node_id]!.revision } },
      candidates: [{ ...candidate, dedup: {
        method: 'charngram-cosine-v1', decision: 'unique', candidate_hash: payloadHash(candidate), nodes_hash: payloadHash(nodes),
      } }],
      rejected_candidates: [],
    },
  };
  const interrupt = (at: 'appendNodeLog' | 'saveCampaign' = 'saveCampaign', stepsUsed = 0) => {
    const save = vi.spyOn(store, at).mockImplementationOnce(() => { throw new Error('interrupted'); });
    expect(() => service.handle('node.import_generated', request)).toThrow();
    expect(save).toHaveBeenCalledOnce();
    save.mockRestore();
    expect(store.loadCampaign(campaign_id)).toMatchObject({ status: 'running', usage: { nodes_used: 1, steps_used: stepsUsed } });
    expect(store.loadIdempotency(campaign_id)['node.import_generated:import']).toMatchObject({ state: 'prepared' });
    expect(Object.keys(store.loadNodes(campaign_id))).toHaveLength(2);
    const creates = store.loadNodeLogEntriesStrict(campaign_id).filter(row => row.mutation === 'create');
    expect(creates).toHaveLength(at === 'appendNodeLog' ? 1 : 2);
  };
  return { service, campaign_id, node_id, request, store, interrupt };
}

describe('node budget after publishing an import', () => {
  it('does not refund missing records through a subsequent import', () => {
    const { service, campaign_id, request, store } = setup(4);
    const campaign = store.loadCampaign<any>(campaign_id)!;
    campaign.usage.nodes_used = 3;
    store.saveCampaign(campaign);
    const before = [store.campaignManifestPath(campaign_id), store.nodesLatestPath(campaign_id), store.nodesLogPath(campaign_id)]
      .map(file => [file, readFileSync(file, 'utf8')] as const);
    expect(() => service.handle('node.import_generated', request)).toThrow(expect.objectContaining({
      data: expect.objectContaining({ details: expect.objectContaining({ message: expect.stringContaining('missing records') }) }),
    }));
    for (const [file, bytes] of before) expect(readFileSync(file, 'utf8')).toBe(bytes);
  });
  const full = {
    status: 'exhausted', node_count: 2,
    budget_snapshot: { nodes_used: 2, nodes_remaining: 0, steps_used: 0 },
  };
  const exhausted = expect.objectContaining({
    code: -32001, data: expect.objectContaining({ reason: 'dimension_exhausted', details: { exhausted_dimensions: ['nodes'] } }),
  });

  it.each(['appendNodeLog', 'saveCampaign', 'complete'] as const)('checks the cap at import stage %s', mode => {
    const { service, campaign_id, node_id, request, store, interrupt } = setup();
    if (mode === 'complete') service.handle('node.import_generated', request);
    else interrupt(mode);
    const client = new IdeaEngineRpcService({ rootDir: store.rootDir });
    const snapshot = () => [
      store.campaignManifestPath(campaign_id), store.campaignIdempotencyPath(campaign_id),
      store.nodesLatestPath(campaign_id), store.nodesLogPath(campaign_id),
    ].map(path => readFileSync(path, 'utf8'));
    const before = snapshot();
    expect.soft(client.handle('campaign.status', { campaign_id })).toMatchObject(full);
    expect(snapshot()).toEqual(before);
    const promote = () => client.handle('node.promote', { campaign_id, node_id, idempotency_key: 'promote' });
    const rank = () => client.handle('rank.compute', { campaign_id, method: 'posterior', idempotency_key: 'rank' });
    expect.soft(promote).toThrowError(exhausted);
    expect.soft(rank).toThrowError(exhausted);
    expect(snapshot()).toEqual(before);
    for (const kind of ['handoff', 'rankings']) expect(existsSync(store.artifactPath(campaign_id, kind, ''))).toBe(false);

    expect(client.handle('node.import_generated', request)).toMatchObject({ idempotency: { is_replay: true } });
    expect(store.loadCampaign(campaign_id)).toMatchObject({ status: 'exhausted', usage: { nodes_used: 2, steps_used: 0 } });
    expect(client.handle('campaign.status', { campaign_id })).toMatchObject(full);
    expect(store.loadNodeLogEntriesStrict(campaign_id).filter(row => row.mutation === 'create')).toHaveLength(2);
    expect(promote).toThrowError(exhausted);
    expect(rank).toThrowError(exhausted);
    client.handle('campaign.topup', { campaign_id, topup: { add_nodes: 1 }, idempotency_key: 'extend' });
    expect(promote()).toMatchObject({ budget_snapshot: { steps_used: 1 } });
    expect(rank()).toMatchObject({ budget_snapshot: { steps_used: 2 } });
  });

  it('keeps an earlier rank replayable and a later pause effective across import recovery', () => {
    const { service, campaign_id, request, interrupt } = setup();
    const params = { campaign_id, method: 'posterior', idempotency_key: 'prior' };
    const first = service.handle('rank.compute', params);
    interrupt('saveCampaign', 1);
    expect(service.handle('rank.compute', params)).toMatchObject({
      ranking_artifact_ref: first.ranking_artifact_ref, idempotency: { is_replay: true },
    });
    const paused = { status: 'paused', budget_snapshot: { nodes_used: 2, nodes_remaining: 0, steps_used: 1 } };
    expect(service.handle('campaign.pause', { campaign_id, idempotency_key: 'pause' })).toMatchObject({
      transition: { previous_status: 'exhausted' }, campaign_status: paused,
    });
    service.handle('node.import_generated', request);
    expect(service.handle('campaign.status', { campaign_id })).toMatchObject(paused);
    expect(() => service.handle('campaign.resume', { campaign_id, idempotency_key: 'resume' })).toThrowError(exhausted);
  });

  it('uses the published count for an intervening topup and preserves that credit on retry', () => {
    const { service, campaign_id, request, interrupt } = setup();
    interrupt();
    const topup = { campaign_id, topup: { add_nodes: 1 }, idempotency_key: 'extend' };
    expect(service.handle('campaign.topup', topup)).toMatchObject({
      transition: { previous_status: 'exhausted', current_status: 'running' },
      campaign_status: { node_count: 2, budget_snapshot: { nodes_used: 2, nodes_remaining: 1 } },
    });
    service.handle('node.import_generated', request);
    expect(service.handle('campaign.topup', topup)).toMatchObject({
      idempotency: { is_replay: true }, campaign_status: { status: 'running', budget_snapshot: { nodes_remaining: 1 } },
    });
  });

  it('allows a step below the cap and does not lose or repeat it on import recovery', () => {
    const { service, campaign_id, request, interrupt } = setup(3);
    interrupt();
    const params = { campaign_id, method: 'posterior', idempotency_key: 'rank' };
    const budget = { nodes_used: 2, nodes_remaining: 1, steps_used: 1 };
    expect(service.handle('rank.compute', params)).toMatchObject({ budget_snapshot: budget });
    service.handle('node.import_generated', request);
    expect(service.handle('rank.compute', params)).toMatchObject({ idempotency: { is_replay: true } });
    expect(service.handle('campaign.status', { campaign_id })).toMatchObject({ status: 'running', budget_snapshot: budget });
  });
});

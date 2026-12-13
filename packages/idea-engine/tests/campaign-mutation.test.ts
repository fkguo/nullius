import { mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { IdeaEngineRpcService } from '../src/service/rpc-service.js';

function createService(prefix: string): { rootDir: string; service: IdeaEngineRpcService } {
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  return {
    rootDir,
    service: new IdeaEngineRpcService({ rootDir }),
  };
}

function initParams(maxSteps = 5) {
  return {
    budget: {
      max_cost_usd: 100,
      max_steps: maxSteps,
      max_tokens: 10_000,
      max_wall_clock_s: 3600,
    },
    charter: {
      approval_gate_ref: 'gate://idea.mutation',
      campaign_name: 'mutation-suite',
      domain: 'hep-ph',
      scope: 'mutation coverage for TS idea runtime authority',
    },
    idempotency_key: 'mutation-init',
    seed_pack: {
      seeds: [{ content: 'seed-a', seed_type: 'text' }],
    },
  };
}

describe('campaign mutation RPC', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks all seeds against the optional nodes cap before creating a campaign or replay record', () => {
    const { rootDir, service } = createService('idea-engine-seed-cap-');
    tempDirs.push(rootDir);
    const base = initParams();
    const seeds = [...base.seed_pack.seeds, { content: 'seed-b', seed_type: 'text' }];
    const request = (budget: Record<string, number>) => ({ ...base, budget, seed_pack: { seeds } });
    expect(() => service.handle('campaign.init', request({ max_nodes: 1 }))).toThrowError(
      expect.objectContaining({
        code: -32001,
        data: {
          reason: 'dimension_exhausted',
          details: { exhausted_dimensions: ['nodes'], max_nodes: 1, nodes_used: 0, requested: 2 },
        },
      }),
    );
    expect(() => service.handle('campaign.init', request({ max_nodes: 0 }))).toThrowError(
      expect.objectContaining({ code: -32002, data: expect.objectContaining({ reason: 'schema_invalid' }) }),
    );
    const store = service.write.store;
    expect(readdirSync(store.campaignsRoot)).toEqual([]);
    expect(readdirSync(store.globalRoot)).toEqual([]);

    const exact = request({ max_nodes: 2 });
    const first = service.handle('campaign.init', exact);
    expect(first).toMatchObject({ status: 'running', budget_snapshot: { nodes_used: 2, nodes_remaining: 0 } });
    expect(service.handle('campaign.init', exact)).toMatchObject({
      campaign_id: first.campaign_id, idempotency: { is_replay: true },
    });
    expect(readdirSync(store.campaignsRoot)).toEqual([first.campaign_id]);
    expect(store.loadNodeLogEntriesStrict(String(first.campaign_id))).toHaveLength(2);
    expect(service.handle('campaign.init', { ...request({}), idempotency_key: 'unlimited' })).toMatchObject({
      status: 'running', budget_snapshot: { nodes_used: 2, nodes_remaining: null },
    });
  });

  it('pauses, resumes, and completes through the write-side RPC surface', () => {
    const { rootDir, service } = createService('idea-engine-mutation-');
    tempDirs.push(rootDir);

    const init = service.handle('campaign.init', initParams()) as Record<string, unknown>;
    const campaignId = String(init.campaign_id);

    const paused = service.handle('campaign.pause', {
      campaign_id: campaignId,
      idempotency_key: 'pause-1',
    }) as Record<string, unknown>;
    expect((paused.transition as Record<string, unknown>).current_status).toBe('paused');

    const resumed = service.handle('campaign.resume', {
      campaign_id: campaignId,
      idempotency_key: 'resume-1',
    }) as Record<string, unknown>;
    expect((resumed.transition as Record<string, unknown>).current_status).toBe('running');

    const records = service.write.store.loadIdempotency<any>(campaignId);
    records['campaign.pause:pause-1'].state = 'prepared';
    service.write.store.saveIdempotency(campaignId, records);
    expect(service.handle('campaign.pause', { campaign_id: campaignId, idempotency_key: 'pause-1' }))
      .toMatchObject({ idempotency: { is_replay: true } });
    expect(service.handle('campaign.status', { campaign_id: campaignId })).toMatchObject({ status: 'running' });
    const completed = service.handle('campaign.complete', {
      campaign_id: campaignId,
      idempotency_key: 'complete-1',
    }) as Record<string, unknown>;
    expect((completed.transition as Record<string, unknown>).current_status).toBe('completed');
    expect((completed.transition as Record<string, unknown>).changed).toBe(true);
  });

  it('tops up an exhausted campaign back to running', () => {
    const { rootDir, service } = createService('idea-engine-topup-');
    tempDirs.push(rootDir);

    const init = service.handle('campaign.init', initParams(1)) as Record<string, unknown>;
    const campaignId = String(init.campaign_id);

    // rank.compute consumes the single budgeted step (an empty ranking is a
    // valid result), driving the campaign into the exhausted state.
    const rank = service.handle('rank.compute', {
      campaign_id: campaignId,
      idempotency_key: 'rank-exhaust',
      method: 'posterior',
    }) as Record<string, unknown>;
    expect((rank.budget_snapshot as Record<string, unknown>).steps_remaining).toBe(0);

    const topup = service.handle('campaign.topup', {
      campaign_id: campaignId,
      topup: { add_steps: 2 },
      idempotency_key: 'topup-1',
    }) as Record<string, unknown>;

    expect((topup.transition as Record<string, unknown>).previous_status).toBe('exhausted');
    expect((topup.transition as Record<string, unknown>).current_status).toBe('running');
    expect((topup.transition as Record<string, unknown>).changed).toBe(true);
    expect((topup.campaign_status as Record<string, unknown>).status).toBe('running');
  });
});

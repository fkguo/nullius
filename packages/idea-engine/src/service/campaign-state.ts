import { IdeaEngineStore } from '../store/engine-store.js';
import { exhaustedDimensions } from './budget-snapshot.js';
import { RpcError } from './errors.js';

export interface CampaignRecord extends Record<string, unknown> {
  budget: Record<string, number | null>;
  campaign_id: string;
  charter: Record<string, unknown>;
  status: string;
  usage: Record<string, number>;
}

// Import publishes nodes before the manifest. Charge those nodes as soon as
// they are visible, even before the original request completes its recovery.
// Never refund missing nodes or reopen a paused or completed campaign.
export function accountForPublishedNodes(campaign: CampaignRecord, nodeCount: number): boolean {
  if (campaign.usage.nodes_used >= nodeCount) return false;
  campaign.usage.nodes_used = nodeCount;
  if (campaign.status === 'running') setCampaignRunningIfBudgetAvailable(campaign);
  return true;
}

/** Hold the campaign lock for budget decisions. This projection never writes to disk. */
export function loadCampaignWithNodes<T extends Record<string, unknown> = Record<string, unknown>>(
  store: IdeaEngineStore, campaignId: string,
) {
  const campaign = store.loadCampaign<CampaignRecord>(campaignId);
  if (!campaign || campaign.campaign_id !== campaignId) {
    throw new RpcError(-32003, 'campaign_not_found', { reason: 'campaign_not_found', campaign_id: campaignId });
  }
  const nodes = store.loadNodes<T>(campaignId);
  accountForPublishedNodes(campaign, Object.keys(nodes).length);
  return { campaign, nodes };
}

export function ensureCampaignRunning(campaign: CampaignRecord): void {
  if (campaign.status === 'exhausted') {
    const exhausted = exhaustedDimensions(campaign);
    throw new RpcError(-32001, 'budget_exhausted', {
      reason: 'dimension_exhausted',
      campaign_id: campaign.campaign_id,
      details: { exhausted_dimensions: exhausted.length > 0 ? exhausted : ['steps'] },
    });
  }
  if (campaign.status !== 'running') {
    throw new RpcError(-32015, 'campaign_not_active', { reason: 'campaign_not_active', campaign_id: campaign.campaign_id });
  }
}

export function ensureCampaignNotCompleted(campaign: CampaignRecord): void {
  if (campaign.status === 'completed') {
    throw new RpcError(-32015, 'campaign_not_active', { reason: 'campaign_not_active', campaign_id: campaign.campaign_id });
  }
}

export function setCampaignRunningIfBudgetAvailable(campaign: CampaignRecord): void {
  campaign.status = exhaustedDimensions(campaign).length > 0 ? 'exhausted' : 'running';
}

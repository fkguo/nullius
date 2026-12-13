import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createHelloPayloadFromCard, validateAgentCard } from '../src/discovery/index.js';

const LIVE_IDEA_ENGINE_DISCOVERY_CAPABILITIES = [
  'campaign.init',
  'campaign.status',
  'campaign.topup',
  'campaign.pause',
  'campaign.resume',
  'campaign.complete',
] as const;

async function loadLiveCard(fileName: 'hep-mcp.json' | 'idea-engine.json') {
  const raw = await readFile(
    new URL(
      `./fixtures/agent_cards/${fileName}`,
      import.meta.url,
    ),
    'utf8',
  );
  return JSON.parse(raw) as unknown;
}

describe('agent card discovery helpers', () => {
  it.each(['hep-mcp', 'idea-engine'] as const)('keeps the %s card aligned with its package', async agent => {
    const card = validateAgentCard(await loadLiveCard(`${agent}.json`));
    const manifest = JSON.parse(
      await readFile(new URL(`../../${agent}/package.json`, import.meta.url), 'utf8'),
    ) as { version: string };
    expect(card.ok).toBe(true);
    expect(card.data?.version).toBe(manifest.version);
  });

  it('fails closed on duplicate capability ids and unknown contract references', async () => {
    const rawCard = (await loadLiveCard('hep-mcp.json')) as {
      capabilities: Array<{
        capability_id: string;
        description: string;
        input_contract_ids: string[];
        output_contract_ids: string[];
      }>;
    };

    const duplicateCapability = {
      ...rawCard,
      capabilities: [...rawCard.capabilities, { ...rawCard.capabilities[0] }],
    };
    const unknownContract = {
      ...rawCard,
      capabilities: rawCard.capabilities.map((capability, index) =>
        index === 0
          ? { ...capability, input_contract_ids: [...capability.input_contract_ids, 'missing_contract'] }
          : capability,
      ),
    };

    const duplicateResult = validateAgentCard(duplicateCapability);
    const unknownContractResult = validateAgentCard(unknownContract);

    expect(duplicateResult.ok).toBe(false);
    expect(duplicateResult.issues).toContainEqual(
      expect.objectContaining({
        path: expect.stringContaining('/capabilities/'),
        message: expect.stringContaining('Duplicate capability_id'),
      }),
    );
    expect(unknownContractResult.ok).toBe(false);
    expect(unknownContractResult.issues).toContainEqual(
      expect.objectContaining({
        path: expect.stringContaining('/input_contract_ids/'),
        message: expect.stringContaining('Unknown contract_id reference'),
      }),
    );
  });

  it('derives hello payloads from validated cards without changing the wire shape', async () => {
    const card = validateAgentCard(await loadLiveCard('idea-engine.json'));
    expect(card.ok).toBe(true);

    const payload = createHelloPayloadFromCard(card.data!, {
      domain: 'theory',
      supportedCheckDomains: ['ward', 'cross-check', 'ward'],
    });

    expect(payload).toEqual({
      capabilities: [...LIVE_IDEA_ENGINE_DISCOVERY_CAPABILITIES],
      domain: 'theory',
      agent_name: 'Idea Engine',
      agent_version: card.data!.version,
      supported_check_domains: ['ward', 'cross-check'],
    });
  });

  it('keeps the live idea-engine card aligned to the six-method campaign-lifecycle discovery surface', async () => {
    const card = validateAgentCard(await loadLiveCard('idea-engine.json'));
    expect(card.ok).toBe(true);

    expect(card.data!.capabilities.map((capability) => capability.capability_id)).toEqual([
      ...LIVE_IDEA_ENGINE_DISCOVERY_CAPABILITIES,
    ]);
  });

  it('keeps the live idea-engine card pointed at TS-owned contract authority', async () => {
    const card = validateAgentCard(await loadLiveCard('idea-engine.json'));
    expect(card.ok).toBe(true);

    const data = card.data!;
    expect(data.input_contracts).toContainEqual(
      expect.objectContaining({
        contract_id: 'idea_runtime_rpc_v1',
        source_path: 'packages/idea-engine/contracts/idea-runtime-contracts/schemas/idea_runtime_rpc_v1.openrpc.json',
      }),
    );
    expect(data.output_contracts).toContainEqual(
      expect.objectContaining({
        contract_id: 'idea_runtime_rpc_v1',
        source_path: 'packages/idea-engine/contracts/idea-runtime-contracts/schemas/idea_runtime_rpc_v1.openrpc.json',
      }),
    );
  });
});

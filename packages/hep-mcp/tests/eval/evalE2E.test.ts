import { describe, it } from 'vitest';
import { z } from 'zod';

import { runEvalSet } from '../../src/eval/index.js';
import { readEvalSetFixture } from './evalSnapshots.js';

const { handleToolCall } = await import('../../src/tools/index.js');

type NetworkInput = { query: string; size: number; sort: string };

const itNetwork = process.env.EVAL_NETWORK === '1' ? it : it.skip;

describe('eval: network smoke (opt-in)', () => {
  itNetwork('runs a small INSPIRE search (no fixtures; sanity only)', async () => {
    const evalSet = readEvalSetFixture('e2e_network_eval_set.json');
    const report = await runEvalSet<NetworkInput, unknown>(evalSet, {
      protocol: {
        scope: 'development',
        judgeRevision: 'tool call without an error response',
        environment: 'live INSPIRE smoke',
        budget: 'one tool call per case',
      },
      inputSchema: z.object({ query: z.string(), size: z.number(), sort: z.string() }),
      run: async (input: NetworkInput) => {
        return handleToolCall('inspire_search', {
          query: input.query,
          size: input.size,
          sort: input.sort,
        });
      },
      judge: (_expected, actual) => ({
        passed: !!actual && typeof actual === 'object' && !('isError' in actual && actual.isError),
      }),
    });
    if (report.summary.failed > 0) {
      throw new Error(`Network eval failed with ${report.summary.failed} case(s).`);
    }
  });
});

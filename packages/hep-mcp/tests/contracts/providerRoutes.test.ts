import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import Ajv2020 from 'ajv/dist/2020.js';
import { expect, it } from 'vitest';
import { resolveWorkflowAcceptanceChecks, resolveWorkflowRecipe } from '../../../literature-workflows/dist/index.js';

const packages = resolve(import.meta.dirname, '../../..');
const catalog = (mode: string): string[] =>
  JSON.parse(readFileSync(join(packages, 'hep-mcp', 'tool_catalog.' + mode + '.json'), 'utf8')).tools;
const standard = catalog('standard');

// Match the final request parameter, so a dropped page size cannot pass on a default.
const offline = String.raw`
  import { Socket } from 'node:net';
  Socket.prototype.connect = () => { throw Error('Offline fixture'); };
  globalThis.fetch = async input => {
    const u = new URL(String(input));
    const key = u.host + u.pathname;
    const limit = name => u.searchParams.get(name) === '50';
    if (key === 'inspirehep.net/api/literature' && limit('size')) {
      const paper = { id: '101', metadata: { control_number: 101, titles: [{ title: 'Fixture' }] } };
      return Response.json({ hits: { total: 1, hits: [paper] } });
    }
    if (key === 'api.openalex.org/works' && limit('per-page'))
      return Response.json({ meta: { count: 1, next_cursor: null }, results: [{ id: 'https://openalex.org/W707' }] });
    if (key === 'export.arxiv.org/api/query' && limit('max_results'))
      return new Response('<feed xmlns="http://www.w3.org/2005/Atom" xmlns:os="http://a9.com/-/spec/opensearch/1.1/">' +
        '<os:totalResults>1</os:totalResults><entry><id>https://arxiv.org/abs/2301.01234v2</id><title>Fixture</title></entry></feed>',
        { headers: { 'content-type': 'application/atom+xml' } });
    if (key === 'www.hepdata.net/download/table/12/json')
      return Response.json({ headers: [{ name: 'x', colspan: 1 }, { name: 'y', colspan: 1 }], values: [{ x: [{ value: 1 }], y: [{ value: 7 }] }] });
    if (key === '127.0.0.1:23119/api/users/0/items/top' && u.searchParams.get('q') === 'fixture')
      return Response.json([{ key: 'ITEM0001', version: 1, data: { key: 'ITEM0001', itemType: 'journalArticle', title: 'Fixture' } }]);
    throw Error('Unexpected offline request ' + u);
  };
`;

type Call = (name: string, args: Record<string, unknown>, error?: boolean) => Promise<Record<string, unknown>>;
async function server(
  pkg: string, env: Record<string, string>,
  check: (names: string[], call: Call, schemas: Map<string, object>) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'provider-stdio-'));
  const client = new Client({ name: 'fixture', version: '1' });
  const timeout = { timeout: 10000 };
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'data:text/javascript,' + encodeURIComponent(offline), join(packages, pkg, 'dist/index.js')],
      cwd: root, stderr: 'ignore',
      env: { HOME: root, TMPDIR: root, HEP_DATA_DIR: join(root, 'data'), NODE_ENV: 'test', ...env },
    }), timeout);
    const { tools } = await client.listTools({}, timeout);
    const call: Call = async (name, args, error = false) => {
      const result = await client.callTool({ name, arguments: args }, undefined, timeout);
      const block = result.content[0];
      if (block.type !== 'text') throw Error('Expected JSON text from ' + name);
      expect(Boolean(result.isError), block.text).toBe(error);
      const body = JSON.parse(block.text);
      return error ? body.error : body;
    };
    await check(tools.map(t => t.name).sort(), call, new Map(tools.map(t => [t.name, t.inputSchema])));
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it('exposes the same provider tools independently and through the standard HEP catalog', async () => {
  for (const [provider, tool, args, expected] of [
    ['arxiv', 'arxiv_search', { query: 'fixture', max_results: 50 }, { total_results: 1 }],
    ['openalex', 'openalex_search', { query: 'fixture', per_page: 50 }, { results: [{ id: 'https://openalex.org/W707' }] }],
    ['hepdata', 'hepdata_get_table', { table_id: 12 }, { values: [{ y: [{ value: 7 }] }] }],
    ['pdg', 'pdg_info', {}, { db: { configured: false } }],
    ['zotero', 'zotero_search_items', { q: 'fixture' }, { items: [{ item_key: 'ITEM0001' }] }],
  ] as const) {
    await server(provider + '-mcp', {}, async (names, call) => {
      expect(names).toEqual(standard.filter(name => name.startsWith(provider + '_')));
      expect(await call(tool, args)).toMatchObject(expected);
    });
  }
});

it('checks every resolved argument against live stdio schemas and calls each selected search', async () => {
  await server('hep-mcp', {}, async (available_tools, call, schemas) => {
    expect(available_tools).toEqual(standard);
    const ajv = new Ajv2020({ strict: false });
    for (const recipe_id of ['literature_gap_analysis', 'literature_landscape']) {
      for (const provider of ['arxiv', 'inspire', 'openalex'] as const) {
        const inputs = { query: recipe_id + '_' + provider, topic: 'fixture', seed_recid: '101', analysis_seed: '101', recids: ['101', '102'] };
        const request = { recipe_id, inputs, preferred_providers: [provider], available_tools };
        const plan = resolveWorkflowRecipe(request);
        const [seed, ...analysis] = plan.resolved_steps;
        expect(plan.resolved_steps).toHaveLength(4);
        expect(seed.tool).toBe(provider + '_search');
        for (const step of plan.resolved_steps) {
          const valid = ajv.validate(schemas.get(step.tool)!, step.params);
          expect(valid, JSON.stringify(ajv.errors)).toBe(true);
        }
        const result = await call(seed.tool, seed.params);
        expect(result.total ?? result.total_results ?? result.total_count).toBe(1);
        expect(resolveWorkflowAcceptanceChecks(recipe_id, plan)).toMatchObject([{
          id: 'literature_evidence_coverage',
          request: { providers_expected: ['inspire', 'arxiv', 'openalex', 'web'] },
        }]);
        for (const hint of ['search_depth_contract', 'reading_handoff_contract', 'literature_saturation_contract'] as const) {
          const altered = structuredClone(plan);
          delete altered.resolved_steps[0].consumer_hints![hint];
          expect(() => resolveWorkflowAcceptanceChecks(recipe_id, altered)).toThrow(/contracts changed or omitted/);
        }
        for (const { tool } of analysis) {
          const reduced = available_tools.filter(name => name !== tool);
          expect(() => resolveWorkflowRecipe({ ...request, available_tools: reduced })).toThrow(/unavailable tool/);
        }
      }
    }
    expect(await call('zotero_search_items', { query: 'fixture' }, true)).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await call('zotero_search_items', { q: 'fixture' })).toMatchObject({ items: [{ item_key: 'ITEM0001' }] });
    expect(await call('pdg_find_particle', { mcid: 1 }, true)).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await call('inspire_grade_evidence', {}, true)).toMatchObject({
      code: 'INVALID_PARAMS', message: expect.stringMatching(/Unknown tool/),
    });
    expect(() => resolveWorkflowRecipe({
      recipe_id: 'research_brainstorm', inputs: { topic: 'fixture', run_id: 'test' }, preferred_providers: [], available_tools,
    })).toThrow(/unavailable tool research_brainstorm/);
  });
});

it('checks tool dispatch as well as listing when full mode or the Zotero switch changes', async () => {
  await server('hep-mcp', { HEP_TOOL_MODE: 'full' }, async (names, call) => {
    expect(names).toEqual(catalog('full'));
    expect(await call('pdg_batch', {}, true)).toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringMatching(/Invalid parameters/) });
  });
  await server('hep-mcp', { HEP_ENABLE_ZOTERO: '0' }, async (names, call) => {
    expect(names).toEqual(standard.filter(name => !name.startsWith('zotero_') && name !== 'hep_import_from_zotero'));
    expect(await call('zotero_search_items', { q: 'fixture' }, true)).toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringMatching(/Unknown tool/) });
    expect(await call('hep_health', { check_inspire: false })).toMatchObject({ ok: true });
  });
});

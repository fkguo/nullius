import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { parseSamplingMetadata } from '@nullius/shared';
import type { ParseLatexContentResult } from '../../src/tools/research/parseLatexContent.js';

function repoRootFromThisFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..', '..');
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRootFromThisFile(), relPath), 'utf-8');
}

describe('MCP server capability contract', () => {
  it.each([
    'packages/hep-mcp/src/index.ts',
    'packages/pdg-mcp/src/index.ts',
  ])('%s does not advertise or register MCP resources', relPath => {
    const source = readRepoFile(relPath);

    expect(source).not.toContain('resources: {}');
    expect(source).not.toContain('ListResourcesRequestSchema');
    expect(source).not.toContain('ListResourceTemplatesRequestSchema');
    expect(source).not.toContain('ReadResourceRequestSchema');
  });

  it('tool results do not emit MCP resource_link content blocks', () => {
    const source = readRepoFile('packages/hep-mcp/src/tools/dispatcher.ts');

    expect(source).not.toContain('resource_link');
    expect(source).not.toContain('appendResourceLinks');
  });
});

describe('equation sampling over stdio', () => {
  it.each([false, true])('respects the client sampling capability (%s)', async advertised => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'hep-sampling-'));
    fs.mkdirSync(path.join(root, '.nullius'));
    const source = path.join(root, 'fixture.tex');
    const preload = [
      "import { Socket } from 'node:net';",
      "import { gzipSync } from 'node:zlib';",
      "import { readFileSync } from 'node:fs';",
      "Socket.prototype.connect = () => { throw new Error('Offline test'); };",
      'globalThis.fetch = async (url, init = {}) => {',
      "  if (!String(url).startsWith('https://arxiv.org/e-print/')) throw new Error('Unexpected request');",
      "  const body = init.method === 'HEAD' ? null : gzipSync(readFileSync(process.env.FIXTURE));",
      "  return new Response(body, { headers: { 'content-type': 'application/gzip' } });",
      '};',
    ].join('\n');
    const client = new Client({ name: 'fixture', version: '1' }, { capabilities: advertised ? { sampling: {} } : {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import', 'data:text/javascript,' + encodeURIComponent(preload),
        path.join(repoRootFromThisFile(), 'packages/hep-mcp/dist/index.js'),
      ],
      cwd: root,
      env: {
        HOME: root, TMPDIR: root, HEP_DATA_DIR: path.join(root, 'data'), FIXTURE: source,
        ARXIV_DATA_DIR: path.join(root, 'arxiv'), ARXIV_MIN_INTERVAL_MS: '1',
      },
      stderr: 'ignore',
    });
    // Observe even unadvertised requests that the client SDK would automatically reject.
    let requests = 0;
    transport.onmessage = message => {
      if ('method' in message && message.method === 'sampling/createMessage') requests++;
    };
    let refuse = false;
    let digest: string | undefined;
    let selectedKey: string | undefined;
    if (advertised) {
      client.setRequestHandler(CreateMessageRequestSchema, async ({ params }) => {
        const { prompt_version } = parseSamplingMetadata(params.metadata);
        digest = createHash('sha256').update(JSON.stringify({ messages: params.messages, prompt_version })).digest('hex');
        if (refuse) throw new Error('Declined');
        const block = params.messages[0].content;
        if (Array.isArray(block) || block.type !== 'text') throw new Error('Expected text');
        const candidates = JSON.parse(block.text.split('CANDIDATES:\n').at(-1)!);
        selectedKey = candidates[1].candidate_key;
        const evaluations = [{
          candidate_key: selectedKey, selection_status: 'selected', importance_band: 'high',
          confidence: 1, reason_code: 'result', reason: 'Second only',
        }];
        return {
          model: 'fixture', role: 'assistant',
          content: { type: 'text', text: JSON.stringify({ overall_status: 'selected', evaluations }) },
        };
      });
    }
    const equation = '\\begin{equation}z=w\\end{equation}';
    const collision = '\\begin{equation}\\label{eq_2}x=y\\end{equation}' + equation;
    let id = 10000;
    const timeout = { timeout: 10000 };
    async function parse(body: string, include_key_equations = true): Promise<ParseLatexContentResult> {
      fs.writeFileSync(source, '\\documentclass{article}\n\\begin{document}\n' + body + '\n\\end{document}\n');
      const result = await client.callTool({
        name: 'inspire_parse_latex',
        arguments: {
          identifier: '2201.' + ++id, project_root: root, output_dir: 'result-' + id,
          components: ['equations'], options: { include_key_equations },
        },
      }, undefined, timeout);
      const block = result.content[0];
      if (block.type !== 'text' || result.isError) throw new Error(JSON.stringify(block));
      return JSON.parse(fs.readFileSync(path.join(root, JSON.parse(block.text).path), 'utf8')).result;
    }
    try {
      await client.connect(transport, timeout);
      const disabled = await parse(collision, false);
      expect(disabled.equations).toHaveLength(2);
      expect(disabled.key_equations).toBeUndefined();
      const overflow = await parse(equation.repeat(11));
      expect(overflow.equations).toHaveLength(11);
      expect(overflow.key_equations).toHaveLength(10);
      expect(overflow.summary.counts.selected_key_equations).toBe(0);
      expect(overflow.key_equations!.every(eq => !eq.provenance.input_hash)).toBe(true);
      expect(requests).toBe(0);
      const result = await parse(collision);
      if (!advertised) {
        expect(requests).toBe(0);
        expect(result.key_equations![0].reason_code).toBe('sampling_unavailable');
        expect(result.key_equations![0].provenance).not.toHaveProperty('input_hash');
        return;
      }
      expect(requests).toBe(1);
      expect(result.summary.counts.selected_key_equations).toBe(1);
      expect(result.equations![1].candidate_key).toBe(selectedKey);
      expect(result.key_equations!.filter(eq => eq.selection_status === 'selected')).toEqual([
        expect.objectContaining({
          latex: 'z=w', candidate_key: selectedKey, location: result.equations![1].location,
          provenance: expect.objectContaining({ input_hash: digest }),
        }),
      ]);
      refuse = true;
      const declined = await parse(collision);
      expect(requests).toBe(2);
      expect(declined.summary.counts.selected_key_equations).toBe(0);
      expect(declined.key_equations![0].provenance).toMatchObject({ reason_code: 'sampling_error', input_hash: digest });
    } finally {
      await client.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

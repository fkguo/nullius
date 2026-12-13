import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getTools } from '../dist/tools/index.js';

const server = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const offline = "import { Socket } from 'node:net'; Socket.prototype.connect = () => { throw Error('Network disabled in smoke test'); };";
const names = tools => tools.map(tool => tool.name).sort();
const options = { timeout: 10000 };

for (const mode of ['standard', 'full']) {
  const expected = names(getTools(mode));
  assert.ok(expected.length && new Set(expected).size === expected.length, 'Invalid tool inventory');
  const client = new Client({ name: 'hep-smoke', version: '1' });
  const cwd = mkdtempSync(join(tmpdir(), 'hep-smoke-'));
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'data:text/javascript,' + encodeURIComponent(offline), server],
      cwd,
      env: {
        HOME: cwd, HEP_DATA_DIR: join(cwd, 'data'), HEP_TOOL_MODE: mode,
        HEP_ENABLE_ZOTERO: process.env.HEP_ENABLE_ZOTERO ?? 'true',
      },
    });
    await client.connect(transport, options);
    const { tools } = await client.listTools({}, options);
    assert.deepEqual(names(tools), expected, mode + ' inventory differs from tools/list');
    console.log(mode, tools.length, 'tools verified over stdio');
  } finally {
    await client.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { handleToolCall } from '../../src/tools/index.js';
import { clearAllCaches } from '../../src/cache/memoryCache.js';

let root: string;
let sent: string[];
let missing: boolean;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-')));
  fs.mkdirSync(path.join(root, '.nullius'));
  sent = [];
  missing = true;
  vi.stubEnv('HEP_DATA_DIR', path.join(root, 'scratch'));
  clearAllCaches();
  vi.stubGlobal('fetch', async (raw: string) => {
    const id = new URL(raw).pathname.split('/').at(-1)!;
    sent.push(id);
    if (missing && id === '301') return new Response('', { status: 404 });
    return Response.json({ id, metadata: { references: [] } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearAllCaches();
  fs.rmSync(root, { recursive: true, force: true });
});

async function lookup(options: object = {}) {
  const result = await handleToolCall('inspire_find_connections', {
    recids: ['301', '302'], project_root: root, ...options,
  });
  const json = JSON.parse(result.content[0].text);
  return { error: result.isError === true, data: json.error?.data ?? json };
}

it('keeps evidence of a failed lookup and resumes only missing work in its original project', async () => {
  const failed = await lookup();
  expect(failed.error).toBe(true);
  const { resume_sha256, partial_result } = failed.data;
  expect(partial_result).toMatchObject({ complete: false, unknown_papers: ['301', '302'], isolated_papers: [] });
  expect(failed.data.reason).toBe('incomplete_connections');
  expect(sent.sort()).toEqual(['301', '302']);
  const file = path.join(root, 'artifacts/hep-mcp/connections', resume_sha256 + '.json');
  expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(resume_sha256);
  sent.length = 0;
  clearAllCaches();
  const other = path.join(root, 'other');
  fs.mkdirSync(path.join(other, '.nullius'), { recursive: true });
  for (const options of [{ recids: ['301', '303'] }, { include_external: true }, { project_root: other }]) {
    expect((await lookup({ ...options, resume_sha256 })).error).toBe(true);
  }
  expect(sent).toEqual([]);
  missing = false;
  expect(await lookup({ resume_sha256 })).toMatchObject({
    error: false, data: { complete: true, unknown_papers: [], isolated_papers: ['301', '302'] },
  });
  expect(sent).toEqual(['301']);
  fs.appendFileSync(file, ' ');
  expect((await lookup({ resume_sha256 })).error).toBe(true);
  expect(sent).toEqual(['301']);
});

it('reports unknown connections without a recovery token outside a project', async () => {
  const response = await lookup({ project_root: undefined });
  expect(response).toMatchObject({ error: true, data: { reason: 'incomplete_connections' } });
  expect(response.data.resume_sha256).toBeUndefined();
});

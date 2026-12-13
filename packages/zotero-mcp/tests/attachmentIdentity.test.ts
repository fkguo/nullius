import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleToolCall } from '../src/tools/index.js';
import { resetZoteroWriteTokenCache } from '../src/shared/zotero/writeApi.js';

let dir: string;
let file: string;
let calls: string[];
let replaceOnCreate: boolean;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'attachment-'));
  file = path.join(dir, 'paper.pdf');
  fs.writeFileSync(file, 'revision A');
  calls = [];
  replaceOnCreate = false;
  vi.stubEnv('ZOTERO_BASE_URL', 'http://127.0.0.1:23119');
  vi.stubEnv('ZOTERO_WRITE_TOKEN', 'attachment-test-only');
  resetZoteroWriteTokenCache();
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init?.body && JSON.parse(String(init.body));
    if (init?.method === 'POST' && url.pathname.endsWith('/items')) {
      calls.push('create');
      if (replaceOnCreate) fs.writeFileSync(file, 'revision B');
      return Response.json({ successful: { 0: { key: 'ITEM0001' } } });
    }
    if (url.pathname.endsWith('/zinspireWrite')) {
      if (body.op !== 'ping') calls.push(body.op);
      return Response.json({ ok: true, op: body.op, attachment_key: 'ATTACH01' });
    }
    throw new Error('Unexpected operation in offline fixture');
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetZoteroWriteTokenCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function preview(mode: 'import' | 'link') {
  const p = await handleToolCall('zotero_add', {
    collection_keys: ['COLL0001'], file_path: file, attach_mode: mode,
    source: { type: 'item', item: { title: 'Paper', itemType: 'journalArticle' } },
  });
  expect(p.isError, p.content[0].text).not.toBe(true);
  const { plan, confirm_token } = JSON.parse(p.content[0].text);
  expect(plan.attachment).toMatchObject({
    file_path: file, mode, bytes: 10, sha256: createHash('sha256').update('revision A').digest('hex'),
  });
  return () => handleToolCall('zotero_confirm', { confirm_token });
}

it.each(['import', 'link'] as const)('refuses changed %s bytes before sending writes', async mode => {
  const confirm = await preview(mode);
  const old = fs.statSync(file);
  fs.writeFileSync(file, 'revision B');
  fs.utimesSync(file, old.atime, old.mtime);
  expect((await confirm()).isError).toBe(true);
  expect(calls).toEqual([]);
});

it.each([true, false])('checks bytes again immediately before asking the plugin to attach, changed=%s', async changed => {
  const confirm = await preview('import');
  replaceOnCreate = changed;
  const confirmed = await confirm();
  expect(confirmed.isError, confirmed.content[0].text).not.toBe(true);
  const { result } = JSON.parse(confirmed.content[0].text);
  expect(result.item_key).toBe('ITEM0001');
  expect(result.summary.file_attached).toBe(!changed);
  expect(calls).toEqual(changed ? ['create'] : ['create', 'attach_file']);
});

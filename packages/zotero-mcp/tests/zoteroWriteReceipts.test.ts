import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleToolCall } from '../src/tools/index.js';

const article = { itemType: 'journalArticle', DOI: '10.8000/test', title: 'Test' };
const key = 'TARGET72';
const request = {
  source: { type: 'item', item: article }, collection_keys: ['COLL1234'], tags: ['new'],
  dedupe: 'update_existing', note: 'A & B', open_in_zotero: false,
};

async function call(tool: string, params: Record<string, unknown>) {
  return JSON.parse((await handleToolCall(tool, params)).content[0].text);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function confirm(mode: 'updated' | 'created' | 'existing', scenario: string) {
  const operations: string[] = [];
  const target = {
    key, version: 8, data: {
      ...article,
      tags: [{ tag: 'original', type: 1 }],
      collections: ['COLL9876'],
    },
  };
  const oldNote = { key: 'OLDNOTE1', data: { itemType: 'note', parentItem: key, note: '<div>A &amp; B</div>' } };
  let current = target;
  let children = [oldNote];
  vi.stubEnv('ZOTERO_BASE_URL', 'http://127.0.0.1:23119');
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (init.method === 'GET') {
      if (path === '/api/users/0/collections') {
        return Response.json([{ key: scenario === 'Connector other collection' ? 'OTHERKEY' : 'COLL1234', data: { name: 'Folder' } }]);
      }
      if (path === '/api/users/0/items') return Response.json(mode === 'created' ? [] : [current]);
      if (path === '/api/users/0/items/' + key) {
        if (operations.length) {
          operations.push('read-back');
          if (scenario === 'read failed') return new Response('offline', { status: 503 });
        }
        return Response.json(current);
      }
      if (path === '/api/users/0/items/' + key + '/children') {
        operations.push('children');
        return Response.json(children);
      }
    }
    if (init.method === 'PUT' && path === '/api/users/0/items/' + key) {
      operations.push('put:' + new Headers(init.headers).get('If-Unmodified-Since-Version'));
      const body = JSON.parse(String(init.body));
      if (scenario === 'lost PUT') throw new Error('lost receipt');
      if (scenario === 'rejected') return new Response(null, { status: 412 });
      current = { ...body, version: 9 };
      if (scenario === 'wrong DOI') current.data.DOI = '10.8000/other';
      if (scenario === 'wrong key') current.key = 'OTHER999';
      if (scenario === 'old version') current.version = 7;
      if (scenario === 'lost tags') current.data.tags = target.data.tags;
      if (scenario === 'lost collection') current.data.collections = ['COLL1234'];
      if (scenario === 'unchanged 200') {
        current = target;
        return Response.json(current);
      }
      if (scenario === 'saved 200') return Response.json({});
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST' && path === '/api/users/0/items') {
      const [body] = JSON.parse(String(init.body));
      operations.push(body.itemType);
      if (body.itemType !== 'note') return Response.json({ successful: { '0': { key, data: body } } });
      if (scenario.startsWith('Connector')) return new Response('Endpoint does not support method', { status: 400 });
      if (scenario === 'lost note') throw new Error('lost response');
      if (scenario === 'invalid note') return new Response('invalid note', { status: 400 });
      if (scenario === 'failed note') return Response.json({ successful: {}, failed: { '0': { code: 400 } } });
      if (scenario === 'unknown note') return Response.json({});
      if (scenario === 'wrong parent') body.parentItem = 'OTHER999';
      return Response.json({
        successful: { '0': { key: 'NOTE0001', data: body } },
        failed: scenario === 'conflicting receipt' ? { '0': { code: 400 } } : {},
      });
    }
    if (init.method === 'POST' && path === '/connector/getSelectedCollection') {
      const writing = operations.includes('note');
      if (writing) operations.push('selection');
      const targets = [
        { id: 'L1', level: 0, name: 'Library' }, { id: 'L1/C1', level: 1, name: 'Folder' },
        { id: 'L2', level: 0, name: 'Library' },
      ];
      const id = scenario.startsWith('Connector root') ?
        (scenario === 'Connector root moved' && writing ? 'L2' : 'L1') : 'L1/C1';
      return Response.json({ id, libraryType: 'user', targets });
    }
    if (init.method === 'POST' && path === '/connector/saveItems') {
      operations.push('save');
      const [data] = JSON.parse(String(init.body)).items;
      if (scenario === 'Connector saved' || scenario === 'Connector root saved') children = [...children, { key: 'NOTE0001', data }];
      return new Response(null, { status: 204 });
    }
    operations.push('unexpected:' + path);
    throw new Error('Unexpected request ' + path);
  });
  const params = scenario.startsWith('Connector root') ? { ...request, collection_keys: [], allow_library_root: true }
    : mode === 'existing' ? { ...request, collection_keys: ['COLL9876'], tags: [] } : request;
  const { confirm_token } = await call('zotero_add', params);
  expect(operations).toEqual([]);
  expect(confirm_token).toBeTypeOf('string');
  const response = await call('zotero_confirm', { confirm_token });
  expect((await call('zotero_confirm', { confirm_token })).error.code).toBe('INVALID_PARAMS');
  return { ...response, operations, current };
}

describe('Zotero confirmation write receipts', () => {
  it.each(['saved 204', 'saved 200'])('verifies the conditional update after %s', async scenario => {
    const { result, operations, current } = await confirm('updated', scenario);
    expect(operations).toEqual(['put:8', 'read-back', 'note']);
    expect(current.data).toMatchObject({
      ...article, collections: ['COLL9876', 'COLL1234'], tags: [{ tag: 'original', type: 1 }, { tag: 'new' }],
    });
    expect(result).toMatchObject({
      status: 'updated', item_key: key, summary: { collections_added: 1, tags_added: 1, note_added: true },
    });
    expect(result.summary).not.toHaveProperty('note_error');
  });

  it.each(['unchanged 200', 'read failed', 'wrong DOI', 'wrong key', 'old version', 'lost tags',
    'lost collection', 'lost PUT', 'rejected'])('stops after one PUT on %s', async scenario => {
    const { error, result, operations } = await confirm('updated', scenario);
    expect(operations).toEqual(['lost PUT', 'rejected'].includes(scenario) ? ['put:8'] : ['put:8', 'read-back']);
    expect(result).toBeUndefined();
    expect(error.data).toMatchObject({ item_key: key, version: 8, retry_safe: false });
    expect(error.message).toMatch(/check the library/i);
    if (scenario !== 'rejected') expect(error.data.may_have_been_updated).toBe(true);
  });

  it.each([
    ['created', 'failed note'], ['updated', 'failed note'], ['existing', 'failed note'],
    ['created', 'lost note'], ['updated', 'invalid note'], ['created', 'unknown note'],
    ['updated', 'conflicting receipt'], ['created', 'wrong parent'],
  ] as const)('keeps the %s item after %s', async (mode, scenario) => {
    const { result, operations } = await confirm(mode, scenario);
    const parent = mode === 'created' ? ['journalArticle'] : mode === 'updated' ? ['put:8', 'read-back'] : [];
    expect(operations).toEqual([...parent, 'note']);
    expect(result).toMatchObject({
      status: mode, item_key: key, summary: { note_added: false, note_error: { retry_safe: false } },
    });
    expect(result.summary.note_error.message).toMatch(/check the notes/i);
  });

  it.each(['Connector root moved', 'Connector other collection', 'Connector root saved'])(
    'rechecks the saved destination before writing a note (%s)', async scenario => {
      const { result, operations } = await confirm('updated', scenario);
      const saved = scenario === 'Connector root saved';
      expect(operations).toEqual(['put:8', 'read-back', 'note', 'children', 'selection', ...(saved ? ['save', 'children'] : [])]);
      expect(result).toMatchObject({ status: 'updated', item_key: key, summary: { note_added: saved } });
      if (!saved) expect(result.summary.note_error.retry_safe).toBe(false);
    }
  );

  it.each(['Connector saved', 'Connector unchanged'])('requires a new child after %s', async scenario => {
    const { result, operations } = await confirm('created', scenario);
    expect(operations).toEqual(['journalArticle', 'note', 'children', 'selection', 'save', 'children']);
    expect(result).toMatchObject({
      status: 'created', item_key: key, summary: { note_added: scenario === 'Connector saved' },
    });
    if (scenario === 'Connector unchanged') expect(result.summary.note_error.retry_safe).toBe(false);
  });
});

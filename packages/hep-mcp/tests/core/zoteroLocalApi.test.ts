import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../src/api/client.js', () => ({
  getByDoi: vi.fn(),
  getByArxiv: vi.fn(),
  getPaper: vi.fn(),
  getPaperExplained: vi.fn(),
}));

const api = await import('../../src/api/client.js');

import { handleToolCall } from '../../src/tools/index.js';
import { makeProjectRoot, readProjectFile } from '../support/projectFiles.js';

function readFixtureJson<T>(fileName: string): T {
  const fixtureDir = new URL('../fixtures/core/m8/', import.meta.url);
  const p = new URL(fileName, fixtureDir);
  return JSON.parse(fs.readFileSync(p, 'utf-8')) as T;
}

describe('vNext: Zotero integration', () => {
  let dataDir: string;
  let zoteroDataDir: string;
  let originalDataDirEnv: string | undefined;
  let originalZoteroBaseUrl: string | undefined;
  let originalZoteroDataDir: string | undefined;
  let originalFetch: typeof fetch | undefined;

  beforeEach(() => {
    vi.clearAllMocks();

    originalDataDirEnv = process.env.HEP_DATA_DIR;
    originalZoteroBaseUrl = process.env.ZOTERO_BASE_URL;
    originalZoteroDataDir = process.env.ZOTERO_DATA_DIR;
    originalFetch = globalThis.fetch;

    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hep-data-'));
    process.env.HEP_DATA_DIR = dataDir;
    process.env.ZOTERO_BASE_URL = 'http://127.0.0.1:23119';
    zoteroDataDir = path.join(dataDir, 'zotero-data');
    fs.mkdirSync(zoteroDataDir, { recursive: true });
    process.env.ZOTERO_DATA_DIR = zoteroDataDir;
  });

  afterEach(() => {
    vi.unstubAllGlobals();

    if (originalFetch) globalThis.fetch = originalFetch;

    if (originalDataDirEnv !== undefined) process.env.HEP_DATA_DIR = originalDataDirEnv;
    else delete process.env.HEP_DATA_DIR;

    if (originalZoteroBaseUrl !== undefined) process.env.ZOTERO_BASE_URL = originalZoteroBaseUrl;
    else delete process.env.ZOTERO_BASE_URL;

    if (originalZoteroDataDir !== undefined) process.env.ZOTERO_DATA_DIR = originalZoteroDataDir;
    else delete process.env.ZOTERO_DATA_DIR;

    if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('hep_import_from_zotero parses identifiers and resolves recid deterministically (mocked INSPIRE)', async () => {
    const item = readFixtureJson<any>('zotero_item.min.json');
    const children = readFixtureJson<any>('zotero_children.min.json');

    vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid: '999', doi: '10.1000/xyz' } as any);

    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/items/ITEM1234') {
        return new Response(JSON.stringify(item), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.pathname === '/api/users/0/items/ITEM1234/children') {
        return new Response(JSON.stringify(children), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const projectRoot = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', {
      project_root: projectRoot,
      output_dir: 'literature/zotero',
      item_keys: ['ITEM1234'],
      concurrency: 2,
    });

    expect(res.isError).not.toBe(true);
    const payload = JSON.parse(res.content[0].text) as {
      artifacts: Array<{ name: string; path: string }>;
      summary: { resolved_recids: number };
    };
    expect(payload.summary.resolved_recids).toBe(1);

    const mapPath = payload.artifacts.find(a => a.name === 'zotero_map_v1.json')?.path;
    expect(mapPath).toBe('literature/zotero/zotero_map_v1.json');

    const map = JSON.parse(readProjectFile(projectRoot, mapPath!)) as any;
    expect(map.items).toHaveLength(1);
    expect(map.source.concurrency).toBe(2);
    expect(map.items[0].zotero_item_key).toBe('ITEM1234');
    expect(map.items[0].identifiers.doi).toBe('10.1000/xyz');
    expect(map.items[0].identifiers.arxiv_id).toBe('2001.00001');
    expect(map.items[0].resolve.recid).toBe('999');
    expect(map.items[0].resolve.method).toBe('doi');
    expect(map.items[0].attachments.some((a: any) => a.attachment_key === 'ATTACH123')).toBe(true);

    expect(vi.mocked(api.getByDoi)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.getByArxiv)).toHaveBeenCalledTimes(0);
  });

  function stubZoteroItem(extra: Record<string, unknown> = {}): void {
    const item = readFixtureJson<any>('zotero_item.min.json');
    Object.assign(item.data, extra);
    const children = readFixtureJson<any>('zotero_children.min.json');
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname === '/api/users/0/items/ITEM1234') {
        return new Response(JSON.stringify(item), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.pathname === '/api/users/0/items/ITEM1234/children') {
        return new Response(JSON.stringify(children), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    }) as any);
  }

  it.each([
    ['000', '208', 'doi'],
    ['000209', '209', 'inspire_recid'],
    ['0009007199254740993', '9007199254740993', 'inspire_recid'],
  ])('imports INSPIRE %s into both lookup routes without rounding or trusting zero', async (archiveLocation, recid, method) => {
    stubZoteroItem({ archive: 'INSPIRE', archiveLocation, extra: '', DOI: method === 'doi' ? '10.1000/xyz' : '' });
    if (method === 'doi') vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid, doi: '10.1000/xyz' } as any);
    const project_root = makeProjectRoot(dataDir);
    const result = await handleToolCall('hep_import_from_zotero', { project_root, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(result.isError).not.toBe(true);
    const { resolve } = JSON.parse(readProjectFile(project_root, 'z/zotero_map_v1.json')).items[0];
    expect(resolve).toMatchObject({ recid, method, verification: method === 'doi' ? 'matched' : 'local_only' });
    if (method === 'inspire_recid') expect(resolve).not.toHaveProperty('confidence');
    expect(api.getByDoi).toHaveBeenCalledTimes(method === 'doi' ? 1 : 0);
    for (const [mode, field] of [['get_paper', 'recid'], ['lookup_by_id', 'identifier']]) {
      vi.mocked(api.getPaperExplained).mockResolvedValueOnce({ recid } as any);
      const call = (id: string) => handleToolCall('inspire_literature', { mode, [field]: id });
      expect((await call('000')).isError).toBe(true);
      expect((await call('00' + resolve.recid)).isError).not.toBe(true);
      expect(api.getPaperExplained).toHaveBeenLastCalledWith(recid);
    }
    expect(api.getPaperExplained).toHaveBeenCalledTimes(2);
  });

  it('hep_import_from_zotero does not count an INSPIRE record without a recid as resolved', async () => {
    stubZoteroItem();
    vi.mocked(api.getByDoi).mockResolvedValueOnce({} as any);
    const projectRoot = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', { project_root: projectRoot, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).not.toBe(true);
    const payload = JSON.parse(res.content[0].text) as { summary: { resolved_recids: number } };
    expect(payload.summary.resolved_recids).toBe(0);
    const map = JSON.parse(readProjectFile(projectRoot, 'z/zotero_map_v1.json')) as any;
    expect(map.items[0].resolve).toBeNull();
  });

  it.each(['other-arxiv', 'other-recid', 'other-key', 'other-parent', 'incomplete-children'])(
    'checks the identity of each item even when both name the same DOI (%s)', async fault => {
      const project_root = makeProjectRoot(dataDir);
      vi.stubGlobal('fetch', vi.fn(async input => {
        const url = new URL(String(input));
        const second = url.pathname.includes('ITEM0002');
        if (url.pathname.endsWith('/children') && second && fault === 'incomplete-children') {
          return Response.json([], { headers: { 'Total-Results': '1' } });
        }
        if (url.pathname.endsWith('/children')) return json(second && fault === 'other-parent'
          ? [{ key: 'ATTACH01', data: { parentItem: 'OTHER000', itemType: 'attachment' } }] : []);
        const key = second && fault !== 'other-key' ? 'ITEM0002' : 'ITEM0001';
        const data = {
          DOI: '10.1000/sample',
          extra: second && fault === 'other-arxiv' ? 'arXiv:2202.00003' : 'arXiv:2202.00002',
          archive: 'INSPIRE', archiveLocation: second && fault === 'other-recid' ? '202' : '201',
        };
        return json({ key, data });
      }));
      vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid: '201', doi: '10.1000/sample', arxiv_id: '2202.00002' } as any);
      const result = await handleToolCall('hep_import_from_zotero', {
        project_root, output_dir: 'z', item_keys: ['ITEM0001', 'ITEM0002'], concurrency: 1,
      });
      expect(result.isError).toBe(true);
      expect(api.getByDoi).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(project_root, 'z/zotero_map_v1.json'))).toBe(false);
    },
  );

  it('does not resolve conflicting local identifiers before disambiguation', async () => {
    stubZoteroItem({ extra: 'DOI: 10.1000/elsewhere' });
    const project_root = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', { project_root, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).toBe(true);
    expect(api.getByDoi).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(project_root, 'z/zotero_map_v1.json'))).toBe(false);
  });

  it('keeps a DOI match distinct from a missing secondary arXiv check', async () => {
    stubZoteroItem();
    vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid: '208', doi: '10.1000/xyz' } as any);
    const project_root = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', { project_root, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).not.toBe(true);
    const { resolve } = JSON.parse(readProjectFile(project_root, 'z/zotero_map_v1.json')).items[0];
    expect(resolve).toEqual({ recid: '208', method: 'doi', verification: 'partial', unverified_identifiers: ['arxiv_id'] });
  });

  it('never maps an unrelated INSPIRE record returned for a Zotero DOI', async () => {
    stubZoteroItem();
    vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid: '999', doi: '10.1000/other' } as any);
    const projectRoot = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', { project_root: projectRoot, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.code).toBe('UPSTREAM_ERROR');
    expect(fs.existsSync(path.join(projectRoot, 'z', 'zotero_map_v1.json'))).toBe(false);
  });

  it('hep_import_from_zotero fails when INSPIRE returns something that is not a record', async () => {
    stubZoteroItem();
    vi.mocked(api.getByDoi).mockResolvedValueOnce(null as any);
    const projectRoot = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', { project_root: projectRoot, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.message).toMatch(/non-object response/);
  });

  it('hep_import_from_zotero fails on a malformed recid instead of writing it into the mapping', async () => {
    stubZoteroItem();
    vi.mocked(api.getByDoi).mockResolvedValueOnce({ recid: {} } as any);
    const projectRoot = makeProjectRoot(dataDir);
    const res = await handleToolCall('hep_import_from_zotero', { project_root: projectRoot, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.message).toMatch(/malformed recid/);
    expect(fs.existsSync(path.join(projectRoot, 'z', 'zotero_map_v1.json'))).toBe(false);
  });

  function aliasedProjectRoot(): { projectRoot: string; alias: string } {
    const projectRoot = makeProjectRoot(fs.realpathSync(dataDir));
    const alias = path.join(dataDir, 'project-alias');
    fs.symlinkSync(projectRoot, alias, 'dir');
    return { projectRoot, alias };
  }

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  it('hep_import_from_zotero waits for running items to settle after a failure, and nothing runs or is written after it returns', async () => {
    const item = readFixtureJson<any>('zotero_item.min.json');
    const children = readFixtureJson<any>('zotero_children.min.json');
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname.startsWith('/api/users/0/items/FAIL0001')) return new Response('boom', { status: 500 });
      if (u.pathname === '/api/users/0/items/SLOW0002') { await delay(80); return json({ ...item, key: 'SLOW0002' }); }
      if (u.pathname === '/api/users/0/items/SLOW0002/children') { await delay(80); return json(children); }
      return new Response('not found', { status: 404 });
    }) as any);
    vi.mocked(api.getByDoi).mockResolvedValue({ recid: '999', doi: '10.1000/xyz' } as any);
    const { projectRoot, alias } = aliasedProjectRoot();

    const res = await handleToolCall('hep_import_from_zotero', {
      project_root: alias, output_dir: 'z', item_keys: ['FAIL0001', 'SLOW0002'], concurrency: 2,
    });
    expect(res.isError).toBe(true);
    // The slow item had finished its INSPIRE lookup before the call returned.
    expect(vi.mocked(api.getByDoi)).toHaveBeenCalledTimes(1);
    await delay(150);
    expect(vi.mocked(api.getByDoi)).toHaveBeenCalledTimes(1);
    const out = path.join(projectRoot, 'z');
    const files = (fs.readdirSync(out, { recursive: true }) as string[]).filter(entry => fs.lstatSync(path.join(out, entry)).isFile());
    expect(files).toEqual([]);
  });

  it('hep_import_from_zotero starts no further item once one has failed', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname.startsWith('/api/users/0/items/FAIL0001')) return new Response('boom', { status: 500 });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);
    const { alias } = aliasedProjectRoot();

    const res = await handleToolCall('hep_import_from_zotero', {
      project_root: alias, output_dir: 'z', item_keys: ['FAIL0001', 'OTHR0002', 'OTHR0003'], concurrency: 1,
    });
    expect(res.isError).toBe(true);
    const requested = fetchStub.mock.calls.map(call => String(typeof call[0] === 'string' ? call[0] : call[0]?.url));
    expect(requested.some(url => url.includes('OTHR'))).toBe(false);
  });

  it('hep_import_from_zotero stops the queue as soon as one request fails, before its sibling request settles', async () => {
    const item = readFixtureJson<any>('zotero_item.min.json');
    const children = readFixtureJson<any>('zotero_children.min.json');
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const fetchStub = vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname === '/api/users/0/items/FAIL0001') return new Response('boom', { status: 500 });
      if (u.pathname === '/api/users/0/items/FAIL0001/children') { await delay(100); return json(children); }
      if (u.pathname === '/api/users/0/items/FAST0002') return json({ ...item, key: 'FAST0002' });
      if (u.pathname === '/api/users/0/items/FAST0002/children') return json(children);
      if (u.pathname.startsWith('/api/users/0/items/LATE0003')) return json(item);
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);
    vi.mocked(api.getByDoi).mockResolvedValue({ recid: '999', doi: '10.1000/xyz' } as any);
    const { alias } = aliasedProjectRoot();

    const res = await handleToolCall('hep_import_from_zotero', {
      project_root: alias, output_dir: 'z', item_keys: ['FAIL0001', 'FAST0002', 'LATE0003'], concurrency: 2,
    });
    expect(res.isError).toBe(true);
    const requested = fetchStub.mock.calls.map(call => String(typeof call[0] === 'string' ? call[0] : call[0]?.url));
    expect(requested.some(url => url.includes('LATE0003'))).toBe(false);
  });

  it('hep_import_from_zotero makes, records and indexes a DOI lookup shared by two items once', async () => {
    const item = readFixtureJson<any>('zotero_item.min.json');
    const children = readFixtureJson<any>('zotero_children.min.json');
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (/^\/api\/users\/0\/items\/(ITEM0001|ITEM0002)$/.test(u.pathname)) return json({ ...item, key: u.pathname.split('/').at(-1) });
      if (/^\/api\/users\/0\/items\/(ITEM0001|ITEM0002)\/children$/.test(u.pathname)) return json(children);
      return new Response('not found', { status: 404 });
    }) as any);
    vi.mocked(api.getByDoi).mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { recid: '999', doi: '10.1000/xyz' } as any;
    });
    const { projectRoot, alias } = aliasedProjectRoot();
    const res = await handleToolCall('hep_import_from_zotero', {
      project_root: alias, output_dir: 'z', item_keys: ['ITEM0001', 'ITEM0002'], concurrency: 2,
    });
    expect(res.isError).not.toBe(true);
    expect(vi.mocked(api.getByDoi)).toHaveBeenCalledTimes(1);
    const responses = fs.readdirSync(path.join(projectRoot, 'z', 'external_api')).filter(name => name.startsWith('external_api_response_'));
    expect(responses).toHaveLength(1);
    const index = JSON.parse(fs.readFileSync(path.join(projectRoot, 'z', 'external_api_calls_inspire_zotero_import_v1.json'), 'utf-8')) as { stats: { calls_total: number } };
    expect(index.stats.calls_total).toBe(1);
  });

  it('hep_import_from_zotero refuses a child entry without an item key instead of skipping it', async () => {
    const item = readFixtureJson<any>('zotero_item.min.json');
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname === '/api/users/0/items/ITEM1234') return json(item);
      if (u.pathname === '/api/users/0/items/ITEM1234/children') return json([{ data: { itemType: 'attachment', filename: 'paper.pdf' } }]);
      return new Response('not found', { status: 404 });
    }) as any);
    const { alias } = aliasedProjectRoot();
    const res = await handleToolCall('hep_import_from_zotero', { project_root: alias, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.message).toMatch(/entry 0 lacks an item key/);
  });

  it('hep_import_from_zotero refuses a collection listing that is not a list of items', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname === '/api/users/0/collections/COLL0001/items/top') return json({ unexpected: true });
      return new Response('not found', { status: 404 });
    }) as any);
    const { alias } = aliasedProjectRoot();
    const res = await handleToolCall('hep_import_from_zotero', { project_root: alias, output_dir: 'z', collection_key: 'COLL0001' });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.message).toMatch(/malformed collection listing/);
  });

  it('hep_import_from_zotero refuses a child-item listing that is not a list', async () => {
    const item = readFixtureJson<any>('zotero_item.min.json');
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const u = new URL(typeof input === 'string' ? input : input?.url);
      if (u.pathname === '/api/users/0/items/ITEM1234') return json(item);
      if (u.pathname === '/api/users/0/items/ITEM1234/children') return json({ unexpected: true });
      return new Response('not found', { status: 404 });
    }) as any);
    const { alias } = aliasedProjectRoot();
    const res = await handleToolCall('hep_import_from_zotero', { project_root: alias, output_dir: 'z', item_keys: ['ITEM1234'] });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.message).toMatch(/malformed child-item listing/);
  });

  it('zotero_local(list_collections) is available (aggregated from zotero-mcp)', async () => {
    const fetchStub = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input?.url;
      const u = new URL(url);
      if (u.pathname === '/api/users/0/collections') {
        return new Response(JSON.stringify([{ key: 'C1', data: { name: 'Test' } }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub as any);

    const res = await handleToolCall('zotero_local', { mode: 'list_collections', limit: 1, start: 0 });
    expect(res.isError).not.toBe(true);

    const payload = JSON.parse(res.content[0].text) as { meta: { status: number }; collections: unknown[] };
    expect(payload.meta.status).toBe(200);
    expect(Array.isArray(payload.collections)).toBe(true);
    expect(payload.collections).toHaveLength(1);
  });
});

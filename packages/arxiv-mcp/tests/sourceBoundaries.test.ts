import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleToolCall } from '../src/tools/dispatcher.js';

const arxiv_id = '2401.01234v1';
const plain = '\\input paper\n\\bye\n';
let root: string;
let body: Buffer;
let status: number;
let type: string;
let calls: string[];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'source-availability-')));
  vi.stubEnv('ARXIV_DATA_DIR', root);
  body = gzipSync(plain);
  status = 200;
  type = 'application/x-eprint';
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(init?.method ?? 'GET');
    if (url.includes('/pdf/')) return new Response(null, { status: 404 });
    if (status < 0) throw new Error('Synthetic transport failure');
    return new Response(init?.method === 'HEAD' ? null : body, { status, headers: { 'content-type': type } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const read = (extract: boolean) => handleToolCall('arxiv_paper_source', { arxiv_id, mode: 'content', extract });

describe('source body checks', () => {
  it.each([
    ['gzip header only', Buffer.from([0x1f, 0x8b, 8])],
    ['truncated gzip trailer', gzipSync(plain).subarray(0, -2)],
    ['gzip of a service message', gzipSync('Service unavailable\n')],
    ['gzip of an empty document', gzipSync('')],
  ])('refuses %s with or without extraction', async (_name, bytes) => {
    body = bytes;
    for (const extract of [true, false]) {
      expect((await read(extract)).isError).toBe(true);
      const dir = path.join(root, 'arxiv-' + arxiv_id);
      expect(fs.readdirSync(dir)).toEqual(['snapshots']);
      expect(fs.readdirSync(path.join(dir, 'snapshots'))).toEqual([]);
    }
  });

  it.each([plain, '\\def\\sample{A}\n\\sample\\bye', '$a+b$'])('accepts plain TeX without a document class', async source => {
    body = gzipSync(source);
    for (const extract of [false, true]) {
      const hit = await read(extract);
      expect(hit.structuredContent?.content).toMatchObject({ success: true, source_type: extract ? 'latex' : 'archive' });
      const cached = await read(extract);
      expect(cached.structuredContent?.content).toMatchObject({ cache_hit: true });
    }
    expect(calls).toEqual(['HEAD', 'GET', 'HEAD', 'GET']);
  });

  it.each([true, false])('separates an extensionless root from a chapter and refuses two roots (%s)', async ambiguous => {
    const document = '\\documentclass{article}\\begin{document}Text\\end{document}';
    fs.writeFileSync(path.join(root, 'article'), document);
    fs.writeFileSync(path.join(root, 'chapter.tex'), ambiguous ? document : '\\section{Results}');
    const file = path.join(root, 'sample.tar.gz');
    tar.c({ cwd: root, file, sync: true, gzip: true }, ['article', 'chapter.tex']);
    body = fs.readFileSync(file);
    const result = await read(true);
    if (ambiguous) expect(result.isError).toBe(true);
    else expect(result.structuredContent?.content).toMatchObject({ main_tex: expect.stringMatching(/\/article$/) });
    const archive = await read(false);
    expect(archive.structuredContent?.provenance).toMatchObject({ retrieval_level: 'archive', source_available: null });
  });

  it('checks a gzip tar archive without publishing extracted files', async () => {
    fs.writeFileSync(path.join(root, 'paper.tex'), plain);
    const file = path.join(root, 'sample.tar.gz');
    tar.c({ cwd: root, file, sync: true, gzip: true }, ['paper.tex']);
    body = fs.readFileSync(file);
    const result = await read(false);
    const payload = result.structuredContent?.content as { file_path: string };
    expect(fs.readFileSync(payload.file_path)).toEqual(body);
    expect(fs.readdirSync(path.dirname(payload.file_path)).sort()).toEqual(['manifest.json', 'source.tar.gz']);
  });
});

describe('HEAD errors and source availability', () => {
  it.each([[429, 'RATE_LIMIT'], [503, 'UPSTREAM_ERROR'], [204, 'UPSTREAM_ERROR'], [-1, 'UPSTREAM_ERROR']] as const)(
    'distinguishes %s from a missing source without downloading a fallback', async (value, code) => {
      status = value;
      for (const mode of ['auto', 'urls', 'content']) {
        const result = await handleToolCall('arxiv_paper_source', { arxiv_id, mode, check_availability: true });
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text).error.code).toBe(code);
      }
      expect(calls).toEqual(['HEAD', 'HEAD', 'HEAD']);
    },
  );

  it.each([[200, true], [404, false], [410, false]] as const)('reports a conclusive HEAD %s', async (value, available) => {
    status = value;
    const result = await handleToolCall('arxiv_paper_source', { arxiv_id, mode: 'auto' });
    expect(result.structuredContent?.urls).toMatchObject({ source_available: available });
    expect(calls).toEqual(['HEAD']);
  });

  it('does not infer availability from a 200 of unknown type', async () => {
    type = 'application/octet-stream';
    const result = await handleToolCall('arxiv_paper_source', { arxiv_id, mode: 'auto' });
    expect(result.structuredContent?.urls).toMatchObject({ source_available: null });
  });

  it('rejects a filename for a different paper even without a revision in the filename', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, {
      headers: { 'content-type': type, 'content-disposition': 'attachment; filename="2401.01235.tar.gz"' },
    }));
    const result = await handleToolCall('arxiv_paper_source', { arxiv_id, mode: 'auto' });
    expect(result.isError).toBe(true);
  });

  it('does not report the existence of an HTML error page as a source hit', async () => {
    type = 'text/html';
    const result = await handleToolCall('arxiv_paper_source', { arxiv_id, mode: 'auto' });
    expect(JSON.parse(result.content[0].text).error.code).toBe('UPSTREAM_ERROR');
  });
});

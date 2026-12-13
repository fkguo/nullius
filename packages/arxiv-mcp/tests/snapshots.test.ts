import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessPaperSource, getPaperContent, readVerifiedSourceFiles } from '../src/tooling.js';
import { handleToolCall } from '../src/tools/dispatcher.js';

const identifier = '2401.01234v1';
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const source = (value: string) => '\\documentclass{article}\\begin{document}' + value + '\\end{document}';

// Construct a tiny, complete one-page PDF including its cross-reference table.
function onePage(): Buffer {
  const stream = '0 0 20 20 re f\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources <<>> /Contents 4 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  ];
  let bytes = '%PDF-1.4\n';
  let table = 'xref\n0 5\n0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    table += String(bytes.length).padStart(10, '0') + ' 00000 n \n';
    bytes += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  });
  return Buffer.from(bytes + table + 'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' + bytes.length + '\n%%EOF\n');
}

let base: string;
let cache: string;
let requests: string[];
let revision: string | undefined;
let content: Buffer | undefined;
let pdf: Buffer;
let missingSource: boolean;

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'source-snapshot-')));
  cache = path.join(base, 'arxiv-' + identifier);
  requests = [];
  revision = undefined;
  content = undefined;
  pdf = onePage();
  missingSource = false;
  vi.stubEnv('ARXIV_DATA_DIR', base);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push((init?.method ?? 'GET') + ' ' + url);
    if (url.includes('/pdf/')) return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
    if (missingSource) return new Response(null, { status: 404 });
    const headers = new Headers({ 'content-type': 'application/x-eprint' });
    if (revision) headers.set('content-location', '/e-print/' + revision);
    return new Response(init?.method === 'HEAD' ? null : content ?? gzipSync(source(url)), { headers });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

function multiFile(label: string): Buffer {
  const dir = fs.mkdtempSync(path.join(base, 'bundle-'));
  fs.mkdirSync(path.join(dir, 'parts'));
  fs.writeFileSync(path.join(dir, 'main.tex'), source('\\input{parts/child}\\bibliography{list}'));
  fs.writeFileSync(path.join(dir, 'parts/child.tex'), label);
  fs.writeFileSync(path.join(dir, 'list.bib'), '@article{a,title={' + label + '}}');
  fs.writeFileSync(path.join(dir, 'main.bbl'), '\\bibitem{a}' + label);
  fs.writeFileSync(path.join(dir, 'style.sty'), '% style');
  fs.writeFileSync(path.join(dir, 'old.tex'), Buffer.from('café', 'latin1'));
  fs.writeFileSync(path.join(dir, 'unicode.tex'), 'Ω ≠ π');
  fs.writeFileSync(path.join(dir, 'no-extension'), '\\textbf{text}');
  fs.writeFileSync(path.join(dir, 'figure.png'), Buffer.from([0, 1, 2]));
  const file = path.join(dir, 'archive');
  tar.c({ cwd: dir, file, sync: true, gzip: true }, fs.readdirSync(dir));
  return fs.readFileSync(file);
}

describe('arXiv revision and format cache', () => {
  it.each([['v1', 'v2'], ['v2', 'v1']])('separates %s followed by %s on cold and warm paths', async (first, second) => {
    for (const suffix of [first, second, first, second]) {
      const id = 'hep-ph/9501234' + suffix;
      const result = await accessPaperSource({ identifier: id, mode: 'content' });
      const c = result.content!;
      expect(c.arxiv_id).toBe(id);
      expect(c.resolved_arxiv_id).toBeNull();
      expect(fs.readFileSync(c.main_tex!, 'utf8')).toBe(source('https://arxiv.org/e-print/' + id));
      expect(result.provenance.downloaded).toBe(!c.cache_hit);
      expect(sha(c.manifest_path!)).toBe(c.manifest_sha256);
      expect(sha(path.join(path.dirname(c.manifest_path!), 'source.tar.gz'))).toBe(c.sha256);
    }
    expect(requests).toEqual([first, second].flatMap(suffix => ['HEAD', 'GET'].map(method =>
      method + ' https://arxiv.org/e-print/hep-ph/9501234' + suffix)));
  });

  it('records a revision supplied by the response and rejects contradictory evidence', async () => {
    revision = '2401.01234v2';
    const unpinned = await getPaperContent({ identifier: '2401.01234' });
    expect(unpinned).toMatchObject({ arxiv_id: '2401.01234', resolved_arxiv_id: revision });
    await expect(getPaperContent({ identifier })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    expect(fs.existsSync(path.join(cache, 'latex.sha256'))).toBe(false);
  });

  it('never redirects a pinned revision to a newer revision, even on the same host', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/e-print/2401.01234v2' } }));
    await expect(getPaperContent({ identifier })).rejects.toThrow(/revision/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not replace an unavailable v1 with the available latest copy', async () => {
    const bare = await getPaperContent({ identifier: '2401.01234' });
    expect(bare.success).toBe(true);
    requests = [];
    missingSource = true;
    pdf = Buffer.alloc(0);
    const unavailable = await getPaperContent({ identifier });
    expect(unavailable.success).toBe(false);
    expect(requests).toEqual(['HEAD https://arxiv.org/e-print/' + identifier, 'GET https://arxiv.org/pdf/' + identifier]);
  });

  it.each([['latex', 'pdf'], ['pdf', 'latex']] as const)('honours %s, then %s, then both warm', async (first, second) => {
    for (const [i, prefer] of [first, second, first, second].entries()) {
      const c = await getPaperContent({ identifier, prefer });
      expect(c).toMatchObject({ success: true, source_type: prefer, downloaded: i < 2, cache_hit: i >= 2 });
      if (prefer === 'pdf') expect(sha(c.file_path)).toBe(c.sha256);
    }
    expect(requests.filter(r => r.startsWith('GET'))).toHaveLength(2);
    const archive = await getPaperContent({ identifier, prefer: 'latex', extract: false });
    expect(archive).toMatchObject({ success: true, source_type: 'archive', downloaded: true });
    expect(archive.main_tex).toBeUndefined();
    expect(sha(archive.file_path)).toBe(archive.sha256);
    await expect(getPaperContent({ identifier, extract: false })).resolves.toMatchObject({ cache_hit: true });
    await expect(getPaperContent({ identifier, extract: true })).resolves.toMatchObject({ cache_hit: true, main_tex: expect.any(String) });
    expect(requests.filter(r => r.startsWith('GET'))).toHaveLength(3);
  });

  it('does not accept HTML returned in place of an archive or inside a single gzip response', async () => {
    pdf = Buffer.alloc(0);
    content = Buffer.from('<html>not an archive</html>');
    await expect(getPaperContent({ identifier, extract: false })).resolves.toMatchObject({ success: false });
    content = gzipSync(content);
    await expect(getPaperContent({ identifier })).resolves.toMatchObject({ success: false });
    expect(fs.readdirSync(path.join(cache, 'snapshots'))).toEqual([]);
  });

  it('reports the reason for a PDF fallback even on a PDF cache hit', async () => {
    missingSource = true;
    const first = await getPaperContent({ identifier });
    const repeated = await getPaperContent({ identifier });
    expect(first).toMatchObject({ source_type: 'pdf', downloaded: true, fallback_reason: expect.stringContaining('LaTeX') });
    expect(repeated).toMatchObject({ source_type: 'pdf', cache_hit: true, fallback_reason: first.fallback_reason });
    expect(requests.filter(r => r.includes('/pdf/'))).toHaveLength(1);
    missingSource = false;
    await expect(getPaperContent({ identifier })).resolves.toMatchObject({ source_type: 'latex', downloaded: true });
  });
});

describe('PDF publication and reuse', () => {
  it.each([
    ['HTML', Buffer.from('<html>denied</html>')],
    ['empty', Buffer.alloc(0)],
    ['header', Buffer.from('%PDF-1.5\n')],
    ['truncated', onePage().subarray(0, -10)],
    ['forged markers', Buffer.from('%PDF-1.5\nnot a page\n%%EOF\n')],
  ])('rejects %s even with HTTP 200 and PDF MIME type', async (_name, bytes) => {
    pdf = bytes;
    const result = await handleToolCall('arxiv_paper_source', { arxiv_id: identifier, mode: 'content', prefer: 'pdf' });
    expect(result.isError).toBe(true);
    expect(fs.existsSync(path.join(cache, 'pdf.sha256'))).toBe(false);
    expect(fs.readdirSync(path.join(cache, 'snapshots'))).toEqual([]);
  });

  it('checks parser availability on cold and warm paths and refuses damaged bytes', async () => {
    const saved = await getPaperContent({ identifier, prefer: 'pdf' });
    expect(saved.success).toBe(true);
    vi.stubEnv('PATH', base);
    for (const refresh of [false, true]) {
      const result = await getPaperContent({ identifier, prefer: 'pdf', refresh });
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('unverified') });
    }
    vi.unstubAllEnvs();
    fs.writeFileSync(saved.file_path, '<html>cached</html>');
    await expect(getPaperContent({ identifier, prefer: 'pdf', output_dir: base })).resolves.toMatchObject({
      success: false, error: expect.stringContaining('digest'),
    });
    expect(requests).toHaveLength(2);
  });
});

describe('verified source bytes and project boundaries', () => {
  it('preserves earlier bytes on refresh, supports explicit pins and reads nested sources without another fetch', async () => {
    content = multiFile('first');
    const first = await getPaperContent({ identifier });
    content = multiFile('later');
    const old = await getPaperContent({ identifier });
    expect(old.manifest_sha256).toBe(first.manifest_sha256);
    const refreshed = await getPaperContent({ identifier, refresh: true });
    expect(refreshed.manifest_sha256).not.toBe(first.manifest_sha256);
    const pin = { identifier, manifest_sha256: first.manifest_sha256 };
    const earlier = await getPaperContent(pin);
    const files = readVerifiedSourceFiles(earlier);
    expect(files.get(path.join(first.file_path, 'parts/child.tex'))).toBe('first');
    expect(files.get(path.join(first.file_path, 'list.bib'))).toContain('first');
    expect(files.get(path.join(first.file_path, 'main.bbl'))).toContain('first');
    expect(files.has(path.join(first.file_path, 'style.sty'))).toBe(true);
    expect(files.get(path.join(first.file_path, 'old.tex'))).toBe('café');
    expect(files.get(path.join(first.file_path, 'unicode.tex'))).toBe('Ω ≠ π');
    expect(files.has(path.join(first.file_path, 'no-extension'))).toBe(true);
    expect(files.has(path.join(first.file_path, 'figure.png'))).toBe(false);
    expect(readVerifiedSourceFiles(refreshed).get(path.join(refreshed.file_path, 'parts/child.tex'))).toBe('later');
    await expect(getPaperContent({ ...pin, refresh: true })).resolves.toMatchObject({ success: false });
    await expect(getPaperContent({ ...pin, manifest_sha256: '0'.repeat(64) })).resolves.toMatchObject({ success: false });
    await expect(getPaperContent({ ...pin, prefer: 'pdf' })).resolves.toMatchObject({ success: false });
    expect(requests).toHaveLength(4);
  });

  it.each(['main.tex', 'parts/child.tex', 'list.bib', 'main.bbl', 'figure.png', 'unlisted.tex', '../manifest.json', '../source.tar.gz'])(
    'fails closed on a change to %s', async file => {
      content = multiFile('original');
      const selected = await getPaperContent({ identifier });
      fs.appendFileSync(path.join(selected.file_path, file), 'changed');
      expect(() => readVerifiedSourceFiles(selected)).toThrow(/digest|inventory/);
      await expect(getPaperContent({ identifier })).resolves.toMatchObject({ success: false });
      await expect(getPaperContent({ identifier, manifest_sha256: selected.manifest_sha256 })).resolves.toMatchObject({ success: false });
      expect(requests).toHaveLength(2);
    },
  );

  it('rejects symbolic links at the paper directory and in the selected tree', async () => {
    const other = path.join(base, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(other, cache);
    await expect(getPaperContent({ identifier })).rejects.toMatchObject({ code: 'UNSAFE_FS' });
    expect(requests).toHaveLength(0);
    fs.unlinkSync(cache);
    const selected = await getPaperContent({ identifier });
    fs.symlinkSync(other, path.join(selected.file_path, 'linked'));
    expect(() => readVerifiedSourceFiles(selected)).toThrow(/Unsafe/);
    expect(fs.readdirSync(other)).toEqual([]);
  });

  it('checks the stage again before writing a download after a network wait', async () => {
    const other = path.join(base, 'other');
    fs.mkdirSync(other);
    vi.stubGlobal('fetch', vi.fn(async () => {
      const parent = path.join(cache, 'snapshots');
      const stage = path.join(parent, fs.readdirSync(parent).find(name => name.startsWith('.download-'))!);
      fs.renameSync(stage, path.join(base, 'moved'));
      fs.symlinkSync(other, stage);
      return new Response(pdf);
    }));
    await expect(getPaperContent({ identifier, prefer: 'pdf' })).rejects.toMatchObject({ code: 'UNSAFE_FS' });
    expect(fs.readdirSync(other)).toEqual([]);
  });

  it('reuses an identical concurrent snapshot and refuses to overwrite a damaged copy', async () => {
    const [first, second] = await Promise.all([getPaperContent({ identifier }), getPaperContent({ identifier })]);
    expect(first.success && second.success).toBe(true);
    expect(first.manifest_path).toBe(second.manifest_path);
    expect(fs.readdirSync(path.join(cache, 'snapshots'))).toEqual([first.manifest_sha256]);
    fs.writeFileSync(first.main_tex!, 'changed');
    await expect(getPaperContent({ identifier, refresh: true })).rejects.toMatchObject({ code: 'UNSAFE_FS' });
    expect(fs.readFileSync(first.main_tex!, 'utf8')).toBe('changed');
    expect(requests.filter(url => url.includes('/pdf/'))).toHaveLength(0);
  });

  it('keeps concurrent same-ID downloads in separate roots even with different bytes', async () => {
    const roots = ['a', 'b'].map(label => path.join(base, label));
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => new Response(
      init?.method === 'HEAD' ? null : gzipSync(source('paper ' + ++n)),
      { headers: { 'content-type': 'application/x-eprint' } },
    )));
    const [a, b] = await Promise.all(roots.map(output_dir => getPaperContent({ identifier, output_dir })));
    expect(a.main_tex).toContain(roots[0]);
    expect(b.main_tex).toContain(roots[1]);
    expect(sha(a.main_tex!)).not.toBe(sha(b.main_tex!));
    expect((await getPaperContent({ identifier, output_dir: roots[0] })).main_tex).toBe(a.main_tex);
    expect(n).toBe(2);
  });
});

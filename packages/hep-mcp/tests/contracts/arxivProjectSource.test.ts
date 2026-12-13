import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTools, handleToolCall } from '../../src/tools/index.js';
import { isStateTouchingHepMcp } from '../../src/tools/state-touch-classification.js';
import { writeDirectoryMarker } from '../../src/data/markers.js';

let root: string;
let requests: string[];
let edition: string;
const identifier = 'hep-ph/9501234v1';
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const project = (name: string) => {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.nullius'), { recursive: true });
  return dir;
};

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paper-project-')));
  vi.stubEnv('ARXIV_DATA_DIR', path.join(root, 'separate-service'));
  vi.stubEnv('HEP_DATA_DIR', path.join(root, 'scratch'));
  requests = [];
  edition = 'Original';
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = { 'content-type': 'application/x-eprint-tar' };
    if (!url.includes('/e-print/')) throw new Error('unexpected request: ' + url);
    if (init?.method === 'HEAD') return new Response(null, { headers });
    const value = edition;
    requests.push(url);
    const dir = fs.mkdtempSync(path.join(root, 'payload-'));
    fs.writeFileSync(path.join(dir, 'main.tex'), String.raw`\documentclass{article}
% request ${requests.length}
\title{Fixed input}
\begin{document}
\input{numbers}
\cite{table}
\bibliography{sources}
\end{document}
`);
    fs.writeFileSync(path.join(dir, 'numbers.tex'), String.raw`\section{${value}}
\begin{equation}y=${value === 'Original' ? 13 : 17}\end{equation}`);
    fs.writeFileSync(path.join(dir, 'sources.bib'), '@article{table, title={' + value + ' input table}, year={2020}}');
    if (url.endsWith('2302.00003v1')) {
      fs.writeFileSync(path.join(dir, 'numbers.tex'), 'Input from Table 1 of Ref. A.');
      fs.writeFileSync(path.join(dir, 'sources.bib'), '@article{table,author={Group},title={A},eprint={2201.00001v1}}');
    }
    if (url.includes('2201.00001v')) {
      fs.writeFileSync(path.join(dir, 'numbers.tex'),
        '\\begin{table}\\caption{Input in units U}\\begin{tabular}{lr}Case & Value \\\\ Original & '
        + (url.endsWith('v1') ? '13' : '17') + ' \\\\ \\end{tabular}\\end{table}');
    }
    const file = path.join(dir, 'source.tar.gz');
    tar.c({ cwd: dir, gzip: true, file, sync: true }, ['main.tex', 'numbers.tex', 'sources.bib']);
    return new Response(fs.readFileSync(file), { headers });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function call(tool: string, args: Record<string, unknown>) {
  const result = await handleToolCall(tool, args, 'full');
  const text = result.content[0]?.text ?? '';
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}
const source = (dir: string, id = identifier, extra = {}) =>
  call('arxiv_paper_source', { arxiv_id: id, project_root: dir, mode: 'content', prefer: 'latex', ...extra });
const parse = (dir: string, pin?: string, extra = {}) =>
  call('inspire_parse_latex', { project_root: dir, output_dir: 'reading', identifier, components: ['equations', 'bibliography'],
    options: { include_key_equations: false }, ...(pin ? { manifest_sha256: pin } : {}), ...extra });

describe('source selection across the composite transport', () => {
  it('admits a revision in both catalogs and requires an anchor for project downloads or bibliography reads', () => {
    for (const mode of ['standard', 'full'] as const) {
      for (const name of ['arxiv_paper_source', 'inspire_parse_latex']) {
        const schema = getTools(mode).find(t => t.name === name)!.inputSchema;
        expect(schema.properties).toHaveProperty('manifest_sha256');
      }
    }
    for (const name of ['arxiv_paper_source', 'inspire_validate_bibliography']) {
      expect(isStateTouchingHepMcp(name, { project_root: root, mode: 'content' })).toBe(true);
      expect(isStateTouchingHepMcp(name, {})).toBe(false);
    }
  });

  it('keeps concurrent same-id downloads in their respective projects and revisions separate', async () => {
    const a = project('a'), b = project('b');
    const [first, second] = await Promise.all([source(a), source(b)]);
    for (const [dir, value] of [[a, first], [b, second]] as const) {
      expect(value.content.main_tex).toContain(path.join(dir, 'artifacts/hep-mcp/downloads/'));
      expect(value.content.arxiv_id).toBe(identifier);
      expect(value.content.manifest_sha256).toBe(digest(value.content.manifest_path));
    }
    expect(digest(first.content.main_tex)).not.toBe(digest(second.content.main_tex));
    const before = digest(first.content.main_tex);
    edition = 'Later';
    const later = await source(a, 'hep-ph/9501234v2');
    expect(later.content.main_tex).not.toBe(first.content.main_tex);
    expect(digest(first.content.main_tex)).toBe(before);
    expect(requests.filter(url => url.endsWith(identifier))).toHaveLength(2);
    expect(requests.at(-1)).toMatch(/9501234v2$/);
    expect(process.env.ARXIV_DATA_DIR).toBe(path.join(root, 'separate-service'));
    expect(fs.existsSync(path.join(root, 'separate-service/arxiv-hep-ph-9501234'))).toBe(false);
  });

  it('checks the same selected bytes through parsing and bibliography, including after explicit refresh', async () => {
    const a = project('a');
    const first = (await call('inspire_paper_source', { identifier, project_root: a, mode: 'content' })).content;
    const pin = first.manifest_sha256;
    const bib = () => call('inspire_validate_bibliography', {
      identifier, scope: 'all', project_root: a, manifest_sha256: pin, validate_against_inspire: false,
    });
    edition = 'Later';
    const initial = await parse(a);
    const artifact = (name: string) => JSON.parse(fs.readFileSync(path.join(a, name), 'utf8')).result;
    expect(artifact(initial.path).equations[0].latex).toContain('13');
    expect(initial.summary.metadata.manifest_sha256).toBe(pin);
    expect((await bib()).manifest_sha256).toBe(pin);
    expect(requests).toHaveLength(1);
    const refreshed = (await source(a, identifier, { refresh: true })).content;
    expect(refreshed.manifest_sha256).not.toBe(pin);
    const later = await parse(a);
    expect(later.path).not.toBe(initial.path);
    expect(artifact(later.path).equations[0].latex).toContain('17');
    expect(artifact(initial.path).equations[0].latex).toContain('13');
    const earlier = await parse(a, pin, { output_dir: 'again' });
    expect(artifact(earlier.path).metadata.manifest_sha256).toBe(pin);
    expect((await bib()).manifest_sha256).toBe(pin);
    expect(requests).toHaveLength(2);
    const sibling = path.join(path.dirname(first.main_tex), 'numbers.tex');
    fs.appendFileSync(sibling, '\nchanged');
    await expect(parse(a, pin, { output_dir: 'tampered' })).rejects.toThrow(/source|manifest|digest|hash/i);
    await expect(bib()).rejects.toThrow(/source|manifest|digest|hash/i);
    expect(requests).toHaveLength(2);
  });

  it('binds a non-default source directory to the project and keeps it separate from parse outputs', async () => {
    const a = project('custom');
    const source_output_dir = 'reading-room';
    const result = await call('inspire_paper_source', {
      identifier, project_root: a, mode: 'content', options: { output_dir: source_output_dir },
    });
    const pin = result.content.manifest_sha256;
    expect(result.content.main_tex).toContain(path.join(a, 'artifacts/hep-mcp/reading-room/'));
    await expect(parse(a, pin)).rejects.toThrow();
    const parsed = await parse(a, pin, { source_output_dir });
    expect(parsed.summary.metadata.manifest_sha256).toBe(pin);
    expect(parsed.summary.metadata.unresolved_includes).toEqual([]);
    const audit = await call('inspire_validate_bibliography', {
      identifier, project_root: a, source_output_dir, manifest_sha256: pin, scope: 'all',
    });
    expect(audit.source_file).toEqual(result.content.main_tex);
    expect(audit.bibliography_sources.database.count).toBe(1);
    expect(audit.bibliography_sources.printed.count).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('keeps the cited input table addressable when a later revision is already available', async () => {
    const a = project('cited');
    const later = (await source(a, '2201.00001v2')).content;
    const target = (await source(a, '2302.00003v1')).content;
    expect(fs.readFileSync(path.join(target.file_path, 'numbers.tex'), 'utf8')).not.toMatch(/13|17/);
    const refs = await call('inspire_validate_bibliography', {
      project_root: a, scope: 'all', identifier: target.arxiv_id, manifest_sha256: target.manifest_sha256,
    });
    const bib = fs.readFileSync(refs.bibliography_sources.database.files[0], 'utf8');
    const original = (await source(a, bib.match(/eprint=\{([^}]+)\}/)![1])).content;
    expect(original.arxiv_id).toBe('2201.00001v1');
    for (const [paper, value] of [[original, '13'], [later, '17']] as const) {
      const summary = await parse(a, paper.manifest_sha256, { identifier: paper.arxiv_id, components: ['tables'] });
      const table = JSON.parse(fs.readFileSync(path.join(a, summary.path), 'utf8')).result.tables[0];
      expect(table.data.flat()).toContain(value);
      expect(fs.readFileSync(path.join(paper.file_path, 'numbers.tex'), 'utf8')).toContain('Original & ' + value);
      expect(summary.summary.metadata.manifest_sha256).toBe(paper.manifest_sha256);
    }
    expect(requests).toHaveLength(3);
  });

  it('does not publish through an escaping directory or silently refetch a missing pin', async () => {
    const a = project('a'), outside = project('outside');
    const downloads = path.join(a, 'artifacts/hep-mcp/downloads');
    fs.mkdirSync(downloads, { recursive: true });
    fs.symlinkSync(outside, path.join(downloads, 'arxiv-hep-ph-9501234v1'));
    await expect(source(a)).rejects.toThrow(/link|root|path|directory/i);
    await expect(parse(a, undefined, { source_output_dir: outside })).rejects.toThrow();
    await expect(parse(project('empty'), '0'.repeat(64))).rejects.toThrow();
    expect(requests).toHaveLength(0);
    expect(fs.readdirSync(outside)).toEqual(['.nullius']);
  });

  it('rejects a misplaced source pin or automatic deletion before making a request', async () => {
    const project_root = project('bad-pin');
    const pin = '0'.repeat(64);
    await expect(call('inspire_paper_source', { identifier, project_root, mode: 'content', manifest_sha256: pin })).rejects.toThrow();
    await expect(call('inspire_paper_source', { identifier, project_root, mode: 'content', options: { auto_cleanup: true } })).rejects.toThrow();
    await expect(call('inspire_validate_bibliography', { identifier, project_root, options: { manifest_sha256: pin } })).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  it('keeps snapshots even in a previously marked disposable directory', async () => {
    const a = project('a');
    const dir = path.join(a, 'artifacts/hep-mcp/downloads/arxiv-2401.01234');
    fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
    writeDirectoryMarker(dir, 'download_dir');
    const nested = dir + 'v1';
    const temporary = dir + 'v2';
    fs.mkdirSync(path.join(nested, 'custom', 'snapshots'), { recursive: true });
    fs.mkdirSync(temporary);
    for (const name of [nested, temporary]) writeDirectoryMarker(name, 'download_dir');
    await call('inspire_cleanup_downloads', { project_root: a, _confirm: true, arxiv_id: '2401.01234' });
    expect(fs.existsSync(temporary)).toBe(true);
    await call('inspire_cleanup_downloads', { project_root: a, _confirm: true });
    expect(fs.existsSync(nested)).toBe(true);
    expect(fs.existsSync(temporary)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'snapshots'))).toBe(true);
  });
});

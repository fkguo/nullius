import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { makeProjectRoot } from '../support/projectFiles.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getTools, handleToolCall } from '../../src/tools/index.js';
import { getDataDir, resolveHepDataRoot } from '../../src/data/dataDir.js';

function parsePayload(result: { content: Array<{ text: string }> }): any {
  return JSON.parse(result.content[0]!.text);
}

describe('project-aware HEP data root resolution', () => {
  let tmpRoot: string;
  let originalHepDataDir: string | undefined;
  let originalPdgDataDir: string | undefined;
  let originalDownloadDir: string | undefined;

  beforeEach(() => {
    // project_root is admitted in canonical form, so expected paths are built
    // from the canonical spelling of the temp directory.
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hep-project-root-')));
    originalHepDataDir = process.env.HEP_DATA_DIR;
    originalPdgDataDir = process.env.PDG_DATA_DIR;
    originalDownloadDir = process.env.HEP_DOWNLOAD_DIR;
    delete process.env.HEP_DATA_DIR;
    delete process.env.PDG_DATA_DIR;
    delete process.env.HEP_DOWNLOAD_DIR;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (originalHepDataDir !== undefined) process.env.HEP_DATA_DIR = originalHepDataDir;
    else delete process.env.HEP_DATA_DIR;
    if (originalPdgDataDir !== undefined) process.env.PDG_DATA_DIR = originalPdgDataDir;
    else delete process.env.PDG_DATA_DIR;
    if (originalDownloadDir !== undefined) process.env.HEP_DOWNLOAD_DIR = originalDownloadDir;
    else delete process.env.HEP_DOWNLOAD_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('prefers explicit nullius project_root over HEP_DATA_DIR for tool calls', async () => {
    const projectRoot = path.join(tmpRoot, 'project');
    const envDataRoot = path.join(tmpRoot, 'env-hep-data');
    fs.mkdirSync(path.join(projectRoot, '.nullius'), { recursive: true });
    process.env.HEP_DATA_DIR = envDataRoot;

    const result = await handleToolCall('hep_health', {
      project_root: projectRoot,
      check_inspire: false,
    });

    expect(result.isError).not.toBe(true);
    const payload = parsePayload(result);
    expect(payload.config.hep_data_dir).toMatchObject({
      path: path.join(projectRoot, 'artifacts', 'hep-mcp'),
      source: 'project_root',
      project_root: projectRoot,
      writable: true,
    });
    expect(payload.config.downloads_dir.writable).toBe(true);
    expect(payload.ok).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, 'artifacts'))).toBe(false);
    expect(payload.config.hep_data_dir.path).not.toBe(envDataRoot);
  });

  it('isolates full-mode content revisions and accurately describes Zotero metadata requests', async () => {
    const tools = getTools('full');
    const add = tools.find(tool => tool.name === 'zotero_add')!;
    expect(add.description).toMatch(/network/i);
    expect(add.description).not.toMatch(/local-only/i);
    const a = makeProjectRoot(tmpRoot, 'A');
    const b = makeProjectRoot(tmpRoot, 'B');
    let body = '%PDF-1.5 page A';
    vi.stubGlobal('fetch', async () => new Response(body, { headers: { 'Content-Type': 'application/pdf' } }));
    const load = async (project_root: string, out_dir?: string) => handleToolCall('openalex_content', {
      work_id: 'W707', project_root, out_dir, _confirm: true,
    }, 'full');
    const first = parsePayload(await load(a));
    expect(first.file_path).toContain(path.join(a, 'artifacts/hep-mcp/openalex/content'));
    expect(parsePayload(await load(a)).file_path).toBe(first.file_path);
    expect((await load(a, b)).isError).toBe(true);
    body = '%PDF-1.5 page B';
    const revision = parsePayload(await load(a));
    const other = parsePayload(await load(b));
    expect(revision.file_path).not.toBe(first.file_path);
    expect(other.file_path).toContain(path.join(b, 'artifacts/hep-mcp/openalex/content'));
    for (const file of [first, revision, other]) {
      expect(createHash('sha256').update(fs.readFileSync(file.file_path)).digest('hex')).toBe(file.sha256);
    }
  });

  it('scopes OpenAlex bulk exports to each project, preserving the digest and standalone configuration', async () => {
    const a = makeProjectRoot(tmpRoot, 'A');
    const b = makeProjectRoot(tmpRoot, 'B');
    const standalone = path.join(tmpRoot, 'standalone');
    vi.stubEnv('OPENALEX_DATA_DIR', standalone);
    let sequence = 0;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      meta: { count: 1, next_cursor: null },
      results: [{ id: 'https://openalex.org/W' + (++sequence), title: '新结果' }],
    })));
    const single = await handleToolCall('openalex_search', { project_root: a, query: 'x' });
    expect(single.isError, single.content[0].text).not.toBe(true);
    expect(parsePayload(single)).not.toHaveProperty('results_file');
    expect(fs.existsSync(path.join(a, 'artifacts'))).toBe(false);
    const saved = [];
    for (const [project_root, name, args] of [
      [a, 'openalex_search', { query: 'x' }],
      [b, 'openalex_citations', { work_id: 'W707' }],
      [a, 'openalex_filter', { entity: 'works', filter: 'is_oa:true' }],
    ] as const) {
      const result = await handleToolCall(name, { ...args, project_root, per_page: 1, max_results: 2 });
      expect(result.isError, result.content[0].text).not.toBe(true);
      const payload = parsePayload(result);
      expect(path.dirname(payload.results_file)).toBe(path.join(project_root, 'artifacts/hep-mcp/openalex/results'));
      saved.push({ ...payload, sequence });
    }
    expect(process.env.OPENALEX_DATA_DIR).toBe(standalone);
    expect(fs.existsSync(standalone)).toBe(false);
    for (const { results_file, results_sha256, sequence } of saved) {
      const bytes = fs.readFileSync(results_file);
      expect(JSON.parse(bytes.toString()).id).toBe('https://openalex.org/W' + sequence);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(results_sha256);
    }
    const c = makeProjectRoot(tmpRoot, 'C');
    fs.mkdirSync(path.join(c, 'artifacts/hep-mcp'), { recursive: true });
    fs.mkdirSync(standalone);
    fs.symlinkSync(standalone, path.join(c, 'artifacts/hep-mcp/openalex'));
    const escape = await handleToolCall('openalex_search', { project_root: c, query: 'x', per_page: 1, max_results: 2 });
    expect(escape.isError).toBe(true);
    expect(fs.readdirSync(standalone)).toEqual([]);
  });

  it('reports an existing file in place of the downloads directory as unwritable', async () => {
    const projectRoot = path.join(tmpRoot, 'project');
    const dataRoot = path.join(projectRoot, 'artifacts', 'hep-mcp');
    fs.mkdirSync(path.join(projectRoot, '.nullius'), { recursive: true });
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'downloads'), 'occupied');

    const result = await handleToolCall('hep_health', { project_root: projectRoot, check_inspire: false });
    const payload = parsePayload(result);
    expect(payload.config.hep_data_dir.writable).toBe(true);
    expect(payload.config.downloads_dir.writable).toBe(false);
    expect(payload.ok).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('reports directories below a read-only parent as unwritable', async () => {
    const projectRoot = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(projectRoot, '.nullius'), { recursive: true });
    fs.chmodSync(projectRoot, 0o555);
    try {
      const result = await handleToolCall('hep_health', { project_root: projectRoot, check_inspire: false });
      const payload = parsePayload(result);
      expect(payload.config.hep_data_dir.writable).toBe(false);
      expect(payload.config.downloads_dir.writable).toBe(false);
      expect(payload.ok).toBe(false);
      expect(fs.existsSync(path.join(projectRoot, 'artifacts'))).toBe(false);
    } finally {
      fs.chmodSync(projectRoot, 0o755);
    }
  });

  it('project_root also overrides static colocated directory env vars', async () => {
    const projectRoot = path.join(tmpRoot, 'project');
    fs.mkdirSync(path.join(projectRoot, '.nullius'), { recursive: true });
    process.env.HEP_DATA_DIR = path.join(tmpRoot, 'env-hep-data');
    process.env.HEP_DOWNLOAD_DIR = path.join(tmpRoot, 'env-downloads');
    process.env.PDG_DATA_DIR = path.join(tmpRoot, 'env-pdg');

    const result = await handleToolCall('hep_health', {
      project_root: projectRoot,
      check_inspire: false,
    });

    expect(result.isError).not.toBe(true);
    const payload = parsePayload(result);
    const hepRoot = path.join(projectRoot, 'artifacts', 'hep-mcp');
    expect(payload.config.hep_data_dir.path).toBe(hepRoot);
    expect(payload.config.hep_data_dir.source).toBe('project_root');
    expect(payload.config.downloads_dir.path).toBe(path.join(hepRoot, 'downloads'));
    expect(payload.config.pdg.data_dir).toBe(path.join(hepRoot, 'pdg'));
  });

  it('falls back to HEP_DATA_DIR when project_root is absent', async () => {
    const envDataRoot = path.join(tmpRoot, 'env-hep-data');
    process.env.HEP_DATA_DIR = envDataRoot;

    const result = await handleToolCall('hep_health', { check_inspire: false });

    expect(result.isError).not.toBe(true);
    const payload = parsePayload(result);
    expect(payload.config.hep_data_dir).toMatchObject({ path: envDataRoot, source: 'env' });
    expect(payload.config.hep_data_dir.project_root).toBeUndefined();
  });

  it('rejects non-absolute project_root values before resolving any data directory', async () => {
    const result = await handleToolCall('hep_health', {
      project_root: 'relative/project',
      check_inspire: false,
    });

    expect(result.isError).toBe(true);
    const payload = parsePayload(result);
    expect(payload.error.code).toBe('INVALID_PARAMS');
    expect(payload.error.message).toContain('project_root');
  });

  it('requires project_root to be an initialized nullius project', async () => {
    const projectRoot = path.join(tmpRoot, 'not-initialized');
    fs.mkdirSync(projectRoot, { recursive: true });

    const result = await handleToolCall('hep_health', {
      project_root: projectRoot,
      check_inspire: false,
    });

    expect(result.isError).toBe(true);
    const payload = parsePayload(result);
    expect(payload.error.code).toBe('INVALID_PARAMS');
    expect(payload.error.data.required_marker).toBe(path.join(projectRoot, '.nullius'));
  });

  it('uses scratch fallback when neither project_root nor HEP_DATA_DIR is set', () => {
    expect(resolveHepDataRoot().path).toBe(path.join(os.homedir(), '.nullius', 'hep-mcp'));
    expect(resolveHepDataRoot().source).toBe('scratch');
    expect(getDataDir()).toBe(path.join(os.homedir(), '.nullius', 'hep-mcp'));
  });

  it('advertises project_root as a common optional MCP tool input', () => {
    const healthTool = getTools('standard').find(tool => tool.name === 'hep_health');
    expect(healthTool?.inputSchema.properties?.project_root).toMatchObject({
      type: 'string',
    });
  });
});

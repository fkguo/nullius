import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTools, handleToolCall } from '../../src/tools/index.js';
import { isStateTouchingHepMcp } from '../../src/tools/state-touch-classification.js';

let box: string;
let requests: string[];
let edition: number;
let beforeDownload: (() => void) | undefined;
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function project(id: string) {
  const dir = path.join(box, id);
  fs.mkdirSync(path.join(dir, '.nullius'), { recursive: true });
  return dir;
}

beforeEach(() => {
  box = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hepdata-project-')));
  vi.stubEnv('HEPDATA_DATA_DIR', path.join(box, 'standalone'));
  vi.stubEnv('HEP_DATA_DIR', path.join(box, 'scratch'));
  requests = [];
  edition = 0;
  beforeDownload = undefined;
  vi.stubGlobal('fetch', async (input: unknown) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    if (url.hostname !== 'www.hepdata.net') throw Error('Unexpected request ' + url);
    if (url.pathname === '/record/42') return Response.json({ recid: 42, record: {}, data_tables: [{ id: 53 }] });
    if (url.pathname.startsWith('/download/submission/42/')) {
      beforeDownload?.();
      if (url.pathname.endsWith('/csv')) return new Response(new Uint8Array(gzipSync(String(++edition))));
      return Response.json({ edition: ++edition });
    }
    throw Error('Unexpected request ' + url);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(box, { recursive: true, force: true });
});

const download = (project_root?: string, format = 'json') =>
  handleToolCall('hepdata_download', { project_root, hepdata_id: 42, format, _confirm: true });

async function checkedDownload(projectRoot?: string, format?: string) {
  const res = await download(projectRoot, format);
  const text = res.content[0]!.text;
  expect(res.isError, text).not.toBe(true);
  const output = JSON.parse(text);
  const base = projectRoot ? path.join(projectRoot, 'artifacts/hep-mcp/hepdata') : path.join(box, 'standalone');
  expect(output.sha256).toBe(digest(output.file_path));
  expect(output.uri).toBe('hepdata://artifacts/submissions/42/' + output.sha256 + '/' + path.basename(output.file_path));
  expect(fs.realpathSync.native(output.file_path)).toBe(path.join(base, output.uri.slice('hepdata://'.length)));
  return output;
}

describe('HEPData through hep-mcp', () => {
  it('reflects project writes in the public schema and conditional state classification', () => {
    for (const mode of ['standard', 'full'] as const) {
      const schema = getTools(mode).find(t => t.name === 'hepdata_download')!.inputSchema;
      expect(schema.properties).toHaveProperty('project_root');
    }
    expect(isStateTouchingHepMcp('hepdata_download', { project_root: box })).toBe(true);
    expect(isStateTouchingHepMcp('hepdata_download', {})).toBe(false);
    expect(isStateTouchingHepMcp('hepdata_get_table', { project_root: box })).toBe(false);
  });

  it('rejects conflicting IDs and unconfirmed project writes before fetching', async () => {
    const root = project('a');
    const conflict = await handleToolCall('hepdata_search', { inspire_recid: 42, doi: '10.9999/other' });
    expect(JSON.parse(conflict.content[0]!.text).error.code).toBe('INVALID_PARAMS');
    const res = await handleToolCall('hepdata_download', { project_root: root, hepdata_id: 42 });
    expect(JSON.parse(res.content[0]!.text).error.code).toBe('CONFIRMATION_REQUIRED');
    expect(requests).toEqual([]);
    expect(fs.readdirSync(root)).toEqual(['.nullius']);
    expect(fs.existsSync(path.join(box, 'standalone'))).toBe(false);
  });

  it('isolates concurrent calls, same-project refreshes, repeats, formats and calls without a project', async () => {
    const a = project('a'), b = project('b');
    const [first, other] = await Promise.all([checkedDownload(a), checkedDownload(b)]);
    expect(first.sha256).not.toBe(other.sha256);
    expect(first.uri).not.toBe(other.uri);
    const refreshed = await checkedDownload(a);
    expect(refreshed.uri).not.toBe(first.uri);
    edition--;
    const repeat = await checkedDownload(a);
    expect(repeat).toEqual(refreshed);
    edition--;
    const csv = await checkedDownload(a, 'csv');
    expect(csv.sha256).not.toBe(refreshed.sha256);
    expect(csv.file_path).not.toBe(refreshed.file_path);
    expect(csv.uri).not.toBe(refreshed.uri);
    expect(process.env.HEPDATA_DATA_DIR).toBe(path.join(box, 'standalone'));
    expect(fs.existsSync(path.join(box, 'standalone'))).toBe(false);
    await checkedDownload();
    for (const result of [first, other, refreshed, csv]) {
      expect(digest(result.file_path)).toBe(result.sha256);
    }
  });

  it.each(['artifacts', 'artifacts/hep-mcp', 'artifacts/hep-mcp/hepdata', 'artifacts/hep-mcp/hepdata/artifacts/submissions'])(
    'refuses a link introduced during the request at %s', async relative => {
      const root = project('a');
      const outside = project('outside');
      beforeDownload = () => {
        const link = path.join(root, relative);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(outside, link);
      };
      const res = await download(root);
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0]!.text).error.code).toBe('UNSAFE_FS');
      expect(requests).toHaveLength(2);
      expect(fs.readdirSync(outside)).toEqual(['.nullius']);
      expect(fs.existsSync(path.join(box, 'standalone'))).toBe(false);
    },
  );
});

import { gzipSync } from 'node:zlib';
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import * as os from 'os';
import * as path from 'path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Mock the fetch layer (parallel lane owns rateLimiter/transport); the handler
// reaches HEPData only through `hepdataFetch`, so stubbing it lets us exercise
// the real download handler — getRecord + downloadSubmission + the on-disk
// per-format filename/URI mapping — without any network.
const { hepdataFetchMock } = vi.hoisted(() => ({
  hepdataFetchMock: vi.fn(),
}));

vi.mock('../src/api/rateLimiter.js', () => ({
  hepdataFetch: hepdataFetchMock,
}));

import { handleToolCall } from '../src/tools/index.js';
import { HEPDATA_DATA_DIR_ENV } from '../src/data/dataDir.js';

let dataDir: string;
let prevDataDir: string | undefined;

beforeAll(() => {
  prevDataDir = process.env[HEPDATA_DATA_DIR_ENV];
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hepdata-dl-test-'));
  process.env[HEPDATA_DATA_DIR_ENV] = dataDir;
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env[HEPDATA_DATA_DIR_ENV];
  else process.env[HEPDATA_DATA_DIR_ENV] = prevDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

afterEach(() => {
  hepdataFetchMock.mockReset();
});

/** Mock the record-metadata fetch (getRecord) the handler issues first. */
function recordResponse(hepdataId: number, tableCount: number): Response {
  return new Response(
    JSON.stringify({
      recid: hepdataId,
      record: {
        title: 'T',
        inspire_id: null,
        arxiv_id: null,
        doi: null,
        hepdata_doi: null,
        collaborations: [],
        abstract: '',
      },
      data_tables: Array.from({ length: tableCount }, (_, i) => ({
        id: i + 1,
        name: `Table ${i + 1}`,
        doi: null,
      })),
    }),
    { status: 200 },
  );
}

/** Mock the binary submission download (downloadSubmission). */
function submissionBytes(n: number, format = 'json'): Buffer {
  if (format === 'json') return Buffer.from('[]'.padEnd(n));
  if (format === 'original') return Buffer.from('UEsDBBQAAAAAABGkjF2rSMLkCQAAAAkAAAAKAAAAaW5wdXQueWFtbGRhdGE6IFtdClBLAQIUAxQAAAAAABGkjF2rSMLkCQAAAAkAAAAKAAAAAAAAAAAAAACAAQAAAABpbnB1dC55YW1sUEsFBgAAAAABAAEAOAAAADEAAAAAAA==', 'base64');
  return gzipSync(Buffer.alloc(n));
}

function submissionResponse(byteLength: number, format = 'json'): Response {
  return new Response(new Uint8Array(submissionBytes(byteLength, format)), { status: 200 });
}

async function runDownload(
  hepdataId: number,
  format: string | undefined,
  tableCount: number,
  byteLength: number,
): Promise<{ uri: string; file_path: string; sha256: string; size_bytes: number; tables_count: number }> {
  // First fetch = getRecord (JSON), second = downloadSubmission (bytes).
  hepdataFetchMock
    .mockResolvedValueOnce(recordResponse(hepdataId, tableCount))
    .mockResolvedValueOnce(submissionResponse(byteLength, format ?? 'original'));

  const args: Record<string, unknown> = { hepdata_id: hepdataId, _confirm: true };
  if (format !== undefined) args.format = format;

  const res = await handleToolCall('hepdata_download', args);
  expect(res.isError).toBeFalsy();
  const out = JSON.parse(res.content[0]!.text);
  const bytes = fs.readFileSync(out.file_path);
  expect(bytes).toEqual(submissionBytes(byteLength, format ?? 'original'));
  expect(out.content_verified).toBe(false);
  expect(out.sha256).toEqual(createHash('sha256').update(bytes).digest('hex'));
  expect(path.relative(dataDir, out.file_path)).toBe(out.uri.slice('hepdata://'.length));
  return out;
}

describe('hepdata_download handler — per-format filename / URI mapping', () => {
  it('original (default) -> hepdata_submission.zip', async () => {
    const out = await runDownload(123, undefined, 15, 48);
    expect(out.uri).toBe(`hepdata://artifacts/submissions/123/${out.sha256}/hepdata_submission.zip`);
    expect(out.file_path.endsWith(`${path.sep}hepdata_submission.zip`)).toBe(true);
    expect(out.file_path.startsWith(dataDir)).toBe(true);
    // The submission endpoint is reached with the resolved format.
    expect(hepdataFetchMock).toHaveBeenLastCalledWith('/download/submission/123/original');
    // Contract carries through the record table count and downloaded byte size.
    expect(out.tables_count).toBe(15);
    expect(out.size_bytes).toBe(submissionBytes(48, 'original').length);
    // File was actually written.
    expect(fs.existsSync(out.file_path)).toBe(true);
  });

  it('json -> hepdata_submission.json', async () => {
    const out = await runDownload(123, 'json', 3, 8);
    expect(out.uri).toBe(`hepdata://artifacts/submissions/123/${out.sha256}/hepdata_submission.json`);
    expect(out.file_path.endsWith(`${path.sep}hepdata_submission.json`)).toBe(true);
    expect(hepdataFetchMock).toHaveBeenLastCalledWith('/download/submission/123/json');
  });

  it('yoda.h5 -> hepdata_submission_yoda_h5.tar.gz (dot sanitized to underscore)', async () => {
    const out = await runDownload(123, 'yoda.h5', 3, 8);
    expect(out.uri).toBe(`hepdata://artifacts/submissions/123/${out.sha256}/hepdata_submission_yoda_h5.tar.gz`);
    expect(out.file_path.endsWith(`${path.sep}hepdata_submission_yoda_h5.tar.gz`)).toBe(true);
    expect(hepdataFetchMock).toHaveBeenLastCalledWith('/download/submission/123/yoda.h5');
  });

  it('science formats each map to a distinct hepdata_submission_<fmt>.tar.gz file (no collision)', async () => {
    const expected: Record<string, string> = {
      csv: 'hepdata_submission_csv.tar.gz',
      root: 'hepdata_submission_root.tar.gz',
      yaml: 'hepdata_submission_yaml.tar.gz',
      yoda: 'hepdata_submission_yoda.tar.gz',
      yoda1: 'hepdata_submission_yoda1.tar.gz',
    };
    const seen = new Set<string>();
    for (const [format, fileName] of Object.entries(expected)) {
      const out = await runDownload(456, format, 1, 4);
      expect(out.uri).toBe(`hepdata://artifacts/submissions/456/${out.sha256}/${fileName}`);
      expect(out.file_path.endsWith(`${path.sep}${fileName}`)).toBe(true);
      seen.add(out.file_path);
      hepdataFetchMock.mockReset();
    }
    // Every science format produced its own on-disk path.
    expect(seen.size).toBe(Object.keys(expected).length);
  });
});

describe('HEPData submission history and containment', () => {
  it.each([
    ['json', '<html>error</html>'], ['json', '{"error":"unavailable"}'], ['json', '{"recid":92}'],
    ['json', '{}'], ['original', 'PK\x03\x04'], ['original', ''], ['csv', 'invalid'], ['yaml', '<html>error</html>'],
  ])('refuses a successful HTTP response with unusable %s data', async (format, body) => {
    hepdataFetchMock.mockResolvedValueOnce(recordResponse(91, 1)).mockResolvedValueOnce(new Response(body));
    const res = await handleToolCall('hepdata_download', { hepdata_id: 91, format, _confirm: true });
    expect(res.isError).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'artifacts/submissions/91'))).toBe(false);
  });

  it('preserves historical names, reuses identical bytes and separates later revisions', async () => {
    const old = path.join(dataDir, 'artifacts/submissions/42/hepdata_submission.json');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, 'historical');
    const first = await runDownload(42, 'json', 1, 7);
    const inode = fs.statSync(first.file_path).ino;
    const repeat = await runDownload(42, 'json', 1, 7);
    expect(repeat.uri).toBe(first.uri);
    expect(fs.statSync(repeat.file_path).ino).toBe(inode);
    const updated = await runDownload(42, 'json', 1, 9);
    expect(updated.file_path).not.toBe(first.file_path);
    expect(updated.uri).not.toBe(first.uri);
    expect(fs.readFileSync(first.file_path)).toEqual(submissionBytes(7));
    expect(fs.readFileSync(old, 'utf8')).toBe('historical');
  });

  it('rejects a preexisting wrong file or symlink without replacing either', async () => {
    const download = async () => {
      hepdataFetchMock.mockResolvedValueOnce(recordResponse(51, 1)).mockResolvedValueOnce(submissionResponse(5));
      const res = await handleToolCall('hepdata_download', { hepdata_id: 51, format: 'json', _confirm: true });
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text).error.code).toBe('UNSAFE_FS');
    };
    const first = await runDownload(51, 'json', 1, 5);
    fs.writeFileSync(first.file_path, 'other');
    await download();
    expect(fs.readFileSync(first.file_path, 'utf8')).toBe('other');
    const original = first.file_path + '.existing';
    fs.renameSync(first.file_path, original);
    fs.writeFileSync(original, submissionBytes(5));
    fs.symlinkSync(original, first.file_path);
    await download();
    expect(fs.readlinkSync(first.file_path)).toBe(original);
    expect(fs.readFileSync(original)).toEqual(submissionBytes(5));
  });

  it('keeps standalone defaults, rejects missing confirmation and stops on a mismatched record', async () => {
    const dir = path.join(dataDir, 'standalone');
    vi.stubEnv('HEPDATA_DATA_DIR', undefined);
    vi.stubEnv('HEP_DATA_DIR', dir);
    try {
      const args = { hepdata_id: 57, format: 'json' };
      expect((await handleToolCall('hepdata_download', args)).isError).toBe(true);
      expect(hepdataFetchMock).not.toHaveBeenCalled();
      hepdataFetchMock.mockResolvedValueOnce(recordResponse(56, 1));
      expect((await handleToolCall('hepdata_download', { ...args, _confirm: true })).isError).toBe(true);
      expect(hepdataFetchMock).toHaveBeenCalledOnce();
      expect(fs.existsSync(dir)).toBe(false);
      hepdataFetchMock.mockResolvedValueOnce(recordResponse(57, 1)).mockResolvedValueOnce(submissionResponse(2));
      const res = await handleToolCall('hepdata_download', { ...args, _confirm: true });
      expect(JSON.parse(res.content[0].text).file_path).toMatch(path.join(dir, 'hepdata/artifacts/submissions/57/'));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

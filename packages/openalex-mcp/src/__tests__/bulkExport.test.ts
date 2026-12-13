import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api/rateLimiter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/rateLimiter.js')>()),
  openalexFetch: vi.fn(),
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, closeSync: vi.fn(actual.closeSync) };
});
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});
vi.mock('@nullius/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nullius/shared')>();
  return { ...actual, uniqueShortId: vi.fn(actual.uniqueShortId) };
});

import { randomBytes } from 'crypto';
import { _setAtomicWriteAuditHook, uniqueShortId } from '@nullius/shared';
import { handleSearch } from '../api/client.js';
import { openalexFetch } from '../api/rateLimiter.js';

const mockFetch = vi.mocked(openalexFetch);
const mockRandomBytes = vi.mocked(randomBytes);
const mockShortId = vi.mocked(uniqueShortId);
const mockClose = vi.mocked(fs.closeSync);
const { closeSync: actualCloseSync } = await vi.importActual<typeof import('fs')>('fs');
const ORIGINAL_OPENALEX_DATA_DIR = process.env.OPENALEX_DATA_DIR;
const FILE_ID = 'FIXEDID1';
const fixedHex = 'ab'.repeat(8);

function page(ids: string[], nextCursor: string | null): Response {
  return new Response(JSON.stringify({
    meta: { count: 4, page: 1, per_page: ids.length, next_cursor: nextCursor },
    results: ids.map((id) => ({ id: `https://openalex.org/${id}`, title: `Work ${id}` })),
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

// Two pages of two works each: the export runs in bulk mode and ends on the
// second page. `beforeLast` runs just before the second page is served.
function serveTwoPages(beforeLast?: () => void): void {
  mockFetch
    .mockImplementationOnce(async () => page(['W1', 'W2'], 'next'))
    .mockImplementationOnce(async () => {
      beforeLast?.();
      return page(['W3', 'W4'], null);
    });
}

// The next closeSync really closes its descriptor and then reports failure.
function failNextClose(): void {
  mockClose.mockImplementationOnce((fd: number) => {
    actualCloseSync(fd);
    throw Object.assign(new Error('injected close failure'), { code: 'EIO' });
  });
}

function exportAll() {
  return handleSearch({ query: 'bulk', per_page: 2, page: 1, max_results: 4 });
}

describe('bulk JSONL export staging', () => {
  let dataDir: string;
  let outside: string;
  let resultsDir: string;

  beforeEach(() => {
    // Real paths, so the data dir itself is not reached through an alias.
    dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'openalex-bulk-data-')));
    outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'openalex-bulk-outside-')));
    resultsDir = path.join(dataDir, 'results');
    process.env.OPENALEX_DATA_DIR = dataDir;
    mockFetch.mockReset();
    mockRandomBytes.mockReset(); // back to the real randomBytes
    mockShortId.mockReset(); // back to the real uniqueShortId
    mockClose.mockReset(); // back to the real closeSync
  });

  afterEach(() => {
    if (ORIGINAL_OPENALEX_DATA_DIR === undefined) delete process.env.OPENALEX_DATA_DIR;
    else process.env.OPENALEX_DATA_DIR = ORIGINAL_OPENALEX_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('does not write through a link left at the old fixed staging name', async () => {
    fs.mkdirSync(resultsDir);
    const victim = path.join(outside, 'victim.jsonl');
    fs.writeFileSync(victim, 'ORIGINAL');
    fs.symlinkSync(victim, path.join(resultsDir, `${FILE_ID}.jsonl.tmp`));
    mockShortId.mockImplementationOnce(() => FILE_ID);
    serveTwoPages();

    const result = await exportAll();

    expect(fs.readFileSync(victim, 'utf-8')).toBe('ORIGINAL');
    expect(result.results_file).toBe(path.join(resultsDir, `${FILE_ID}.jsonl`));
    expect(fs.lstatSync(result.results_file!).isFile()).toBe(true);
    expect(fs.readFileSync(result.results_file!, 'utf-8').trim().split('\n')).toHaveLength(4);
    expect(fs.readlinkSync(path.join(resultsDir, `${FILE_ID}.jsonl.tmp`))).toBe(victim);
  });

  it('refuses to stage through an entry already present at the fresh staging name', async () => {
    // Force the staging name, then plant a link there: the exclusive create
    // must fail instead of following the link out of the data dir.
    fs.mkdirSync(resultsDir);
    const victim = path.join(outside, 'victim.jsonl');
    fs.writeFileSync(victim, 'ORIGINAL');
    mockShortId.mockImplementationOnce(() => FILE_ID);
    mockRandomBytes.mockImplementationOnce(() => Buffer.from(fixedHex, 'hex'));
    const staging = path.join(resultsDir, `${FILE_ID}.jsonl.${process.pid}.${fixedHex}.tmp`);
    fs.symlinkSync(victim, staging);
    serveTwoPages();

    await expect(exportAll()).rejects.toThrow(/EEXIST/);

    expect(fs.readFileSync(victim, 'utf-8')).toBe('ORIGINAL');
    expect(fs.readlinkSync(staging)).toBe(victim);
    expect(fs.existsSync(path.join(resultsDir, `${FILE_ID}.jsonl`))).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a results dir that is a link out of the data dir', async () => {
    fs.symlinkSync(outside, resultsDir, 'dir');
    serveTwoPages();

    await expect(exportAll()).rejects.toThrow(/results dir: symlink escape detected/);

    expect(fs.readdirSync(outside)).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('accepts a results dir reached through a link inside the data dir, also when the data dir is an alias', async () => {
    // An explicit alias, so this holds on hosts whose temp dir is not itself
    // a symlink (Linux) as well as under /var -> /private/var (macOS).
    fs.mkdirSync(path.join(dataDir, 'real-results'));
    fs.symlinkSync(path.join(dataDir, 'real-results'), resultsDir, 'dir');
    const aliasHolder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'openalex-bulk-alias-')));
    try {
      const aliasData = path.join(aliasHolder, 'data');
      fs.symlinkSync(dataDir, aliasData, 'dir');
      process.env.OPENALEX_DATA_DIR = aliasData;
      serveTwoPages();
      serveTwoPages();

      const first = await exportAll();
      const second = await exportAll();

      for (const result of [first, second]) {
        expect(path.dirname(result.results_file!)).toBe(path.join(aliasData, 'results'));
      }
      expect(fs.readdirSync(path.join(dataDir, 'real-results')).sort()).toEqual(
        [path.basename(first.results_file!), path.basename(second.results_file!)].sort(),
      );
    } finally {
      fs.rmSync(aliasHolder, { recursive: true, force: true });
    }
  });

  it('removes its staging file when the export fails midway', async () => {
    mockFetch
      .mockImplementationOnce(async () => page(['W1', 'W2'], 'next'))
      .mockImplementationOnce(async () => new Response('upstream down', { status: 500 }));

    await expect(exportAll()).rejects.toThrow(/HTTP 500/);

    expect(fs.readdirSync(resultsDir)).toEqual([]);
  });

  it('removes its staging file when closing it fails, after a failed or a complete export', async () => {
    mockFetch
      .mockImplementationOnce(async () => page(['W1', 'W2'], 'next'))
      .mockImplementationOnce(async () => {
        failNextClose();
        return new Response('upstream down', { status: 500 });
      });

    await expect(exportAll()).rejects.toThrow(/HTTP 500/);

    expect(fs.readdirSync(resultsDir)).toEqual([]);

    serveTwoPages(failNextClose);

    await expect(exportAll()).rejects.toThrow(/injected close failure/);

    expect(fs.readdirSync(resultsDir)).toEqual([]);
  });

  it('leaves an entry that replaced its staging file before the export failed', async () => {
    // Between pages the staging name is taken over by another file; the
    // upstream failure that follows must not remove that file.
    mockFetch
      .mockImplementationOnce(async () => page(['W1', 'W2'], 'next'))
      .mockImplementationOnce(async () => {
        const [name] = fs.readdirSync(resultsDir).filter((entry) => entry.endsWith('.tmp'));
        fs.unlinkSync(path.join(resultsDir, name));
        fs.writeFileSync(path.join(resultsDir, name), 'NOT OURS');
        return new Response('upstream down', { status: 500 });
      });

    await expect(exportAll()).rejects.toThrow(/HTTP 500/);

    const staging = fs.readdirSync(resultsDir).filter((name) => name.endsWith('.tmp'));
    expect(staging).toHaveLength(1);
    expect(fs.readFileSync(path.join(resultsDir, staging[0]), 'utf-8')).toBe('NOT OURS');
  });

  it('removes its staging file when the final link fails', async () => {
    // A non-empty directory appears at the export's name while the last page
    // is fetched, so the link fails after every result has been staged.
    mockShortId.mockImplementationOnce(() => FILE_ID);
    serveTwoPages(() => fs.mkdirSync(path.join(resultsDir, `${FILE_ID}.jsonl`, 'inner'), { recursive: true }));

    await expect(exportAll()).rejects.toThrow(/EEXIST/);

    expect(fs.readdirSync(resultsDir)).toEqual([`${FILE_ID}.jsonl`]);
    expect(fs.statSync(path.join(resultsDir, `${FILE_ID}.jsonl`)).isDirectory()).toBe(true);
  });

  it('rejects an earlier page edited in place during a later request', async () => {
    serveTwoPages(() => {
      const name = fs.readdirSync(resultsDir).find(file => file.endsWith('.tmp'))!;
      const file = path.join(resultsDir, name);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Work W1', 'Work W9'));
    });
    await expect(exportAll()).rejects.toThrow(/results changed/);
    expect(fs.readdirSync(resultsDir)).toEqual([]);
  });

  it('does not overwrite a competing result or publish a substituted staging file', async () => {
    const outFile = path.join(resultsDir, FILE_ID + '.jsonl');
    mockShortId.mockImplementationOnce(() => FILE_ID);
    serveTwoPages(() => fs.writeFileSync(outFile, 'COMPETING EXPORT'));
    await expect(exportAll()).rejects.toThrow(/EEXIST/);
    expect(fs.readFileSync(outFile, 'utf8')).toBe('COMPETING EXPORT');
    let name = '';
    serveTwoPages(() => {
      name = path.join(resultsDir, fs.readdirSync(resultsDir).find(file => file.endsWith('.tmp'))!);
      fs.unlinkSync(name);
      fs.writeFileSync(name, 'SUBSTITUTE');
    });
    await expect(exportAll()).rejects.toThrow(/staging file changed/);
    expect(fs.readFileSync(name, 'utf8')).toBe('SUBSTITUTE');
    expect(fs.readdirSync(resultsDir)).toHaveLength(2);
  });

  it('does not touch a vacated staging name again on a directory fsync failure', async () => {
    const outFile = path.join(resultsDir, FILE_ID + '.jsonl');
    for (const take of [
      (name: string) => fs.writeFileSync(name, 'NOT OURS'),
      (name: string) => fs.linkSync(outFile, name),
      (name: string) => { fs.linkSync(outFile, name); fs.unlinkSync(outFile); },
    ]) {
      fs.rmSync(resultsDir, { recursive: true, force: true });
      mockShortId.mockImplementationOnce(() => FILE_ID);
      let staging = '';
      serveTwoPages(() => {
        staging = path.join(resultsDir, fs.readdirSync(resultsDir).find(file => file.endsWith('.tmp'))!);
      });
      const restore = _setAtomicWriteAuditHook(event => {
        if (event.kind !== 'fsync' || !fs.fstatSync(event.fd).isDirectory()) return;
        expect(fs.existsSync(staging)).toBe(false);
        take(staging);
        throw new Error('injected directory fsync failure');
      });
      try {
        await expect(exportAll()).rejects.toThrow('injected directory fsync failure');
      } finally {
        restore();
      }
      expect(fs.readdirSync(resultsDir).filter(name => name.endsWith('.tmp'))).toEqual([path.basename(staging)]);
    }
  });
});

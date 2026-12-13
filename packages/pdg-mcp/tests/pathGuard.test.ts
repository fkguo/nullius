import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { McpError } from '@nullius/shared';

import { cleanupOldPdgArtifacts } from '../src/artifactTtl.js';
import { writeJsonArtifact } from '../src/artifacts.js';
import { withPdgDataDir } from '../src/data/dataDir.js';
import { assertSafePathSegment, resolvePathWithinParent } from '../src/data/pathGuard.js';

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, linkSync: vi.fn(actual.linkSync) };
});

describe('pathGuard (M0)', () => {
  it('blocks parent traversal', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pdg-pathguard-'));
    expect(() => resolvePathWithinParent(base, '../escape.txt', 'test')).toThrowError(McpError);
  });

  it('blocks symlink escapes', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pdg-pathguard-'));
    const parent = path.join(base, 'parent');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(parent, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const escape = path.join(parent, 'escape');
    fs.symlinkSync(outside, escape, 'dir');

    expect(() => resolvePathWithinParent(parent, 'escape/file.txt', 'test')).toThrowError(McpError);
  });

  it('enforces safe path segments', () => {
    expect(() => assertSafePathSegment('ok-name_1', 'artifact')).not.toThrow();
    expect(() => assertSafePathSegment('a/b', 'artifact')).toThrowError(McpError);
    expect(() => assertSafePathSegment('..', 'artifact')).toThrowError(McpError);
    expect(() => assertSafePathSegment('a..b', 'artifact')).toThrowError(McpError);
    expect(() => assertSafePathSegment('', 'artifact')).toThrowError(McpError);
  });
});

describe('artifact publication', () => {
  it('preserves a file created between staging and publication, then recovers at another name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdg-publish-'));
    await withPdgDataDir(dir, async () => {
      const winner = Buffer.from('different bytes\n');
      const link = (await vi.importActual<typeof import('fs')>('fs')).linkSync;
      vi.mocked(fs.linkSync).mockImplementationOnce((stage, dest) => {
        fs.writeFileSync(dest, winner, { flag: 'wx' });
        link(stage, dest);
      });
      expect(() => writeJsonArtifact('row.json', { id: 1 })).toThrow(/different content/);
      const artifact = writeJsonArtifact('other.json', { id: 1 });
      const base = path.join(dir, 'artifacts');
      expect(fs.readdirSync(base).sort()).toEqual(['other.json', 'row.json']);
      expect(fs.readFileSync(path.join(base, 'row.json'))).toEqual(winner);
      expect(JSON.parse(fs.readFileSync(artifact.file_path, 'utf8'))).toEqual({ id: 1 });
    });
  });

  it('fails without publishing if hard links are unavailable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdg-unsupported-'));
    await withPdgDataDir(dir, async () => {
      vi.mocked(fs.linkSync).mockImplementationOnce(() => {
        throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
      });
      expect(() => writeJsonArtifact('row.json', { id: 1 })).toThrow(/hard links/);
      expect(fs.readdirSync(path.join(dir, 'artifacts'))).toEqual([]);
    });
  });

  it('never adopts a symbolic link, even if the target bytes match', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdg-links-'));
    await withPdgDataDir(dir, async () => {
      const first = writeJsonArtifact('first.json', { id: 1 });
      const alias = path.join(dir, 'artifacts', 'alias.json');
      fs.symlinkSync(first.file_path, alias);
      expect(() => writeJsonArtifact('alias.json', { id: 1 })).toThrowError(McpError);
      expect(fs.readlinkSync(alias)).toBe(first.file_path);
    });
  });
});

it('never follows a cache alias back to the database or expires a named research file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdg-ttl-'));
  const database = path.join(root, 'data.sqlite');
  const artifacts = path.join(root, 'artifacts');
  vi.stubEnv('PDG_ARTIFACT_TTL_HOURS', '1');
  vi.stubEnv('PDG_DB_PATH', database);
  try {
    await withPdgDataDir(root, async () => {
      fs.writeFileSync(database, 'SOURCE');
      fs.utimesSync(database, 0, 0);
      fs.symlinkSync(root, artifacts);
      expect(() => cleanupOldPdgArtifacts()).toThrow(/real directory/);
      expect(fs.readFileSync(database, 'utf8')).toBe('SOURCE');
      fs.unlinkSync(artifacts);
      const cached = writeJsonArtifact({ prefix: 'pdg_get', key: 'test' }, { id: 3 }).file_path;
      const named = writeJsonArtifact('chosen.json', { id: 4 }).file_path;
      for (const file of [cached, named]) fs.utimesSync(file, 0, 0);
      expect(cleanupOldPdgArtifacts().deleted_files).toBe(1);
      expect(fs.existsSync(cached)).toBe(false);
      expect(fs.existsSync(named)).toBe(true);
    });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

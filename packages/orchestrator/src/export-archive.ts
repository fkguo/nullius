import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fsyncParentDirectoryDurable, writeBytesAtomicDurable } from '@nullius/shared';
import { z } from 'zod';
import { realLocation, realLocationWithin } from './computation/path-safety.js';
import { resolveEvidencePath } from './run-directories.js';
import { assertOutsideHistoricalRuns } from './run-paths.js';
import { nulliusControlDir } from './state-manager.js';

export const SNAPSHOT_NAME = 'run-evidence.json';
// Reading old evidence does not impose the more restrictive naming rules
// for new execution. The id must still be one unambiguous archive segment.
export function readableRunId(id: string): boolean {
  return !!id && id !== '.' && id !== '..' && !/[\\/\p{Cc}]/u.test(id);
}

export const exportFile = z.object({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
type ExportFile = z.infer<typeof exportFile>;

function destinationExists(file: string): Error {
  return new Error(`EXPORT_DESTINATION_EXISTS: ${file} already exists. Choose a new --out path.`);
}

export function exportDestination(root: string, target: string): string {
  assertOutsideHistoricalRuns(target);
  const actual = realLocation(target);
  const reserved = ['artifacts/runs', 'team/runs', '.git', '.nullius'].map(name => path.join(root, name));
  const overlaps = [target, actual].some(spelling => {
    const parts = spelling.toLowerCase().split(path.sep);
    return parts.some((part, i) => part === '.git' || part === '.nullius' || (part === 'artifacts' && parts[i + 1] === 'runs'));
  });
  if (overlaps || realLocationWithin(nulliusControlDir(root), target)
      || reserved.some(dir => fs.existsSync(dir) && realLocationWithin(dir, target))) {
    throw new Error('EXPORT_DESTINATION_OVERLAP: archive must be outside all run roots and control directories');
  }
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw destinationExists(target);
  return actual;
}

export function describeFile(root: string, name: string): ExportFile {
  // Info-ZIP reads one member per line. Never reinterpret a file name as
  // several paths, a path outside the bundle, or a different zip member.
  if (/[\\\p{Cc}]/u.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`EXPORT_PATH_INVALID: ${JSON.stringify(name)}`);
  }
  const file = resolveEvidencePath(root, name);
  if (!fs.lstatSync(file).isFile()) throw new Error(`Expected a regular export file: ${name}`);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const fd = fs.openSync(file, 'r');
  let size = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      size += n;
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { path: name, size, sha256: hash.digest('hex') };
}

const bulkManifest = z.object({ schema: z.literal('bulk_manifest_v1'), entries: z.array(exportFile) });

/** The archive must stand on its own. A recoverable store object is not a member. */
export function bulkIssues(root: string, files: ExportFile[], run?: { runRoot: string; runId: string }): string[] {
  const byPath = new Map(files.map(file => [file.path, file]));
  const issues: string[] = [];
  const manifests = files.map(file => file.path).filter(name =>
    !name.startsWith('knowledge_base/') && path.posix.basename(name) === 'bulk_manifest.json');
  // A previous stow could have covered several runs. Check only this
  // run's entries and never copy the shared manifest into the archive.
  const shared = run && `${run.runRoot}/bulk_manifest.json`;
  if (shared && fs.lstatSync(path.join(root, shared), { throwIfNoEntry: false })) manifests.push(shared);
  for (const file of manifests) {
    try {
      const source = resolveEvidencePath(root, file);
      if (!fs.lstatSync(source).isFile()) throw new Error('expected a regular manifest');
      const doc = bulkManifest.parse(JSON.parse(fs.readFileSync(source, 'utf8')));
      const seen = new Set<string>();
      for (const entry of doc.entries) {
        if (file === shared && !entry.path.startsWith(run!.runId + '/')) continue;
        const name = `${path.posix.dirname(file)}/${entry.path}`;
        const actual = byPath.get(name);
        if (seen.has(name) || !actual || actual.size !== entry.size || actual.sha256 !== entry.sha256) {
          issues.push(`missing, repeated or mismatched bulk member: ${name}`);
        }
        seen.add(name);
      }
    } catch {
      issues.push(`unreadable or malformed bulk manifest: ${file}`);
    }
  }
  return issues;
}

// Ignore local archiver defaults such as recursion, exclusions and text conversions.
function archiveEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['ZIP', 'ZIPOPT', 'UNZIP', 'UNZIPOPT', 'ZIPINFO', 'ZIPINFOOPT']) delete env[key];
  return env;
}

function addFiles(root: string, archive: string, files: ExportFile[]): void {
  const result = spawnSync('zip', ['-q', '-MM', '-nw', '-y', archive, '-@'], {
    cwd: root, env: archiveEnvironment(), encoding: 'utf8', input: files.map(file => file.path + '\n').join(''),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`zip failed with status ${result.status}: ${result.stderr.trim()}`);
}

/** Check names, CRC and content before publication. Stream the expanded bytes
 * once even for large manifests. A concurrent source change must fail closed. */
async function verifyArchive(archive: string, files: ExportFile[]): Promise<void> {
  const env = archiveEnvironment();
  const cwd = path.dirname(archive);
  // macOS unzip -Z1 displays some UTF-8 bytes as '?'. Info-ZIP's own
  // show-files mode prints the original names between a heading and total.
  const listing = files.map(file => '  ' + file.path).join('\n');
  const names = spawnSync('zip', ['-sf', archive], { cwd, env, encoding: 'utf8', maxBuffer: Buffer.byteLength(listing) + 65536 });
  if (names.error) throw names.error;
  if (names.status !== 0 || names.stdout.split('\n').slice(1, -2).join('\n') !== listing) {
    throw new Error('EXPORT_ARCHIVE_INVALID: zip member list differs');
  }
  // The concatenated stream alone cannot distinguish adjacent members
  // with a shifted boundary. Check size and Unix file type independently.
  const sizes = spawnSync('unzip', ['-Zs', archive], {
    cwd, env, encoding: 'utf8', maxBuffer: Buffer.byteLength(listing) + files.length * 128 + 65536,
  });
  if (sizes.error) throw sizes.error;
  const rows = sizes.stdout.split('\n').filter(line => line.startsWith('-'));
  if (sizes.status !== 0 || rows.length !== files.length
      || rows.some((line, i) => Number(line.split(/\s+/u, 4)[3]) !== files[i]!.size)) {
    throw new Error('EXPORT_ARCHIVE_INVALID: mismatched member types or sizes');
  }
  const reader = spawn('unzip', ['-p', archive], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
  const done = once(reader, 'close');
  let index = 0;
  let offset = 0;
  let hash = createHash('sha256');
  let invalid = false;
  function finishMembers(): void {
    while (index < files.length && files[index]!.size === offset) {
      if (files[index++]!.sha256 !== hash.digest('hex')) invalid = true;
      hash = createHash('sha256');
      offset = 0;
    }
  }
  finishMembers();
  reader.stdout.on('data', (chunk: Buffer) => {
    while (chunk.length && index < files.length) {
      const length = Math.min(chunk.length, files[index]!.size - offset);
      hash.update(chunk.subarray(0, length));
      chunk = chunk.subarray(length);
      offset += length;
      finishMembers();
    }
    if (chunk.length) invalid = true;
  });
  const [code] = await done;
  if (code !== 0 || invalid || index !== files.length) throw new Error('EXPORT_ARCHIVE_INVALID: zip contents differ');
}

export async function publishArchive(root: string, target: string, files: ExportFile[], snapshot?: string): Promise<void> {
  const actual = exportDestination(root, target);
  fs.mkdirSync(path.dirname(actual), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(path.dirname(actual), '.nullius-export-'));
  try {
    const archive = path.join(scratch, 'bundle.zip');
    addFiles(root, archive, files);
    const members = [...files];
    if (snapshot) {
      writeBytesAtomicDurable(path.join(scratch, SNAPSHOT_NAME), snapshot, 0o600);
      const metadata = describeFile(scratch, SNAPSHOT_NAME);
      addFiles(scratch, archive, [metadata]);
      members.push(metadata);
    }
    if (!fs.lstatSync(archive).isFile()) throw new Error('EXPORT_ARCHIVE_INVALID: expected a regular archive');
    await verifyArchive(archive, members);
    if (exportDestination(root, target) !== actual) throw new Error('EXPORT_DESTINATION_CHANGED: target moved during export');
    // Unlike rename, link(2) cannot replace a file created by a racing exporter.
    const fd = fs.openSync(archive, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      fs.linkSync(archive, actual);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw destinationExists(target);
      throw error;
    }
    fsyncParentDirectoryDurable(actual);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

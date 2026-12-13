import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileIdentityOfFd, fsyncParentDirectoryDurable, invalidParams, unlinkIfSameFile, unsafeFs } from '@nullius/shared';
import { getArtifactsDir, ensureDir } from './data/dataDir.js';
import { assertSafePathSegment, resolvePathWithinParent } from './data/pathGuard.js';
import { cleanupOldPdgArtifacts } from './artifactTtl.js';

let lastArtifactCleanupMs = 0;
const MIN_ARTIFACT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

function maybeCleanupPdgArtifacts(): void {
  const now = Date.now();
  if (now - lastArtifactCleanupMs < MIN_ARTIFACT_CLEANUP_INTERVAL_MS) return;
  lastArtifactCleanupMs = now;

  try {
    cleanupOldPdgArtifacts();
  } catch {
    // best-effort
  }
}

function safeSlug(input: string, maxLen: number): string {
  const slug = input
    .normalize('NFKD')
    .replaceAll(/[^A-Za-z0-9_-]+/g, '_')
    .replaceAll(/_+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .slice(0, maxLen);
  return slug.length > 0 ? slug : 'item';
}

type ArtifactName = string | { prefix: string; key: string };

function matchesFile(file: string, size: number, sha256: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== size) return false;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    return fs.fstatSync(fd).isFile() && crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex') === sha256;
  } finally {
    fs.closeSync(fd);
  }
}

// Publish a fully flushed inode without replacing a concurrent winner. A
// check followed by rename would still clobber it across server processes.
function publish(file: string, bytes: Buffer, sha256: string): void {
  const reuse = () => {
    if (!matchesFile(file, bytes.length, sha256)) {
      throw invalidParams('Artifact name already in use with different content. Choose another artifact_name.', {
        artifact_name: path.basename(file),
      });
    }
  };
  if (fs.existsSync(file)) return reuse();

  const stage = path.join(path.dirname(file), '.pdg-' + crypto.randomUUID());
  const fd = fs.openSync(stage, 'wx', 0o600);
  let identity;
  try {
    try {
      identity = fileIdentityOfFd(fd);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const staged = fs.lstatSync(stage, { bigint: true });
    if (staged.dev !== identity.dev || staged.ino !== identity.ino || staged.size !== BigInt(bytes.length)) {
      throw unsafeFs('Staged PDG artifact changed before publication');
    }
    try {
      fs.linkSync(stage, file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
        throw unsafeFs('PDG artifact publication requires a filesystem with hard links', { code });
      }
      if (code !== 'EEXIST') throw error;
      reuse();
    }
  } finally {
    unlinkIfSameFile(stage, identity);
  }
  fsyncParentDirectoryDurable(file);
}

function artifactUri(name: string): string {
  return 'pdg://artifacts/' + encodeURIComponent(name);
}

function writeArtifact(target: ArtifactName, text: string, ext: 'json' | 'jsonl') {
  const bytes = Buffer.from(text);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const name = typeof target === 'string'
    ? target
    : [target.prefix, safeSlug(target.key, 60), sha256].join('_') + '.' + ext;
  assertSafePathSegment(name, 'artifact_name');
  const uri = artifactUri(name);

  maybeCleanupPdgArtifacts();
  const dir = getArtifactsDir();
  ensureDir(dir);
  const file = resolvePathWithinParent(dir, name, 'artifact_name');
  publish(file, bytes, sha256);
  return {
    name, uri, file_path: file, size_bytes: bytes.length, sha256,
    mimeType: ext === 'json' ? 'application/json' : 'application/x-ndjson',
  };
}

export function writeJsonArtifact(target: ArtifactName, data: unknown) {
  return writeArtifact(target, JSON.stringify(data, null, 2), 'json');
}

export function writeJsonlArtifact(target: ArtifactName, rows: unknown[]) {
  const lines = rows.map(r => JSON.stringify(r));
  const text = lines.length ? lines.join('\n') + '\n' : '';
  return { ...writeArtifact(target, text, 'jsonl'), rows: rows.length };
}

export function verifyArtifactReference(result: unknown): void {
  if (!result || typeof result !== 'object' || !('artifact' in result || 'uri' in result)) return;
  const { uri, artifact } = result as {
    uri?: string;
    artifact?: { name: string; size_bytes: number; sha256: string };
  };
  if (!artifact || typeof artifact.name !== 'string' || uri !== artifactUri(artifact.name)) {
    throw unsafeFs('Invalid PDG artifact reference', { uri });
  }
  assertSafePathSegment(artifact.name, 'artifact_name');
  const file = resolvePathWithinParent(getArtifactsDir(), artifact.name, 'artifact_name');
  if (!matchesFile(file, artifact.size_bytes, artifact.sha256)) {
    throw unsafeFs('PDG batch artifact is missing or changed', { uri, expected_sha256: artifact.sha256 });
  }
}

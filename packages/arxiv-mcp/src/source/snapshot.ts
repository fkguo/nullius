import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { commitStagedDurable, unsafeFs, writeBytesAtomicDurable } from '@nullius/shared';
import { normalizeArxivId, normalizeArxivRevision } from './arxivId.js';
import { checkTexPrefix, findMainTexFile, readPreamble, verifySourceArchive } from './tarExtractor.js';
import { verifyPdf } from './pdf.js';
import type { GetPaperContentResult } from './paperContent.js';

export type Format = 'latex' | 'archive' | 'pdf';

interface Manifest {
  arxiv_id: string;
  resolved_arxiv_id: string | null;
  format: Format;
  sha256: string;
  main_tex?: string;
  files: { path: string; sha256: string }[];
}

const HASH = /^[0-9a-f]{64}$/;
const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkDirectory(dir: string, create = false): void {
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) {
    throw unsafeFs('Source directory must be a real directory: ' + dir);
  }
}

/** Check existing components before creating any children of the caller's admitted directory. */
export function cacheDirectory(base: string, id: string): string {
  const dir = path.resolve(base, 'arxiv-' + id.replace('/', '-'));
  const root = path.parse(dir).root;
  let prefix = root;
  for (const segment of dir.slice(root.length).split(path.sep)) {
    prefix = path.join(prefix, segment);
    checkDirectory(prefix, true);
  }
  return dir;
}

function regularFile(file: string, max = Infinity): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw unsafeFs('Unsafe source file: ' + file);
  if (stat.size > max) throw new Error('Source exceeds the verification size limit: ' + file);
}

function hashFile(file: string): string {
  regularFile(file);
  const hash = createHash('sha256');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let n: number;
    while ((n = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/** Enumerate actual regular files, including all child directories and bibliography files. */
function inventory(root: string, text?: Map<string, string>): Manifest['files'] {
  const pending = [root];
  const files: Manifest['files'] = [];
  let remaining = MAX_TEXT_BYTES;
  while (pending.length) {
    const dir = pending.pop()!;
    checkDirectory(dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(file);
        continue;
      }
      let sha256: string;
      if (text && (!path.extname(file) || /\.(?:tex|ltx|latex|bib|bbl|sty|cls|def|clo|cfg|inc|txt|tikz|pgf)$/i.test(file))) {
        regularFile(file, remaining);
        const bytes = fs.readFileSync(file);
        remaining -= bytes.length;
        sha256 = digest(bytes);
        if (!bytes.includes(0)) text.set(file, bytes.toString(isUtf8(bytes) ? 'utf8' : 'latin1'));
      } else {
        sha256 = hashFile(file);
      }
      files.push({ path: path.relative(root, file), sha256 });
    }
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function payload(dir: string, format: Format): string {
  return path.join(dir, format === 'pdf' ? 'paper.pdf' : 'source.tar.gz');
}

function manifestAt(dir: string, id: string, resolved: string | null, format: Format, text?: Map<string, string>): Manifest {
  if (resolved !== null && (typeof resolved !== 'string' || !/v\d+$/.test(resolved)
    || normalizeArxivRevision(resolved) !== resolved || normalizeArxivId(resolved) !== normalizeArxivId(id)
    || (/v\d+$/.test(id) && resolved !== id))) throw new Error('Invalid source revision');
  const root = path.join(dir, 'files');
  const files = format === 'latex' ? inventory(root, text) : [];
  const main_tex = format === 'latex' ? findMainTexFile(root, files.map(entry => entry.path)) : undefined;
  if (format === 'latex' && !main_tex) throw new Error('No LaTeX main file found');
  if (main_tex) checkTexPrefix(readPreamble(path.join(root, main_tex)));
  return { arxiv_id: id, resolved_arxiv_id: resolved, format, sha256: hashFile(payload(dir, format)), main_tex, files };
}

function encode(manifest: Manifest): string {
  return JSON.stringify(manifest, null, 2) + '\n';
}

/** Reconstruct the manifest from disk. Never follow paths supplied by a manifest. */
function verify(dir: string, id: string, hash: string, format?: Format, text?: Map<string, string>): Manifest {
  checkDirectory(dir);
  const file = path.join(dir, 'manifest.json');
  regularFile(file, MAX_MANIFEST_BYTES);
  const bytes = fs.readFileSync(file);
  if (!HASH.test(hash) || digest(bytes) !== hash) throw new Error('Source manifest digest mismatch');
  const m = JSON.parse(bytes.toString('utf8')) as Manifest;
  if (!['latex', 'archive', 'pdf'].includes(m.format) || (format && m.format !== format) || m.arxiv_id !== id) {
    throw new Error('Source manifest does not match the requested paper or format');
  }
  const actual = manifestAt(dir, id, m.resolved_arxiv_id, m.format, text);
  if (digest(encode(actual)) !== hash) throw new Error('Source file digest or inventory mismatch');
  return actual;
}

function result(dir: string, m: Manifest, hash: string, cached: boolean): GetPaperContentResult {
  const root = path.join(dir, 'files');
  return {
    success: true,
    arxiv_id: m.arxiv_id,
    resolved_arxiv_id: m.resolved_arxiv_id,
    source_type: m.format,
    file_path: m.format === 'latex' ? root : payload(dir, m.format),
    main_tex: m.main_tex && path.join(root, m.main_tex),
    files: m.format === 'latex' ? m.files.map(entry => entry.path) : undefined,
    sha256: m.sha256,
    manifest_sha256: hash,
    manifest_path: path.join(dir, 'manifest.json'),
    downloaded: !cached,
    cache_hit: cached,
  };
}

export async function cachedSnapshot(
  cache: string, id: string, format: Format | undefined, pinned?: string,
): Promise<GetPaperContentResult | undefined> {
  let hash = pinned;
  if (hash === undefined) {
    const pointer = path.join(cache, format + '.sha256');
    if (!fs.lstatSync(pointer, { throwIfNoEntry: false })) return undefined;
    regularFile(pointer, 65);
    hash = fs.readFileSync(pointer, 'utf8').trim();
  }
  if (!HASH.test(hash)) throw new Error('Invalid source manifest digest');
  const dir = path.join(cache, 'snapshots', hash);
  const manifest = verify(dir, id, hash, format);
  if (manifest.format === 'pdf') await verifyPdf(payload(dir, manifest.format));
  if (manifest.format === 'archive') await verifySourceArchive(payload(dir, manifest.format));
  return result(dir, manifest, hash, true);
}

/** Install the complete snapshot before publishing the per-format pointer. */
export async function saveSnapshot(
  cache: string, id: string, format: Format, fetch: (target: string, guard: () => void) => Promise<string | null>,
): Promise<GetPaperContentResult> {
  const parent = path.join(cache, 'snapshots');
  checkDirectory(parent, true);
  const stage = fs.mkdtempSync(path.join(parent, '.download-'));
  const owner = fs.lstatSync(stage, { bigint: true });
  // A network wait may outlive the directory originally checked by the caller.
  const guard = () => {
    const current = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (current?.dev !== owner.dev || current.ino !== owner.ino || fs.realpathSync.native(stage) !== stage) {
      throw unsafeFs('Source staging directory changed during download');
    }
  };
  try {
    const resolved = await fetch(payload(stage, format), guard);
    guard();
    if (format === 'pdf') await verifyPdf(payload(stage, format));
    if (format === 'archive') await verifySourceArchive(payload(stage, format));
    guard();
    const manifest = manifestAt(stage, id, resolved, format);
    const bytes = encode(manifest);
    if (Buffer.byteLength(bytes) > MAX_MANIFEST_BYTES) throw new Error('Source manifest exceeds the verification limit');
    const hash = digest(bytes);
    const dir = path.join(parent, hash);
    writeBytesAtomicDurable(path.join(stage, 'manifest.json'), bytes);
    try {
      commitStagedDurable(stage, dir);
    } catch (error) {
      // Another fetch of these exact bytes may already have published them.
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      try {
        verify(dir, id, hash, format);
      } catch (cause) {
        throw unsafeFs('An existing snapshot cannot be verified: ' + String(cause));
      }
    }
    writeBytesAtomicDurable(path.join(cache, format + '.sha256'), hash + '\n');
    return result(dir, manifest, hash, false);
  } finally {
    const current = fs.lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (current?.dev === owner.dev && current.ino === owner.ino) fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Return only bytes hashed during this read, so parsing cannot reopen a different child file. */
export function readVerifiedSourceFiles(content: GetPaperContentResult): ReadonlyMap<string, string> {
  if (!content.success || !content.manifest_path || !content.manifest_sha256 || !content.main_tex) {
    throw new Error('An extracted source snapshot is required');
  }
  const dir = path.dirname(content.manifest_path);
  const files = new Map<string, string>();
  const manifest = verify(dir, content.arxiv_id, content.manifest_sha256, 'latex', files);
  if (content.manifest_path !== path.join(dir, 'manifest.json') || content.file_path !== path.join(dir, 'files')
    || content.sha256 !== manifest.sha256 || content.resolved_arxiv_id !== manifest.resolved_arxiv_id
    || content.main_tex !== path.join(dir, 'files', manifest.main_tex!) || !files.has(content.main_tex)) {
    throw new Error('Source main file does not match the selected manifest');
  }
  return files;
}

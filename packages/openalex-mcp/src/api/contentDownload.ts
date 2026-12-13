/**
 * Handler for openalex_content tool.
 *
 * Downloads full-text PDF or TEI-XML from content.openalex.org with:
 * - Streaming to a freshly created staging file (atomic write via rename)
 * - MIME type validation
 * - Size limit enforcement via Content-Length header
 * - Path guard (no symlink escape from data dir)
 * - Redirect limit enforcement
 */

import { randomBytes, createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { z } from 'zod';
import { fsyncParentDirectoryDurable, commitStagedDurable, fileIdentityOfFd, invalidParams, unlinkIfSameFile, upstreamError } from '@nullius/shared';
import type { FileIdentity } from '@nullius/shared';
import type { OpenAlexContentSchema } from '../tools/schemas.js';
import { openalexFetchFullUrl, getCostSummary, getResponseMeta } from './rateLimiter.js';
import { getDataDir } from './client.js';
import { guardPath } from './pathGuard.js';
import { detectIdentifier } from './identifiers.js';

const CONTENT_BASE_URL = 'https://content.openalex.org';
const ACCEPTED_MIME_PDF = ['application/pdf'];
const ACCEPTED_MIME_TEI = ['application/xml', 'text/xml', 'application/tei+xml'];

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function normalizeWorkId(rawId: string): string {
  const detected = detectIdentifier(rawId);
  if (detected?.type === 'openalex') return detected.normalized;
  if (detected?.type === 'openalex_url') {
    return detected.normalized.split('/').pop() ?? rawId;
  }
  // For DOIs etc., use the raw form — content API may accept DOI-based lookup
  return rawId;
}

export async function handleContent(
  args: z.output<typeof OpenAlexContentSchema>,
  projectDataDir?: () => string,
): Promise<{
  work_id: string;
  type: string;
  file_path: string;
  file_size: number;
  sha256: string;
  mime_type: string;
  uri: string;
  cost: ReturnType<typeof getCostSummary>;
  _meta: ReturnType<typeof getResponseMeta>;
}> {
  const workId = normalizeWorkId(args.work_id);
  const ext = args.type === 'tei' ? 'tei.xml' : 'pdf';
  const contentPath = `/${args.type}/${encodeURIComponent(workId)}`;
  const url = `${CONTENT_BASE_URL}${contentPath}`;

  // Resolve output directory; the default one is held to the data dir too, so
  // a `content` link that leads out of it is refused like an out_dir would be.
  const base = projectDataDir?.() ?? getDataDir();
  const outDirResolved = args.out_dir
    ? guardPath(base, path.resolve(args.out_dir), 'out_dir')
    : guardPath(base, path.join(base, 'content'), 'content dir');
  ensureDir(outDirResolved);
  const realDir = fs.realpathSync(outDirResolved);
  const checkRoot = () => {
    if ((projectDataDir && projectDataDir() !== base) || fs.realpathSync(outDirResolved) !== realDir) {
      throw invalidParams('OpenAlex content directory changed during download');
    }
  };

  // Safe filename: workId with non-alphanumeric chars replaced
  const safeId = workId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  let fileName = `${safeId}.${ext}`;
  let destPath = guardPath(outDirResolved, path.join(outDirResolved, fileName), 'output file');
  // Fresh staging name beside the destination, so the rename stays within one
  // directory and no entry left at a predictable name is reused.
  const tmpPath = `${destPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;

  // Fetch with HEAD-based size check first
  const response = await openalexFetchFullUrl(url);
  if (!response.ok) {
    if (response.status === 404) throw invalidParams(`Content not available for work: ${workId}`);
    throw upstreamError(`OpenAlex content fetch failed: HTTP ${response.status}`);
  }

  // MIME validation
  const contentType = response.headers.get('content-type') ?? '';
  const mimeBase = contentType.split(';')[0].trim().toLowerCase();
  const accepted = args.type === 'pdf' ? ACCEPTED_MIME_PDF : ACCEPTED_MIME_TEI;
  if (!accepted.some(m => mimeBase === m || mimeBase.startsWith(m))) {
    throw upstreamError(
      `Unexpected content type for ${args.type}: ${contentType}. ` +
      `Expected one of: ${accepted.join(', ')}`,
    );
  }

  // Size check via Content-Length header
  const contentLength = response.headers.get('content-length');
  if (contentLength != null) {
    const bytes = parseInt(contentLength, 10);
    const limitBytes = args.max_size_mb * 1024 * 1024;
    if (Number.isFinite(bytes) && bytes > limitBytes) {
      throw invalidParams(
        `Content-Length (${(bytes / 1024 / 1024).toFixed(1)} MB) exceeds max_size_mb (${args.max_size_mb})`,
      );
    }
  }

  // Stream response body to temp file
  if (!response.body) throw upstreamError('OpenAlex content response has no body');

  // 'wx' is O_CREAT|O_EXCL: the open fails on any existing entry at tmpPath,
  // a symlink included (whatever it points to), so the bytes can only land in
  // a file created here.
  checkRoot();
  const hash = createHash('sha256');
  const fd = fs.openSync(tmpPath, 'wx');
  // Cleanup removes tmpPath only while it still names the file created here
  // (same device and inode); an entry someone else put at that name stays.
  let staged: FileIdentity | undefined;
  const removeStaged = () => {
    try { checkRoot(); } catch { return; }
    unlinkIfSameFile(tmpPath, staged);
  };
  let totalBytes = 0;
  const limitBytes = args.max_size_mb * 1024 * 1024;
  try {
    staged = fileIdentityOfFd(fd);
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > limitBytes) {
          throw invalidParams(
            `Download exceeded max_size_mb (${args.max_size_mb}): stopped at ${(totalBytes / 1024 / 1024).toFixed(1)} MB`,
          );
        }
        fs.writeFileSync(fd, value);
        hash.update(value);
      }
    }
    if (!totalBytes) throw upstreamError('Empty OpenAlex content response');
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* best-effort */ }
    removeStaged();
    throw err;
  }
  // A staging file that cannot be closed is not committed.
  try {
    fs.closeSync(fd);
  } catch (err) {
    removeStaged();
    throw err;
  }

  const sha256 = hash.digest('hex');
  try {
    checkRoot();
    const entry = fs.lstatSync(tmpPath, { bigint: true });
    if (!entry.isFile() || entry.dev !== staged.dev || entry.ino !== staged.ino || entry.size !== BigInt(totalBytes)) {
      throw invalidParams('OpenAlex content staging file changed during download');
    }
    if (projectDataDir) {
      fileName = safeId + '-' + sha256 + '.' + ext;
      destPath = path.join(outDirResolved, fileName);
      try {
        fs.linkSync(tmpPath, destPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const prior = fs.lstatSync(destPath);
        if (!prior.isFile() || prior.size !== totalBytes ||
            createHash('sha256').update(fs.readFileSync(destPath)).digest('hex') !== sha256) {
          throw invalidParams('OpenAlex content already exists with different bytes');
        }
      }
    }
  } catch (error) {
    removeStaged();
    throw error;
  }
  if (projectDataDir) {
    removeStaged();
    fsyncParentDirectoryDurable(destPath);
  } else {
    commitStagedDurable(tmpPath, destPath, removeStaged);
  }

  const uri = `openalex://content/${workId}/${fileName}`;

  return {
    work_id: workId,
    type: args.type,
    file_path: destPath,
    file_size: totalBytes,
    sha256,
    mime_type: mimeBase,
    uri,
    cost: getCostSummary(),
    _meta: getResponseMeta(),
  };
}

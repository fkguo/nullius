/** Content selection is independent of whether the requested format is already cached. */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpError, moveEntryDurable, unlinkIfSameFile, unsafeFs } from '@nullius/shared';
import { normalizeArxivRevision } from './arxivId.js';
import { downloadFile, detectSourceType } from './paperFetcher.js';
import { extractTarGz, extractGz, isTarArchive } from './tarExtractor.js';
import { cacheDirectory, cachedSnapshot, saveSnapshot, type Format } from './snapshot.js';

export interface GetPaperContentParams {
  identifier: string;
  prefer?: 'latex' | 'pdf' | 'auto';
  output_dir?: string;
  extract?: boolean;
  refresh?: boolean;
  manifest_sha256?: string;
}

export interface GetPaperContentResult {
  success: boolean;
  source_type: 'latex' | 'archive' | 'pdf';
  file_path: string;
  files?: string[];
  main_tex?: string;
  fallback_reason?: string;
  /** Requested identifier, including any explicit revision. */
  arxiv_id: string;
  /** Revision independently indicated by the download response, if known. */
  resolved_arxiv_id?: string | null;
  sha256?: string;
  manifest_sha256?: string;
  manifest_path?: string;
  downloaded?: boolean;
  cache_hit?: boolean;
  error?: string;
}

async function downloadSource(
  id: string, cache: string, archive: string, extract: boolean, guard: () => void,
): Promise<string | null> {
  const type = await detectSourceType(id);
  if (type === 'unavailable' || type === 'pdf') throw new Error('No LaTeX source available');
  const resolved = await downloadFile('https://arxiv.org/e-print/' + id, archive, guard);
  guard();
  if (!extract) return resolved;
  const files = path.join(path.dirname(archive), 'files');
  fs.mkdirSync(files);
  const directory = fs.lstatSync(files, { bigint: true });
  if (type === 'tar.gz') {
    await extractTarGz(archive, files);
  } else {
    const temp = path.join(cache, 'extracted_content.' + randomBytes(16).toString('hex'));
    const extracted = await extractGz(archive, temp);
    try {
      const tar = await isTarArchive(temp);
      guard();
      const actual = fs.lstatSync(files, { bigint: true, throwIfNoEntry: false });
      if (actual?.dev !== directory.dev || actual.ino !== directory.ino) {
        throw unsafeFs('Source extraction directory changed during decompression');
      }
      const current = fs.lstatSync(temp, { bigint: true });
      if (current.dev !== extracted.dev || current.ino !== extracted.ino) throw new Error('Source changed during extraction');
      if (tar) {
        await extractTarGz(temp, files);
      } else {
        moveEntryDurable(temp, path.join(files, 'main.tex'));
      }
    } finally {
      unlinkIfSameFile(temp, extracted);
    }
  }
  return resolved;
}

export async function getPaperContent(params: GetPaperContentParams): Promise<GetPaperContentResult> {
  const { identifier, prefer = 'auto', extract = true, refresh, manifest_sha256: pinned } = params;
  const id = normalizeArxivRevision(identifier);
  let format: Format = prefer === 'pdf' ? 'pdf' : extract ? 'latex' : 'archive';
  let fallback_reason: string | undefined;
  try {
    if (!id) throw new Error('Invalid arXiv ID: ' + identifier);
    if (pinned !== undefined && refresh) throw new Error('Cannot refresh a pinned snapshot');
    const base = params.output_dir ?? (process.env.ARXIV_DATA_DIR || path.join(fs.realpathSync.native(os.tmpdir()), 'arxiv-mcp-data'));
    const cache = cacheDirectory(base, id);

    // A missing or damaged pin must never select another source or trigger network I/O.
    if (pinned !== undefined) {
      const hit = await cachedSnapshot(cache, id, prefer === 'auto' ? undefined : format, pinned);
      if (!hit || (hit.source_type !== 'pdf' && Boolean(hit.main_tex) !== extract)) {
        throw new Error('Snapshot does not match the requested extraction mode');
      }
      return hit;
    }
    if (format !== 'pdf') {
      const hit = !refresh && await cachedSnapshot(cache, id, format);
      if (hit) return hit;
      try {
        return await saveSnapshot(cache, id, format, (target, guard) => downloadSource(id, cache, target, extract, guard));
      } catch (error) {
        if (error instanceof McpError) throw error;
        fallback_reason = String(error);
      }
      format = 'pdf';
    }
    const hit = !refresh && await cachedSnapshot(cache, id, 'pdf');
    const content = hit || await saveSnapshot(cache, id, 'pdf', (target, guard) => downloadFile('https://arxiv.org/pdf/' + id, target, guard));
    return { ...content, fallback_reason };
  } catch (error) {
    if (error instanceof McpError) throw error;
    return {
      success: false, source_type: format, arxiv_id: id ?? '',
      file_path: '', downloaded: false, cache_hit: false, fallback_reason, error: String(error),
    };
  }
}

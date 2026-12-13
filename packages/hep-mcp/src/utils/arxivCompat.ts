import { getPaperContent, readVerifiedSourceFiles } from '@nullius/arxiv-mcp/tooling';
import { notFound, upstreamError } from '@nullius/shared';
import { getDataDir, getDownloadsDir } from '../data/dataDir.js';
import { resolvePathWithinParent } from '../data/pathGuard.js';
import { resolveArxivId } from './resolveArxivId.js';

export interface SourceSelection {
  identifier: string;
  manifest_sha256?: string;
  source_output_dir?: string;
}

export function sourceDirectory(outputDir?: string): string {
  return outputDir === undefined
    ? getDownloadsDir()
    : resolvePathWithinParent(getDataDir(), outputDir, 'source_output_dir');
}

/** Both consumers parse the bytes verified here, without reopening project paths. */
export async function loadLatexSource(params: SourceSelection) {
  const output_dir = sourceDirectory(params.source_output_dir);
  const identifier = await resolveArxivId(params.identifier);
  if (!identifier) throw notFound('Could not resolve arXiv identifier', { identifier: params.identifier });
  const content = await getPaperContent({
    identifier, prefer: 'latex', extract: true, output_dir, manifest_sha256: params.manifest_sha256,
  });
  if (!content.success) {
    throw upstreamError('Could not verify LaTeX source: ' + (content.error ?? 'unknown failure'), {
      identifier, fallback_reason: content.fallback_reason,
    });
  }
  if (content.source_type !== 'latex') {
    throw upstreamError('Only a PDF was retrieved. LaTeX could not be verified.', {
      identifier, fallback_reason: content.fallback_reason,
    });
  }
  const { main_tex, sha256, manifest_path, manifest_sha256 } = content;
  if (!main_tex || !sha256 || !manifest_path || !manifest_sha256) {
    throw new Error('Incomplete LaTeX source manifest');
  }
  const files = readVerifiedSourceFiles(content);
  return { content: { ...content, main_tex, sha256, manifest_path, manifest_sha256 }, files };
}

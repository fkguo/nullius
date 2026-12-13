/**
 * Extract Bibliography Tool
 * Extracts bibliography entries from LaTeX papers
 */

import type { IncludeIssue } from './latex/projectResolver.js';
import { loadLatexSource, type SourceSelection } from '../../utils/arxivCompat.js';
import {
  parseTexFile,
  resolveAllIncludes,
} from './latex/index.js';
import {
  extractBibliography as extractBib,
  type ExtractedBibliography,
} from './latex/bibliographyExtractor.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface ExtractBibliographyParams extends SourceSelection {
  /** Resolve entries to INSPIRE (default: false) */
  resolve_to_inspire?: boolean;
}

export interface ExtractBibliographyResult extends ExtractedBibliography {
  /** Total count */
  total: number;
  /** Entries with DOI */
  with_doi: number;
  /** Entries with arXiv ID */
  with_arxiv: number;
  /** Source file path */
  source_file: string;
  /** arXiv ID */
  arxiv_id: string;
  resolved_arxiv_id: string | null;
  source_sha256: string;
  manifest_sha256: string;
  manifest_path: string;
  unresolved_includes: IncludeIssue[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Function
// ─────────────────────────────────────────────────────────────────────────────

export async function extractBibliography(
  params: ExtractBibliographyParams
): Promise<ExtractBibliographyResult> {
  const { content, files } = await loadLatexSource(params);
  const doc = parseTexFile(content.main_tex, files);
  const resolved = resolveAllIncludes(doc);

  const bibliography = extractBib(resolved);
  const { entries } = bibliography;

  // Count statistics
  const withDoi = entries.filter(e => e.doi).length;
  const withArxiv = entries.filter(e => e.arxiv_id).length;

  return {
    ...bibliography,
    total: entries.length,
    with_doi: withDoi,
    with_arxiv: withArxiv,
    source_file: content.main_tex,
    arxiv_id: content.arxiv_id,
    resolved_arxiv_id: content.resolved_arxiv_id ?? null,
    source_sha256: content.sha256,
    manifest_sha256: content.manifest_sha256,
    manifest_path: content.manifest_path,
    unresolved_includes: resolved.unresolvedIncludes ?? [],
  };
}

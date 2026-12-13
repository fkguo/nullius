/**
 * arXiv Source — ID normalization, metadata, and availability checking
 *
 * Domain-agnostic: no INSPIRE dependency.
 */

import { notFound } from '@nullius/shared';
import { normalizeArxivRevision } from './arxivId.js';
export { normalizeArxivId, normalizeArxivRevision, ARXIV_ID_REGEX } from './arxivId.js';
import { detectSourceType } from './paperFetcher.js';
import { fetchArxivMetadata, type ArxivMetadata } from '../api/searchClient.js';

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

// Source/PDF downloads (and their HEAD availability probes) go through the
// main `arxiv.org` site; the `export.arxiv.org` API mirror truncates large
// source archives at a ~2 MiB boundary. See rateLimiter ARXIV_ALLOWED_HOSTS.
const ARXIV_DOWNLOAD_BASE = 'https://arxiv.org';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type { ArxivMetadata };

export interface ArxivSourceResult {
  metadata: ArxivMetadata;
  source_url: string;
  pdf_url: string;
  abs_url: string;
  html_url?: string;
  source_available: boolean | null;
  source_hint?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Availability Check
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Check if arXiv source (LaTeX/tar.gz) is available via HEAD request.
 */
export async function checkSourceAvailability(input: string): Promise<boolean | null> {
  const arxivId = normalizeArxivRevision(input);
  if (!arxivId) return false;
  const type = await detectSourceType(arxivId);
  if (type === 'unknown') return null;
  return type !== 'unavailable' && type !== 'pdf';
}

// ─────────────────────────────────────────────────────────────────────────────
// Source Hint
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract source hint from author comment (e.g., "15 pages, 3 figures, LaTeX").
 */
export function extractSourceHint(comment?: string): string | undefined {
  if (!comment) return undefined;

  const hints: string[] = [];

  if (/latex/i.test(comment)) hints.push('LaTeX');
  if (/pdf/i.test(comment) && !/pdflatex/i.test(comment)) hints.push('PDF');

  const pages = comment.match(/(\d+)\s*pages?/i);
  if (pages) hints.push(`${pages[1]} pages`);

  const figures = comment.match(/(\d+)\s*figures?/i);
  if (figures) hints.push(`${figures[1]} figures`);

  const tables = comment.match(/(\d+)\s*tables?/i);
  if (tables) hints.push(`${tables[1]} tables`);

  return hints.length > 0 ? hints.join(', ') : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Get Full arXiv Source Info
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get arXiv source info for a paper: metadata + URLs + availability.
 * The links refer to the exact record returned by the metadata service.
 */
export async function getArxivSource(input: string): Promise<ArxivSourceResult> {
  const metadata = await fetchArxivMetadata(input);
  if (!metadata) {
    throw notFound(`Could not fetch arXiv metadata for: ${input}`);
  }

  const arxivId = metadata.arxiv_id;
  const sourceAvailable = await checkSourceAvailability(arxivId);

  return {
    metadata,
    source_url: `${ARXIV_DOWNLOAD_BASE}/e-print/${arxivId}`,
    pdf_url: `${ARXIV_DOWNLOAD_BASE}/pdf/${arxivId}`,
    abs_url: `https://arxiv.org/abs/${arxivId}`,
    html_url: `https://ar5iv.labs.arxiv.org/html/${arxivId}`,
    source_available: sourceAvailable,
    source_hint: extractSourceHint(metadata.comment),
  };
}

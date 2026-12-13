/**
 * resolveArxivId — INSPIRE-aware identifier resolution for hep-mcp
 *
 * Wraps arxiv-mcp's normalizeArxivRevision with INSPIRE API fallback
 * for DOIs, recids, and generic identifiers.
 */

import { normalizeArxivRevision } from '@nullius/arxiv-mcp/tooling';
import * as api from '../api/client.js';

export interface ResolveResult {
  arxivId: string | null;
  recid?: string;
  doi?: string;
}

function extractIdentifiers(paper: { arxiv_id?: string; recid?: string; doi?: string } | null | undefined): ResolveResult {
  return {
    arxivId: normalizeArxivRevision(paper?.arxiv_id ?? ''),
    recid: paper?.recid,
    doi: paper?.doi,
  };
}

/** Resolve any identifier (arXiv ID, DOI, INSPIRE recid) to arXiv ID. */
export async function resolveArxivId(identifier: string): Promise<string | null> {
  return (await resolveArxivIdRich(identifier)).arxivId;
}

/** Rich resolve — returns all discovered identifiers for URL supplementation. */
export async function resolveArxivIdRich(identifier: string): Promise<ResolveResult> {
  identifier = identifier.trim();
  if (!identifier) return { arxivId: null };
  const normalized = normalizeArxivRevision(identifier);
  if (normalized) return { arxivId: normalized };
  // A malformed direct identifier must not quietly become an unrelated search hit.
  if (/^(?:https?:\/\/|arxiv:|\d{4}\.\d+|[a-z-]+(?:\.[a-z]+)?\/\d+)/i.test(identifier)) {
    return { arxivId: null };
  }

  const recidMatch = identifier.match(/^(?:inspire:)?(\d+)$/);
  if (recidMatch) {
    const recid = recidMatch[1];
    const resolved = extractIdentifiers(await api.getPaper(recid));
    return { ...resolved, recid: resolved.recid ?? recid };
  }
  if (identifier.startsWith('10.')) {
    const resolved = extractIdentifiers(await api.getByDoi(identifier));
    return { ...resolved, doi: resolved.doi ?? identifier };
  }

  const query = identifier;
  const result = await api.search(query, { size: 1 });
  if (result.total !== 1 || result.papers.length !== 1 || result.has_more) return { arxivId: null };
  const paper = result.papers[0];
  return extractIdentifiers(paper);
}

/**
 * arXiv Atom API Search Client
 *
 * Queries the arXiv API (https://export.arxiv.org/api/query) and parses
 * Atom XML responses into structured metadata.
 *
 * Reference: https://arxiv.org/help/api/user-manual
 */

import { invalidParams, notFound, upstreamError } from '@nullius/shared';
import { normalizeArxivId, normalizeArxivRevision } from '../source/arxivId.js';
import { parseArxivFeed } from './atom.js';
export { parseArxivAtomEntry } from './atom.js';
import { ARXIV_SEARCH_FETCH_POLICY, ARXIV_SEARCH_TIMEOUT_MS, arxivFetch } from './rateLimiter.js';

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const ARXIV_API_BASE = 'https://export.arxiv.org/api/query';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface ArxivMetadata {
  arxiv_id: string;
  title: string;
  authors: string[];
  abstract?: string;
  primary_category?: string;
  categories?: string[];
  published?: string;
  updated?: string;
  comment?: string;
  journal_ref?: string;
  doi?: string;
}

export interface ArxivSearchResult {
  total_results: number;
  start: number;
  entries: ArxivMetadata[];
}

export interface SearchParams {
  query: string;
  categories?: string[];
  max_results?: number;
  start?: number;
  date_from?: string;
  date_to?: string;
  sort_by?: 'relevance' | 'lastUpdatedDate' | 'submittedDate';
}

interface BuildSearchUrlOptions {
  includeDateFilter?: boolean;
}

interface BuiltSearchUrl {
  url: string;
  includesDateFilter: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Query Normalization (§7a, §7g)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalize a query string that may contain pre-encoded characters.
 * Treats input as raw unencoded text: replace `+` with spaces, apply
 * tolerant `decodeURIComponent`, then trim.
 */
function normalizeQuery(raw: string): string {
  const plusNormalized = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusNormalized).trim();
  } catch {
    return plusNormalized.trim();
  }
}

/**
 * Normalize date filters to arXiv's YYYYMMDD format.
 * Accepts strict YYYYMMDD and common ISO-style separators (YYYY-MM-DD / YYYY/MM/DD).
 * Returns null for unsupported shapes so callers can safely omit the date constraint.
 */
function normalizeDateFilter(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d{8}$/.test(trimmed)) return trimmed;
  const digitsOnly = trimmed.replace(/\D/g, '');
  return /^\d{8}$/.test(digitsOnly) ? digitsOnly : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// URL Builder
// ─────────────────────────────────────────────────────────────────────────────

function buildSearchUrl(params: SearchParams, options: BuildSearchUrlOptions = {}): BuiltSearchUrl {
  const {
    query,
    categories,
    max_results = 10,
    start = 0,
    date_from,
    date_to,
    sort_by = 'relevance',
  } = params;
  const { includeDateFilter = true } = options;

  const normalized = normalizeQuery(query);

  // Build search_query parts
  const parts: string[] = [];

  // Main query
  if (categories && categories.length > 0) {
    const catFilter = categories.map(c => `cat:${c}`).join(' OR ');
    parts.push(`(${normalized}) AND (${catFilter})`);
  } else {
    parts.push(normalized);
  }

  // Date range filter
  const normalizedDateFrom = normalizeDateFilter(date_from);
  const normalizedDateTo = normalizeDateFilter(date_to);
  const canApplyDateFilter = includeDateFilter && Boolean(normalizedDateFrom || normalizedDateTo);
  if (canApplyDateFilter) {
    const from = normalizedDateFrom ?? '00000000';
    const to = normalizedDateTo ?? '99999999';
    if (from <= to) {
      parts.push(`submittedDate:[${from} TO ${to}]`);
    }
  }

  const searchQuery = parts.join(' AND ');

  // Sort mapping
  const sortMap: Record<string, string> = {
    relevance: 'relevance',
    lastUpdatedDate: 'lastUpdatedDate',
    submittedDate: 'submittedDate',
  };

  // Build URL manually (not URLSearchParams) to control encoding (§7a)
  const encodedQuery = encodeURIComponent(searchQuery);
  const sortParam = sortMap[sort_by] ?? 'relevance';

  return {
    url: `${ARXIV_API_BASE}?search_query=${encodedQuery}&start=${start}&max_results=${max_results}&sortBy=${sortParam}&sortOrder=descending`,
    includesDateFilter: searchQuery.includes('submittedDate:['),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Search
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The fallback probe waits for its rate-limit slot before it is sent, so it is
 * started only when at least this much of the budget remains (or at least half
 * the budget when the configured budget is under 10 s).
 */
const FALLBACK_MIN_MS = 5_000;

/** Whether a fetch failed on the budget it was given, as opposed to an answer of arXiv. */
function ranOutOfBudget(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && 'code' in error && error.code === 'UPSTREAM_ERROR'
    && 'data' in error && typeof error.data === 'object' && error.data !== null && 'timeout_ms' in error.data;
}

/**
 * Search the arXiv API and return parsed results. The search runs under one
 * time budget: a fallback probe after a 5xx gets only what remains of it, is
 * not started on too little of it, and leaves the primary answer as the report
 * when it runs out of its share.
 */
export async function searchArxiv(params: SearchParams): Promise<ArxivSearchResult> {
  const startedAt = Date.now();
  const primary = buildSearchUrl(params);

  let response = await arxivFetch(primary.url, undefined, ARXIV_SEARCH_FETCH_POLICY);
  if (!response.ok
    && response.status >= 500
    && response.status < 600
    && primary.includesDateFilter
  ) {
    const fallback = buildSearchUrl(params, { includeDateFilter: false });
    const remainingMs = ARXIV_SEARCH_TIMEOUT_MS - (Date.now() - startedAt);
    if (fallback.url !== primary.url && remainingMs >= Math.min(FALLBACK_MIN_MS, ARXIV_SEARCH_TIMEOUT_MS / 2)) {
      let probe: Response | undefined;
      try {
        // Only the status of the probe matters, so its body is not waited for.
        probe = await arxivFetch(fallback.url, undefined, { ...ARXIV_SEARCH_FETCH_POLICY, timeoutMs: remainingMs, bufferBody: false });
      } catch (error) {
        // A probe that ran out of its share of the budget is no answer of arXiv.
        if (!ranOutOfBudget(error)) throw error;
      }
      if (probe?.ok) {
        throw upstreamError(
          'arXiv API could not satisfy the requested date-constrained search; retry without date filters to allow a broader fallback query',
          { status: response.status },
        );
      }
      if (probe) response = probe;
    }
  }

  if (!response.ok) {
    throw apiError(response);
  }

  const feed = parseArxivFeed(await response.text());
  if (feed.start !== (params.start ?? 0) || feed.entries.length > (params.max_results ?? 10)) {
    throw upstreamError('arXiv returned a different page or exceeded the requested limit');
  }
  return feed;
}

// ─────────────────────────────────────────────────────────────────────────────
// Single-paper metadata fetch
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch metadata for a single paper by arXiv ID. Returns null only when arXiv
 * has no such record; rate limits and transport failures are raised, so that
 * a throttled arXiv is not mistaken for a missing paper.
 */
export async function fetchArxivMetadata(identifier: string): Promise<ArxivMetadata | null> {
  const arxivId = normalizeArxivRevision(identifier);
  if (!arxivId) throw invalidParams('Invalid arXiv ID');
  const url = `${ARXIV_API_BASE}?id_list=${encodeURIComponent(arxivId)}`;

  const response = await arxivFetch(url, undefined, ARXIV_SEARCH_FETCH_POLICY);
  if (!response.ok) {
    throw apiError(response);
  }

  const feed = parseArxivFeed(await response.text());
  if (feed.start !== 0) throw upstreamError('Unexpected arXiv metadata page offset');
  if (feed.total_results === 0) return null;
  const [entry] = feed.entries;
  if (feed.total_results !== 1 || !entry || normalizeArxivId(entry.arxiv_id) !== normalizeArxivId(arxivId)
    || (/v\d+$/.test(arxivId) && entry.arxiv_id !== arxivId)) {
    throw upstreamError('arXiv metadata does not identify the requested paper revision', {
      requested: arxivId, received: entry?.arxiv_id,
    });
  }
  return entry;
}

/**
 * Map an HTTP error from arXiv to an MCP error: 404 is NOT_FOUND, other
 * non-408/non-429 4xx responses are caller-side parameter errors (not
 * retryable), and 5xx / 408 are retryable provider failures.
 */
function apiError(response: Response): Error {
  const message = `arXiv API error: ${response.status} ${response.statusText}`;
  const data = { status: response.status };
  if (response.status === 404) return notFound(message, data);
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    return invalidParams(message, data);
  }
  return upstreamError(message, data);
}

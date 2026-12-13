import pLimit from 'p-limit';
import { createHash } from 'node:crypto';
import { inspireFetch, recordInspireCacheHit } from './rateLimiter.js';
import {
  literatureArxivId, literatureDoi, literatureRecid, matchesLiteratureIdentity,
  normalizeLiteratureRecid, type LiteratureIdentity,
} from './literatureIdentity.js';
import { invalidProviderAnswer } from '../core/cache/externalApiCache.js';
import {
  INSPIRE_API_URL,
  McpError,
  type PaperSummary,
  type Paper,
  PaperSummarySchema,
  invalidParams,
  notFound,
  upstreamError,
  cleanMathTitle,
} from '@nullius/shared';
import {
  searchCache,
  cacheKey,
  isExpired,
  getPaperFromCache,
  setPaperToCache,
  getReferencesFromCache,
  setReferencesToCache,
  getPaperSummaryFromCache,
  batchSetPaperSummariesToCache,
  getAuthorBaiFromCache,
  setAuthorBaiToCache,
} from '../cache/memoryCache.js';

// ─────────────────────────────────────────────────────────────────────────────
// Global Concurrency Control (P3-2)
// ─────────────────────────────────────────────────────────────────────────────

/** Max concurrent API requests to prevent overwhelming the server */
const API_CONCURRENCY_LIMIT = 4;
const apiLimit = pLimit(API_CONCURRENCY_LIMIT);

/** Rate-limited and concurrency-controlled fetch */
function limitedFetch(url: string): Promise<Response> {
  return apiLimit(() => inspireFetch(url));
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const API_BASE = INSPIRE_API_URL;

// INSPIRE API limits (Reference: https://github.com/inspirehep/rest-api-doc)
const MAX_PAGE_SIZE = 1000;
const MAX_SEARCH_RESULTS = 10000;  // Technical limitation for search results

export interface Acquisition {
  source: 'memory' | 'network';
  url: string;
  fetched_at: string;
  /** Hash of the parsed JSON reserialized with JSON.stringify, not the HTTP bytes. */
  provider_json_sha256: string;
}

function acquisition(url: string, data: unknown): Acquisition {
  return {
    url, source: 'network', fetched_at: new Date().toISOString(),
    provider_json_sha256: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// API Field Configurations
// Reference: https://github.com/inspirehep/rest-api-doc
// Reference: zotero-inspire/src/modules/inspire/constants.ts
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Standard search fields - reduces response size by ~98%
 * Includes document_type for conference paper detection
 * Includes texkeys for BibTeX key lookup
 */
const API_FIELDS_SEARCH = [
  'control_number',
  'titles.title',
  'authors.full_name',
  'author_count',
  'collaborations.value',
  'publication_info',
  'earliest_date',
  'dois',
  'arxiv_eprints',
  'citation_count',
  'citation_count_without_self_citations',
  'publication_type',
  'document_type',  // For conference paper detection (tc:c)
  'texkeys',        // For BibTeX key lookup
].join(',');

/**
 * Minimal fields for citation count only (~200 bytes vs ~5KB)
 */
export const API_FIELDS_CITATIONS = 'control_number,citation_count,citation_count_without_self_citations';

/**
 * Fields for reference enrichment
 */
export const API_FIELDS_ENRICHMENT = [
  'control_number',
  'titles.title',
  'authors.full_name',
  'author_count',
  'collaborations.value',
  'publication_info',
  'earliest_date',
  'dois',
  'arxiv_eprints',
  'citation_count',
  'citation_count_without_self_citations',
  'texkeys',
  'publication_type',
  'document_type',
].join(',');

// ─────────────────────────────────────────────────────────────────────────────
// Response Types
// ─────────────────────────────────────────────────────────────────────────────

export interface SearchResult {
  acquisition?: Acquisition;
  total: number;
  papers: PaperSummary[];
  has_more: boolean;
  next_url?: string;
  /** A missing next URL does not by itself prove exhaustion. */
  coverage_incomplete?: boolean;
  warning?: string;
}

export interface SearchAllOptions {
  refresh?: boolean;
  sort?: string;
  /**
   * Page size. INSPIRE enforces `1..1000` (see rest-api-doc).
   * Default: 1000 (minimize API calls while staying within limits).
   */
  size?: number;
  /**
   * Maximum number of papers to accumulate.
   * Default: 10000 (INSPIRE technical cap; see rest-api-doc).
   */
  max_results?: number;
}

// INSPIRE API Response Types (internal use)
interface InspireSearchResponse {
  hits?: {
    hits?: InspireHit[];
    total?: number;
  };
  links?: {
    next?: string;
  };
}

export function validateInspireApiUrl(
  rawUrl: string,
  options?: { max_page_size?: number; require_path_prefix?: string }
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw invalidParams('next_url cannot be empty', { next_url: rawUrl });
  }

  const normalizePort = (u: URL): string => {
    if (u.port) return u.port;
    if (u.protocol === 'https:') return '443';
    if (u.protocol === 'http:') return '80';
    return '';
  };

  const hasPathPrefix = (pathname: string, prefixRaw: string): boolean => {
    const prefixTrimmed = prefixRaw.trim();
    if (!prefixTrimmed) return true;
    const prefix = prefixTrimmed.startsWith('/') ? prefixTrimmed : `/${prefixTrimmed}`;
    const normalized = prefix.replace(/\/+$/, '');
    if (!normalized) return true;
    return pathname === normalized || pathname.startsWith(`${normalized}/`);
  };

  const base = new URL(API_BASE);

  let url: URL;
  try {
    url = new URL(trimmed, base.origin);
  } catch {
    throw invalidParams('Invalid next_url', { next_url: rawUrl });
  }

  if (url.username || url.password) {
    throw invalidParams('next_url must not include URL credentials', { next_url: rawUrl });
  }

  if (url.protocol !== base.protocol || url.hostname !== base.hostname || normalizePort(url) !== normalizePort(base)) {
    throw invalidParams('next_url must have the same origin as INSPIRE API', {
      next_url: rawUrl,
      expected_origin: base.origin,
    });
  }

  const basePath = base.pathname.replace(/\/+$/, '');
  const allowedPrefix = `${basePath}/`;
  if (url.pathname !== basePath && !url.pathname.startsWith(allowedPrefix)) {
    throw invalidParams('next_url must point to INSPIRE API base path', {
      next_url: rawUrl,
      expected_prefix: allowedPrefix,
    });
  }

  const requiredPrefix = options?.require_path_prefix?.trim();
  if (requiredPrefix && !hasPathPrefix(url.pathname, requiredPrefix)) {
    throw invalidParams('next_url does not match required INSPIRE API endpoint', {
      next_url: rawUrl,
      required_path_prefix: requiredPrefix,
    });
  }

  const maxPageSize = options?.max_page_size;
  if (typeof maxPageSize === 'number') {
    const sizeParam = url.searchParams.get('size');
    if (sizeParam !== null) {
      const n = Number(sizeParam);
      if (!Number.isSafeInteger(n) || n <= 0 || url.searchParams.getAll('size').length !== 1) {
        throw invalidParams('next_url has invalid size parameter', { next_url: rawUrl, size: sizeParam });
      }
      if (n > maxPageSize) {
        throw invalidParams(`next_url size exceeds inline limit (${maxPageSize})`, {
          next_url: rawUrl,
          size: n,
          max: maxPageSize,
        });
      }
    }
  }

  return url;
}

interface InspireHit {
  id?: string;
  metadata?: InspireMetadata;
}

interface InspireMetadata {
  control_number?: number;
  titles?: { title?: string }[];
  authors?: { full_name?: string }[];
  author_count?: number;
  publication_info?: InspirePublicationInfo[];
  earliest_date?: string;
  dois?: { value?: string }[];
  arxiv_eprints?: { value?: string; categories?: string[] }[];
  citation_count?: number;
  citation_count_without_self_citations?: number;
  abstracts?: { value?: string }[];
  collaborations?: { value?: string }[];
  keywords?: { value?: string }[];
  references?: InspireReference[];
  // INSPIRE publication type (e.g., ['review'], ['lectures', 'review'])
  publication_type?: string[];
  // INSPIRE document type (e.g., ['article'], ['conference paper'])
  document_type?: string[];
  // BibTeX keys (e.g., ['Maldacena:1997re'])
  texkeys?: string[];
}

interface InspirePublicationInfo {
  journal_title?: string;
  journal_title_abbrev?: string;
  journal_volume?: string;
  volume?: string;
  artid?: string;
  article_number?: string;
  page_start?: string;
  pagination?: string;
  year?: number;
  material?: string;
}

// Inner reference data (used when accessing refWrapper.reference or refWrapper directly)
interface InspireReferenceData {
  control_number?: number;
  title?: { title?: string };
  titles?: { title?: string }[];
  label?: string;
  authors?: { full_name?: string }[];
  publication_info?: InspirePublicationInfo;
  dois?: string[];
  arxiv_eprint?: string;
  arxiv_eprints?: { value?: string }[];
}

interface InspireReference {
  record?: { '$ref'?: string };
  reference?: InspireReferenceData;
}

interface InspireAuthorResponse {
  id?: string;
  links?: { next?: string };
  hits?: {
    total?: number;
    hits?: { id?: string; metadata?: InspireAuthorMetadata }[];
  };
  metadata?: InspireAuthorMetadata;
}

interface InspireAuthorMetadata {
  control_number?: number;
  stub?: boolean;
  name?: {
    preferred_name?: string;
    value?: string;
    native_names?: string[];
    /** Other spellings and splittings of the name in use, as INSPIRE documents them. */
    name_variants?: string[];
    /** Previous names stored in the INSPIRE author schema (in "First Last" or "Last, First" form). */
    previous_names?: string[];
    numeration?: string;
  };
  ids?: { schema?: string; value?: string }[];
  positions?: {
    institution?: string;
    country?: string;
    rank?: string;
    current?: boolean;
  }[];
  advisors?: { name?: string; hidden?: boolean }[];
  arxiv_categories?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Helper Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Format publication info as journal string
 * Reference: zotero-inspire/src/modules/inspire/formatters.ts
 * e.g., "Phys. Rev. D 90 (2018) 015004"
 */
function formatPublicationInfo(info?: InspirePublicationInfo, fallbackYear?: string): string {
  if (!info) return '';
  const parts: string[] = [];

  // Normalize journal title: "Phys.Rev.D" → "Phys. Rev. D"
  const rawJournal = info.journal_title || info.journal_title_abbrev || '';
  const journal = rawJournal ? rawJournal.replace(/\.\s|\./g, '. ').trim() : '';
  const volume = info.journal_volume || info.volume || '';
  const artid = info.artid || info.article_number || '';
  const pageStart = info.page_start || info.pagination || '';

  if (journal) parts.push(journal);
  if (volume) parts.push(volume);

  // Normalize year to 4-digit format
  const normalizedYear = fallbackYear?.match(/\d{4}/)?.[0];
  const year = info.year ?? normalizedYear;
  if (year) parts.push(`(${year})`);

  if (artid) parts.push(artid);
  else if (pageStart) parts.push(pageStart);

  return parts.join(' ').trim();
}

/**
 * Build publication summary with arXiv tag
 * e.g., "Phys. Rev. D 90 (2018) 015004 [arXiv:1705.00141]"
 */
function buildPublicationSummary(pubInfo: InspirePublicationInfo[] | undefined, arxivId?: string, fallbackYear?: string): string | undefined {
  const parts: string[] = [];

  // Get main publication info (skip erratum)
  if (pubInfo?.length) {
    const mainInfo = pubInfo.find((p) => p.material !== 'erratum') || pubInfo[0];
    const journalStr = formatPublicationInfo(mainInfo, fallbackYear);
    if (journalStr) parts.push(journalStr);
  }

  // Add arXiv tag
  if (arxivId) {
    parts.push(`[arXiv:${arxivId}]`);
  }

  return parts.length > 0 ? parts.join(' ') : undefined;
}

function extractPaperSummary(hit: InspireHit): PaperSummary {
  const meta = hit.metadata || {};
  const recid = literatureRecid(hit);
  // Preserve every declared identifier when INSPIRE lists more than one.
  const dois = meta.dois?.map(d => d?.value).filter((value): value is string => typeof value === 'string' && !!value.trim());
  const arxivIds = meta.arxiv_eprints?.map(e => e?.value).filter((value): value is string => typeof value === 'string' && !!value.trim());

  // Extract arXiv ID
  const arxiv_id = arxivIds?.[0];

  // Extract DOI
  const doi = dois?.[0];

  // Extract publication info
  const publication_summary = buildPublicationSummary(meta.publication_info, arxiv_id, meta.earliest_date);

  // Build document access URLs
  const pdf_url = arxiv_id ? `https://arxiv.org/pdf/${arxiv_id}` : undefined;
  const source_url = arxiv_id ? `https://arxiv.org/e-print/${arxiv_id}` : undefined;
  const collaborations = meta.collaborations?.map((c) => c.value).filter((v): v is string => !!v) || [];

  const texkey = Array.isArray(meta.texkeys)
    ? meta.texkeys
      .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      .map(k => k.trim())
      .sort((a, b) => a.localeCompare(b))[0]
    : undefined;

  return {
    recid,
    arxiv_id,
    doi,
    ...(dois && dois.length > 1 ? { dois } : {}),
    ...(arxivIds && arxivIds.length > 1 ? { arxiv_ids: arxivIds } : {}),
    title: cleanMathTitle(meta.titles?.[0]?.title ?? '') || 'Untitled',
    authors: (meta.authors || []).slice(0, 10).map((a) => a.full_name || ''),
    author_count:
      typeof meta.author_count === 'number' && Number.isFinite(meta.author_count)
        ? meta.author_count
        : Array.isArray(meta.authors)
          ? meta.authors.length
          : undefined,
    collaborations: collaborations.length > 0 ? collaborations : undefined,
    year: meta.earliest_date ? parseInt(meta.earliest_date.slice(0, 4), 10) : undefined,
    earliest_date: meta.earliest_date,
    citation_count: meta.citation_count,
    citation_count_without_self_citations: meta.citation_count_without_self_citations,
    publication_summary,
    inspire_url: recid ? `https://inspirehep.net/literature/${recid}` : undefined,
    arxiv_url: arxiv_id ? `https://arxiv.org/abs/${arxiv_id}` : undefined,
    doi_url: doi ? `https://doi.org/${doi}` : undefined,
    pdf_url,
    source_url,
    // INSPIRE publication type for review detection
    publication_type: meta.publication_type,
    // INSPIRE document type for conference paper detection (tc:c)
    document_type: meta.document_type,
    // BibTeX keys (e.g., 'Maldacena:1997re')
    texkey,
    // arXiv primary category (e.g., 'hep-ph', 'hep-th')
    arxiv_primary_category: meta.arxiv_eprints?.[0]?.categories?.[0],
    // All arXiv categories (primary + cross-list)
    arxiv_categories: meta.arxiv_eprints?.[0]?.categories,
  } as PaperSummary;
}

// ─────────────────────────────────────────────────────────────────────────────
// Query Preprocessing for Morphological Variants
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Common adjective/noun pairs in HEP terminology
 * Maps adjective form to noun form for wildcard expansion
 */
const ADJECTIVE_NOUN_PAIRS: Record<string, string> = {
  hadronic: 'hadron',
  mesonic: 'meson',
  baryonic: 'baryon',
  leptonic: 'lepton',
  bosonic: 'boson',
  fermionic: 'fermion',
  gluonic: 'gluon',
  photonic: 'photon',
  pionic: 'pion',
  kaonic: 'kaon',
  charmed: 'charm',
  bottomed: 'bottom',
  strange: 'strangeness',
  exotic: 'exotica',
  pentaquark: 'pentaquark',
  tetraquark: 'tetraquark',
};

/**
 * Preprocess title search terms to handle morphological variants
 * Adds wildcards to cover singular/plural and adjective/noun forms
 *
 * Examples:
 *   "hadronic molecule" → "hadron* molecule*"
 *   "tetraquark state" → "tetraquark* state*"
 */
function preprocessTitleSearch(term: string): string {
  // Split into words
  const words = term.trim().split(/\s+/);

  const processed = words.map(word => {
    const lower = word.toLowerCase();

    // Skip if already has wildcard
    if (word.endsWith('*')) return word;

    // Check if it's an adjective form, convert to noun stem
    if (ADJECTIVE_NOUN_PAIRS[lower]) {
      return ADJECTIVE_NOUN_PAIRS[lower] + '*';
    }

    // Add wildcard to cover plural forms
    return word + '*';
  });

  return processed.join(' ');
}

/**
 * Preprocess search query to handle morphological variants in title searches
 * Only affects t: (title) operator
 */
export function preprocessQuery(query: string): string {
  // Match t: or title: followed by content (with or without quotes)
  // Pattern: t:word or t:"phrase" or t:(phrase)
  return query.replace(
    /\b(t|title):("?)([^"\s]+|[^"]+)\2/gi,
    (match, op, quote, content) => {
      // Don't process if content already has wildcards
      if (content.includes('*')) return match;

      // Process the content
      const processed = preprocessTitleSearch(content);

      // Return with or without quotes based on original
      if (quote) {
        return `${op}:${quote}${processed}${quote}`;
      }
      return `${op}:${processed}`;
    }
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// API Functions
// ─────────────────────────────────────────────────────────────────────────────

/** Two warnings of one search are both worth reading. */
function joinWarnings(first?: string, second?: string): string | undefined {
  return [first, second].filter(Boolean).join(' ') || undefined;
}

interface SearchOptions {
  sort?: string;
  size?: number;
  page?: number;
  arxiv_categories?: string;
  refresh?: boolean;
}

interface AuthorLookup {
  recid: string;
  url: string;
  source: 'memory' | 'network';
  outcome: 'resolved' | 'placeholder' | 'unresolved';
  bai?: string;
  fetched_at?: string;
  provider_json_sha256?: string;
}

export interface PreparedSearch {
  effective_query: string;
  resolution_warning?: string;
  author_lookups: AuthorLookup[];
}

/** Resolve once before consulting any literature cache, including on disk. */
export async function prepareSearch(query: string, refresh = false): Promise<PreparedSearch> {
  const author_lookups: AuthorLookup[] = [];
  const expanded = await expandAuthorRecordReferences(query, refresh, author_lookups);
  return { effective_query: preprocessQuery(expanded.query), resolution_warning: expanded.warning, author_lookups };
}

export function searchUrl(processedQuery: string, options?: SearchOptions): string {
  const params = new URLSearchParams({ q: processedQuery });
  if (options?.sort) params.set('sort', options.sort);
  if (options?.size !== undefined) {
    const size = options.size;
    if (!Number.isFinite(size) || !Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
      throw new Error(`Invalid size=${size}. INSPIRE API allows size=1..${MAX_PAGE_SIZE}.`);
    }
    params.set('size', String(size));
  }
  if (options?.page !== undefined) {
    const page = options.page;
    if (!Number.isFinite(page) || !Number.isInteger(page) || page < 1) {
      throw new Error(`Invalid page=${page}. page must be an integer >= 1.`);
    }
    params.set('page', String(page));
  }
  if (options?.arxiv_categories) params.set('arxiv_categories', options.arxiv_categories);
  // Add fields parameter to reduce response size
  params.set('fields', API_FIELDS_SEARCH);

  return `${API_BASE}/literature?${params}`;
}

async function readSearchPage(url: string): Promise<SearchResult & { acquisition: Acquisition }> {
  const response = await limitedFetch(url);
  if (!response.ok) throw upstreamError(`INSPIRE API error: ${response.status}`, { url, status: response.status });

  let data: InspireSearchResponse;
  try {
    data = await response.json() as InspireSearchResponse;
  } catch {
    throw invalidProviderAnswer('INSPIRE search returned invalid JSON', { url });
  }
  const hits = data?.hits?.hits;
  const total = data?.hits?.total;
  let next_url = data?.links?.next;
  if (!Array.isArray(hits) || typeof total !== 'number' || !Number.isSafeInteger(total) || total < hits.length
      || (data.links !== undefined && (!data.links || typeof data.links !== 'object' || Array.isArray(data.links)))
      || (next_url !== undefined && (typeof next_url !== 'string' || !next_url.trim() || hits.length === 0))) {
    throw invalidProviderAnswer('INSPIRE search returned missing or inconsistent hits, total or next link', { url });
  }
  if (next_url) {
    try {
      next_url = literaturePageUrl(next_url, { previous_url: url }).href;
    } catch (error) {
      if (error instanceof McpError && error.code === 'UPSTREAM_ERROR') throw error;
      throw invalidProviderAnswer('INSPIRE returned an invalid next page URL', { url, next_url });
    }
  }
  const papers = hits.map((hit, index) => {
    try {
      if (hit?.metadata && typeof hit.metadata === 'object' && !Array.isArray(hit.metadata)) {
        const paper = extractPaperSummary(hit);
        if (PaperSummarySchema.safeParse(paper).success) return paper;
      }
    } catch (error) {
      if (error instanceof McpError) throw error;
    }
    throw invalidProviderAnswer('INSPIRE search returned a malformed literature record', { url, index });
  });
  const params = new URL(url).searchParams;
  const offset = (Number(params.get('page') ?? 1) - 1) * Number(params.get('size') ?? 0);
  const unique = new Set(papers.map(paper => paper.recid).filter(Boolean)).size;
  const gap = unique < papers.length || (!next_url && offset + unique < total);
  return {
    total, papers, has_more: Boolean(next_url), next_url,
    ...(gap ? { coverage_incomplete: true } : {}),
    warning: joinWarnings(gap ? 'Incomplete INSPIRE page. Check record IDs and continuation before claiming coverage.' : undefined,
      total > MAX_SEARCH_RESULTS ? `Results exceed INSPIRE API limit (${MAX_SEARCH_RESULTS}). Consider narrowing your search.` : undefined),
    acquisition: acquisition(url, data),
  };
}

export async function search(query: string, options?: SearchOptions & { prepared?: PreparedSearch }): Promise<SearchResult> {
  const prepared = options?.prepared ?? await prepareSearch(query, options?.refresh);
  const url = searchUrl(prepared.effective_query, options);
  const key = cacheKey(url);
  const cached = options?.refresh ? undefined : searchCache.get(key);
  if (cached && !isExpired(cached.timestamp)) {
    recordInspireCacheHit();
    const { timestamp, ...page } = structuredClone(cached);
    return {
      ...page, acquisition: { ...page.acquisition, source: 'memory' },
      warning: joinWarnings(page.warning, prepared.resolution_warning),
    };
  }
  const page = await readSearchPage(url);
  searchCache.set(key, { ...structuredClone(page), timestamp: Date.now() });
  return { ...page, warning: joinWarnings(page.warning, prepared.resolution_warning) };
}

export function literaturePageUrl(nextUrl: string, options?: { previous_url?: string; max_page_size?: number }): URL {
  const requiredPrefix = `${new URL(API_BASE).pathname.replace(/\/+$/, '')}/literature`;
  const page = validateInspireApiUrl(nextUrl, {
    max_page_size: options?.max_page_size ?? MAX_PAGE_SIZE,
    require_path_prefix: requiredPrefix,
  });
  // Compare decoded parameters. Do not silently supply a missing query or
  // sort order, or assume the provider's default is the one requested.
  const previous = options?.previous_url ? new URL(options.previous_url).searchParams : undefined;
  if (previous) {
    const nextPage = page.searchParams.getAll('page');
    const nextSize = page.searchParams.getAll('size');
    const originalSize = previous.get('size');
    if (nextPage.length !== 1 || !/^[1-9]\d*$/.test(nextPage[0])
      || !Number.isSafeInteger(Number(nextPage[0])) || Number(nextPage[0]) !== Number(previous.get('page') ?? 1) + 1
      || nextSize.length > 1 || (originalSize && Number(nextSize[0]) !== Number(originalSize))) {
      throw invalidProviderAnswer('INSPIRE pagination must advance exactly one page without resizing', {
        previous_url: options?.previous_url, next_url: nextUrl,
      });
    }
  }
  for (const key of ['q', 'sort', 'arxiv_categories']) {
    const values = page.searchParams.getAll(key);
    const expected = previous?.get(key);
    if (values.length > 1 || (expected != null && values[0] !== expected)) {
      throw invalidProviderAnswer(`INSPIRE pagination drops, changes or repeats ${key}`, {
        previous_url: options?.previous_url, next_url: nextUrl,
      });
    }
  }
  return page;
}

export async function searchByUrl(
  nextUrl: string,
  options?: { max_page_size?: number }
): Promise<SearchResult> {
  return readSearchPage(literaturePageUrl(nextUrl, options).href);
}

/**
 * Fetch multiple pages for a search query (up to the INSPIRE technical limit).
 *
 * Notes:
 * - Keeps `size` constant across pages (page offset depends on size).
 * - Returns `has_more=true` when `total > papers.length` (i.e., truncated by budget/limit).
 */
export async function searchAll(
  query: string,
  options?: SearchAllOptions
): Promise<SearchResult> {
  const pageSizeRaw = options?.size ?? 1000;
  const pageSize = Math.min(1000, Math.max(1, Math.trunc(pageSizeRaw)));

  const maxResultsRaw = options?.max_results ?? MAX_SEARCH_RESULTS;
  const hardCap = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(maxResultsRaw)));

  const papers: PaperSummary[] = [];
  let total = 0;
  let warning: string | undefined;

  const prepared = await prepareSearch(query, options?.refresh);
  let providerHasMore = false;
  const maxPages = Math.ceil(MAX_SEARCH_RESULTS / pageSize) + 1;
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await search(query, { sort: options?.sort, size: pageSize, page, prepared, refresh: options?.refresh });
    if (page === 1) {
      total = res.total;
      warning = res.warning;
    }

    total = Math.max(total, res.total);
    papers.push(...res.papers);
    if (papers.length > total) throw invalidProviderAnswer('INSPIRE returned more rows than its total', { query, page });

    providerHasMore = res.has_more;
    if (!res.has_more) break;
    if (papers.length >= hardCap) break;
    if (res.papers.length === 0) break; // safety: avoid infinite loops on bad pagination
  }

  const sliced = papers.slice(0, hardCap);
  const unique = new Set(sliced.map(paper => paper.recid).filter(Boolean)).size;
  const has_more = providerHasMore || total > unique;
  if (unique < sliced.length) warning = joinWarnings(warning, `Only ${unique} distinct INSPIRE record numbers in ${sliced.length} rows.`);

  if (has_more && sliced.length >= hardCap && options?.max_results !== undefined) {
    warning = warning
      ? `${warning} Truncated to max_results=${hardCap} (total=${total}).`
      : `Truncated to max_results=${hardCap} (total=${total}).`;
  }

  return {
    total,
    papers: sliced,
    has_more,
    warning,
  };
}

async function fetchLiteratureRecord(url: string, identifiers: Record<string, string>): Promise<Response> {
  const response = await limitedFetch(url);
  if (response.ok) return response;

  const data = { url, status: response.status, ...identifiers };
  if (response.status === 404) {
    throw notFound(
      'No INSPIRE literature record found for this identifier. Search by title and author with inspire_search to identify the intended paper.',
      data,
    );
  }
  throw upstreamError(`INSPIRE API error: ${response.status}`, data);
}

type InspirePaper = Paper & LiteratureIdentity & { acquisition: Acquisition };

/** Check the complete identifier set before selecting a display DOI or e-print. */
async function readLiteraturePaper(
  url: string, expected: LiteratureIdentity, details: Record<string, string>,
): Promise<InspirePaper> {
  const response = await fetchLiteratureRecord(url, details);
  let data: InspireHit;
  try {
    data = await response.json() as InspireHit;
  } catch {
    throw invalidProviderAnswer('INSPIRE literature response is not valid JSON', { url, expected });
  }
  const original = data?.metadata;
  if (!original || typeof original !== 'object' || Array.isArray(original)) {
    throw invalidProviderAnswer('INSPIRE literature response lacks metadata', { url, expected });
  }
  const meta = { ...original };
  if ((meta.dois !== undefined && !Array.isArray(meta.dois))
      || (meta.arxiv_eprints !== undefined && !Array.isArray(meta.arxiv_eprints))) {
    throw invalidProviderAnswer('INSPIRE literature response contains malformed identifiers', { url, expected });
  }
  const recid = literatureRecid(data);
  const observed: LiteratureIdentity = {
    recid,
    dois: meta.dois?.map(d => d?.value).filter((s): s is string => typeof s === 'string'),
    arxiv_ids: meta.arxiv_eprints?.map(e => e?.value).filter((s): s is string => typeof s === 'string'),
  };
  if (response.redirected && expected.recid && recid && expected.recid !== recid) {
    observed.recid_redirect = { from: expected.recid, to: recid, url: response.url };
  }
  if (!matchesLiteratureIdentity(observed, expected)) {
    throw invalidProviderAnswer('INSPIRE literature identifiers are missing or conflict with the lookup', {
      url, expected, observed,
    });
  }
  const origin = acquisition(url, data);
  // Display the exact match first, keeping all alternative identifiers on record.
  if (expected.doi && meta.dois) {
    const doi = expected.doi.toLowerCase();
    const match = meta.dois.find(d => literatureDoi(d?.value)?.toLowerCase() === doi);
    if (match) meta.dois = [match, ...meta.dois.filter(d => d !== match)];
  }
  if (expected.arxiv_id && meta.arxiv_eprints) {
    const arxiv = expected.arxiv_id.toLowerCase();
    const match = meta.arxiv_eprints.find(e => literatureArxivId(e?.value)?.toLowerCase() === arxiv);
    if (match) meta.arxiv_eprints = [match, ...meta.arxiv_eprints.filter(e => e !== match)];
  }
  return {
    ...extractPaperSummary({ ...data, metadata: meta }),
    ...(observed.recid_redirect ? { recid_redirect: observed.recid_redirect } : {}),
    abstract: meta.abstracts?.[0]?.value,
    collaborations: meta.collaborations?.map(c => c.value).filter((v): v is string => !!v) || [],
    keywords: meta.keywords?.map(k => k.value).filter((v): v is string => !!v) || [],
    arxiv_categories: meta.arxiv_eprints?.[0]?.categories || [],
    acquisition: origin,
  };
}

export async function getPaper(raw: string): Promise<Paper> {
  const recid = normalizeLiteratureRecid(raw);
  if (!recid) throw invalidParams('Invalid INSPIRE literature record number', { recid: raw });
  const cached = getPaperFromCache(recid) as InspirePaper | undefined;
  if (cached?.acquisition && matchesLiteratureIdentity(cached, { recid })) {
    recordInspireCacheHit();
    return { ...structuredClone(cached), acquisition: { ...cached.acquisition, source: 'memory' } } as InspirePaper;
  }
  const paper = await readLiteraturePaper(`${API_BASE}/literature/${recid}`, { recid }, { recid });
  setPaperToCache(recid, structuredClone(paper));
  return paper;
}

export async function getByDoi(raw: string): Promise<Paper> {
  const doi = literatureDoi(raw);
  if (!doi) throw invalidParams('Invalid DOI', { doi: raw });
  return readLiteraturePaper(`${API_BASE}/doi/${encodeURIComponent(doi)}`, { doi }, { doi });
}

export async function getByArxiv(arxivId: string): Promise<Paper> {
  const normalized = literatureArxivId(arxivId);
  if (!normalized) {
    throw invalidParams('Invalid arXiv identifier. Use a bare ID or the arXiv: prefix.', {
      input_arxiv_id: arxivId, examples: ['2504.14997', 'hep-ph/0603175'],
    });
  }
  return readLiteraturePaper(`${API_BASE}/arxiv/${encodeURIComponent(normalized)}`, { arxiv_id: normalized }, {
    input_arxiv_id: arxivId, normalized_arxiv_id: normalized,
  });
}

/**
 * The metadata endpoint returns the full reference list. Only a complete
 * resolved list can answer a later request from cache (including a smaller
 * page). A missing field or a record mismatch cannot establish zero links.
 */
export async function getReferencePage(raw: string, size?: number): Promise<{
  papers: PaperSummary[];
  truncated_by_limit: boolean;
}> {
  const recid = normalizeLiteratureRecid(raw);
  if (!recid) throw invalidParams('Invalid INSPIRE literature record number', { recid: raw });
  const cached = getReferencesFromCache(recid);
  if (cached) {
    recordInspireCacheHit();
    return { papers: cached.slice(0, size), truncated_by_limit: size !== undefined && cached.length > size };
  }

  const url = `${API_BASE}/literature/${recid}?fields=metadata.references,metadata.control_number`;
  const response = await fetchLiteratureRecord(url, { recid });
  const data = await response.json() as InspireHit & { links?: { next?: string } };
  const refs = data?.metadata?.references;
  if (!Array.isArray(refs) || literatureRecid(data) !== recid) {
    throw invalidProviderAnswer('INSPIRE returned no reference list for the requested record', { url, recid });
  }

  const truncated = Boolean(data.links?.next) || (size !== undefined && refs.length > size);
  const result = refs.slice(0, size).map((refWrapper: InspireReference) => {
    const ref = (refWrapper?.reference ?? refWrapper ?? {}) as InspireReferenceData;
    // Never promote the numeric suffix of an unrelated URL to a literature
    // identifier. Keep contradictory or malformed references as unresolved.
    const link = refWrapper?.record?.$ref;
    const linked = typeof link === 'string' ? normalizeLiteratureRecid(
      /^https?:\/\/inspirehep\.net\/(?:api\/)?literature\/(\d+)\/?$/.exec(link)?.[1]
    ) : undefined;
    const control = normalizeLiteratureRecid(ref.control_number);
    const conflict = (link !== undefined && !linked) || (ref.control_number !== undefined && !control)
      || (linked && control && linked !== control);
    const refRecid = conflict ? '' : linked ?? control ?? '';

    // Build title from available data
    let title = ref.title?.title || ref.titles?.[0]?.title || ref.label;
    if (!title && ref.publication_info) {
      const pi = ref.publication_info;
      title = `${pi.journal_title || ''} ${pi.journal_volume || ''} (${pi.year || ''})`.trim();
    }
    if (typeof title !== 'string' || !title) title = 'Unknown';

    // Extract DOI
    const doi = Array.isArray(ref.dois) && ref.dois.length ? ref.dois[0] : undefined;

    // Build publication summary
    const arxiv_id = ref.arxiv_eprint || ref.arxiv_eprints?.[0]?.value;
    const publication_summary = buildPublicationSummary(
      ref.publication_info ? [ref.publication_info] : [],
      arxiv_id
    );

    return {
      recid: refRecid,
      title,
      authors: Array.isArray(ref.authors) ? ref.authors.slice(0, 5).map(a => a?.full_name || '') : [],
      author_count: Array.isArray(ref.authors) ? ref.authors.length : undefined,
      year: ref.publication_info?.year,
      arxiv_id,
      doi,
      publication_summary,
      inspire_url: refRecid ? `https://inspirehep.net/literature/${refRecid}` : undefined,
      arxiv_url: arxiv_id ? `https://arxiv.org/abs/${arxiv_id}` : undefined,
      doi_url: doi ? `https://doi.org/${doi}` : undefined,
    } as PaperSummary;
  });

  if (!truncated && result.every(paper => paper.recid)) setReferencesToCache(recid, result);
  return { papers: result, truncated_by_limit: truncated };
}

export async function getReferences(recid: string, size?: number): Promise<PaperSummary[]> {
  return (await getReferencePage(recid, size)).papers;
}

export async function getCitations(
  recid: string,
  options?: { sort?: string; size?: number; page?: number }
): Promise<SearchResult> {
  const id = normalizeLiteratureRecid(recid);
  if (!id) throw invalidParams('Invalid INSPIRE literature record number', { recid });
  return search(buildCitingQuery(id), options);
}

export async function getBibtex(recids: string[]): Promise<string> {
  // INSPIRE supports fetching multiple records in BibTeX format.
  // Practical constraints:
  // - `size` is limited (<= 1000) per API docs
  // - `q=recid:... or recid:...` URLs can exceed typical URL length limits if too many ids are included
  // So we batch requests and concatenate the BibTeX blocks.
  const cleaned = recids.map(r => r.trim()).filter(r => r.length > 0);
  const unique = [...new Set(cleaned)];
  if (unique.length === 0) return '';

  const BIBTEX_BATCH_SIZE = 50;
  const parts: string[] = [];

  for (let i = 0; i < unique.length; i += BIBTEX_BATCH_SIZE) {
    const batch = unique.slice(i, i + BIBTEX_BATCH_SIZE);
    const query = batch.map(id => `recid:${id}`).join(' or ');
    const url = `${API_BASE}/literature?q=${encodeURIComponent(query)}&size=${batch.length}&format=bibtex`;
    const response = await limitedFetch(url);

    if (!response.ok) {
      throw upstreamError(`INSPIRE API error: ${response.status}`, { url, status: response.status });
    }

    parts.push(await response.text());
  }

  return parts.join('\n\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch Operations
// ─────────────────────────────────────────────────────────────────────────────

const BATCH_SIZE = 25;

/**
 * Batch fetch paper summaries by recids
 * Uses "recid:1 or recid:2 ..." syntax for efficient batch queries
 * Results are cached for subsequent lookups
 */
export async function batchGetPapers(
  recids: string[],
  onBatchFailure?: (error: unknown) => void,
): Promise<PaperSummary[]> {
  const results = new Map<string, PaperSummary>();
  const uniqueRecids = [...new Set(recids.filter(Boolean).map(raw => {
    const id = normalizeLiteratureRecid(raw);
    if (!id) throw invalidParams('Invalid INSPIRE literature record number', { recid: raw });
    return id;
  }))];
  const pending = uniqueRecids.filter(id => {
    const cached = getPaperSummaryFromCache(id);
    if (!cached || cached.recid !== id) return true;
    recordInspireCacheHit();
    results.set(id, cached);
    return false;
  });

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const batch = pending.slice(i, i + BATCH_SIZE);
    const query = batch.map(id => `recid:${id}`).join(' or ');
    try {
      const { papers } = await search(query, { size: batch.length });
      if (papers.some(p => !p.recid || !batch.includes(p.recid))) {
        throw invalidProviderAnswer('INSPIRE returned an unexpected record in the batch', { batch });
      }
      batchSetPaperSummariesToCache(papers);
      for (const paper of papers) results.set(paper.recid!, paper);
    } catch (error) {
      if (!onBatchFailure) throw error;
      onBatchFailure(error);
    }
  }

  // Preserve the caller's ranking across unordered results and mixed cache hits.
  return uniqueRecids.map(id => results.get(id)).filter((p): p is PaperSummary => !!p);
}

// ─────────────────────────────────────────────────────────────────────────────
// Query Builder Helpers
// Reference: https://help.inspirehep.net/knowledge-base/inspire-paper-search/
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a query to find papers citing a specific paper
 * Uses refersto:recid:X syntax
 */
export function buildCitingQuery(recid: string): string {
  return `refersto:recid:${recid}`;
}

/**
 * Build a query to find papers by an author citing another author
 * Uses author:X refersto:author:Y syntax
 */
export function buildAuthorCitingAuthorQuery(authorBai: string, citedAuthorBai: string): string {
  return `author:${authorBai} refersto:author:${citedAuthorBai}`;
}

/**
 * Build a query for high-cited papers
 * Uses topcite:N+ syntax
 */
export function buildHighCitedQuery(minCitations: number, additionalQuery?: string): string {
  const base = `topcite:${minCitations}+`;
  return additionalQuery ? `${additionalQuery} and ${base}` : base;
}

/**
 * Build a query for papers in a date range
 * Uses date:YYYY->YYYY syntax
 */
export function buildDateRangeQuery(startYear: number, endYear: number, additionalQuery?: string): string {
  const dateRange = `date:${startYear}->${endYear}`;
  return additionalQuery ? `${additionalQuery} and ${dateRange}` : dateRange;
}

/**
 * Build a query excluding review papers
 * Uses not tc:r syntax
 */
export function excludeReviews(query: string): string {
  return `${query} not tc:r`;
}

/**
 * Build a query for conference papers only
 * Uses tc:c syntax
 */
export function buildConferencePapersQuery(topic: string): string {
  return `${topic} and tc:c`;
}

/**
 * Build a batch recid query with proper parentheses
 * Uses (recid:1 or recid:2 or ...) syntax for complex queries
 */
export function buildBatchRecidQuery(recids: string[]): string {
  if (recids.length === 0) return '';
  if (recids.length === 1) return `recid:${recids[0]}`;
  return `(${recids.map(id => `recid:${id}`).join(' or ')})`;
}

/**
 * Build a query for author + topic search
 * IMPORTANT: Must use 'and' operator between author and topic
 * Without 'and', INSPIRE treats the topic as part of the author name
 *
 * @param author - Author name or BAI (e.g., 'Witten' or 'E.Witten.1')
 * @param topic - Topic keywords
 * @param searchField - Search field type:
 *   - 'keyword' (k:) - searches in keywords field, broader than title
 *   - 'title' (t:) - searches in title only, more precise
 *   - 'fulltext' (ft:) - searches in full paper text, broadest
 * @returns Properly formatted query string
 *
 * @example
 * buildAuthorTopicQuery('Beane', 'entanglement suppression', 'keyword')
 * // Returns: 'a:Beane and k:entanglement suppression'
 */
export function buildAuthorTopicQuery(
  author: string,
  topic: string,
  searchField: 'keyword' | 'title' | 'fulltext' = 'keyword'
): string {
  const prefixMap = { keyword: 'k:', title: 't:', fulltext: 'ft:' };
  return `a:${author} and ${prefixMap[searchField]}${topic}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Author API
// ─────────────────────────────────────────────────────────────────────────────

/** How the identifier of an author lookup was read. */
export type AuthorIdentifierKind = 'bai' | 'orcid' | 'author_recid' | 'name';

/** One INSPIRE author record returned by an author lookup. */
export interface AuthorCandidate {
  recid?: number;
  /** INSPIRE author identifier; absent for records that were never assigned one. */
  bai?: string;
  /** Preferred display name ("First Last"), else the indexed "Last, First" form. */
  name: string;
  native_name?: string;
  orcid?: string;
  /**
   * INSPIRE creates placeholder records from bare name signatures. They carry
   * no curated name or affiliation and cannot tell people apart.
   */
  stub: boolean;
  inspire_url?: string;
  /** Current affiliations. */
  affiliations: { name: string; country?: string }[];
  positions: { institution: string; rank?: string; current?: boolean }[];
  advisors: string[];
  arxiv_categories?: string[];
  /** The record's name suffix (INSPIRE's `name.numeration`: Jr., Sr., a Roman numeral), when it has one. */
  numeration?: string;
  /** Literature records signed with this author's BAI; omitted when it could not be obtained. */
  paper_count?: number;
}

export interface AuthorResolution extends Partial<AuthorCandidate> {
  matched_by: AuthorIdentifierKind;
  query: string;
  /** Exactly one record was denoted, and nothing was left unexamined. Its fields are repeated at the top level. */
  resolved: boolean;
  /** More than one record was denoted, or the search was cut off. No author was chosen, so `bai` is absent. */
  ambiguous: boolean;
  /** The denoted records, at most `AUTHOR_CANDIDATE_LIMIT` of them. */
  candidates: AuthorCandidate[];
  /** How many denoted records are not listed in `candidates`. */
  omitted_candidates?: number;
  note?: string;
}

export interface AuthorPapersResult extends SearchResult {
  author: { bai: string; name: string; recid?: number; inspire_url?: string; stub?: boolean };
}

export interface GetAuthorOptions {
  /** Fetch the number of literature records signed with the resolved author's BAI. Default true. */
  countPapers?: boolean;
}

const AUTHOR_PAGE_URL_RE = /^https?:\/\/(?:www\.)?inspirehep\.net\/authors\/(\d+)\/?(?:[?#].*)?$/i;
/** Author record ids as typed: digit strings, zero padding included. */
const AUTHOR_RECID_RE = /^\d{1,12}$/;
/** Author searches read at most this many records for one query form. */
const AUTHOR_NAME_MAX_RECORDS = 100;
/** Paper counts are fetched for at most this many candidates of one name. */
const AUTHOR_COUNT_LIMIT = 5;
/** At most this many candidates of one name are listed; a bare family name can denote a hundred. */
const AUTHOR_CANDIDATE_LIMIT = 20;
/**
 * Letters that carry diacritics in names. The author search takes the
 * Elasticsearch query string syntax, in which `?` stands for any one
 * character, so a name asked with these letters as `?` reaches its records
 * whatever accents they carry.
 */
const ACCENTABLE_LETTERS = new Set([...'acdegilnorstuyz']);
/**
 * Fields of an author record read by searches that may return many records;
 * a record they denote is then read in full.
 */
const SLIM_AUTHOR_FIELDS = 'control_number,stub,name,ids';
/** At most this many distinct author record ids are resolved for one literature query. */
const AUTHOR_REFERENCE_LIMIT = 5;
/** At most this many query forms of one kind are sent to INSPIRE for one name. */
const AUTHOR_QUERY_LIMIT = 16;
/** Hard cap on author-search queries sent to INSPIRE for one name lookup (independent of word count; up to one additional batch hydration request may follow for slim matches). */
const AUTHOR_TOTAL_QUERY_LIMIT = 24;

/** A name split into given names and the family name. */
interface AuthorNameParts {
  /** Given names as typed. */
  first: string;
  /** Family name as typed. */
  last: string;
  /** The words of each as written, lowercased and folded; a hyphenated word is one word. */
  givenWords: string[];
  familyWords: string[];
  /** The given-name words as typed, case included. */
  givenRaw: string[];
  /** The name was typed as "Last, First", so the split is the caller's. */
  typedWithComma: boolean;
}

/**
 * One reading of the typed name: the words taken as the family name, and the
 * queries on that family name alone. `given-first` reads the typed words as
 * given names followed by the family name, `family-first` the other way round.
 */
type NameReadingOrder = 'given-first' | 'family-first';

interface NameReading {
  order: NameReadingOrder;
  words: string[];
  queries: string[];
}

/** Query forms for a typed name, in the order they are tried. */
interface AuthorQueryPlan {
  /** The name as typed, and with its initials dropped. */
  exact: string[];
  /** The whole typed name read as a family name. */
  whole: NameReading | null;
  /** The family name alone, longest reading first. */
  family: NameReading[];
}

/** Name suffixes that are no part of a given name; INSPIRE keeps them in a field of their own. */
const NAME_SUFFIXES = new Set(['jr', 'sr']);
/**
 * Roman-numeral suffixes, the documented values of INSPIRE's `name.numeration`
 * besides Jr. and Sr. They count only in upper case and without a period:
 * "Ii" is a family name, and "I." is an initial.
 */
const ROMAN_SUFFIXES = new Set(['i', 'ii', 'iii', 'iv', 'vi', 'vii', 'viii']);

/** Letters INSPIRE indexes in their ASCII spelling only. */
const NAME_TRANSLITERATION: Record<string, string> = {
  'ß': 'ss', 'ẞ': 'ss', 'ø': 'o', 'Ø': 'O', 'æ': 'ae', 'Æ': 'Ae', 'œ': 'oe', 'Œ': 'Oe',
  'ł': 'l', 'Ł': 'L', 'đ': 'dj', 'Đ': 'Dj', 'ð': 'd', 'Ð': 'D', 'þ': 'th', 'Þ': 'Th',
  'ı': 'i', 'İ': 'I',
};

function foldName(part: string): string {
  return part.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[ßøæœłđðþı]/g, (letter) => NAME_TRANSLITERATION[letter]);
}

/**
 * The ASCII spelling of a name: such letters transliterated and decomposable
 * accents dropped, as a record may store either. Empty when there is none.
 */
function transliterateName(part: string): string {
  const spelled = part
    .replace(/[ßẞøØæÆœŒłŁđĐðÐþÞıİ]/g, (letter) => NAME_TRANSLITERATION[letter])
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  return spelled === part ? '' : spelled;
}

/** Words: whitespace separates them; periods and commas are kept, as they mark initials. */
function nameWords(part: string): string[] {
  return foldName(part).split(/\s+/).filter(Boolean);
}

function wordTokens(words: string[]): string[] {
  return words.flatMap((word) => word.split(/[^\p{L}\p{N}']+/u)).filter(Boolean);
}

/** A word without the period or comma that may follow it. */
function bareWord(word: string): string {
  return foldName(word).replace(/[.,]+$/, '');
}

/** Words compared the way INSPIRE compares them: a hyphen separates words as well. */
function wordKey(words: string[]): string[] {
  return words.flatMap((word) => bareWord(word).split('-')).filter(Boolean);
}

function endsWithWords(words: string[], tail: string[]): boolean {
  return tail.length <= words.length && tail.every((word, i) => words[words.length - tail.length + i] === word);
}

function isSuffixWord(word: string): boolean {
  const trimmed = word.trim();
  const bare = bareWord(trimmed);
  if (NAME_SUFFIXES.has(bare)) return true;
  return ROMAN_SUFFIXES.has(bare) && trimmed === trimmed.toUpperCase() && !trimmed.includes('.');
}

/** The words with any trailing name suffix removed; a lone word is never removed. */
function withoutTrailingSuffix(words: string[]): string[] {
  const kept = [...words];
  while (kept.length > 1 && isSuffixWord(kept[kept.length - 1])) kept.pop();
  return kept;
}

function splitAuthorName(first: string, last: string, typedWithComma: boolean): AuthorNameParts {
  return {
    first,
    last,
    givenWords: nameWords(first),
    familyWords: nameWords(last),
    givenRaw: first.trim().split(/\s+/).filter(Boolean),
    typedWithComma,
  };
}

/**
 * Split a name into given names and the family name, without a name suffix.
 * Both "First Last" and "Last, First" are accepted, and so is INSPIRE's own
 * "Last, First, Jr." (or "Last, First Jr."); the family name before a comma
 * is never taken for a suffix, and a lone word is neither. A name without a
 * comma in that role takes its last word as the family name, which the queries
 * and the matching then allow to be wrong.
 */
function parseAuthorName(raw: string): AuthorNameParts {
  // Quotes and backslashes would end or escape the phrase of an INSPIRE query.
  const cleaned = raw.replace(/["\\]/g, ' ').trim().replace(/\s+/g, ' ');
  const segments = cleaned.split(',').map((segment) => segment.trim()).filter(Boolean);
  const givenSegments = segments.slice(1).filter((segment) => !isSuffixWord(segment));
  if (segments.length >= 2 && givenSegments.length > 0) {
    const given = withoutTrailingSuffix(givenSegments.join(' ').split(' ').filter(Boolean));
    const family = withoutTrailingSuffix(segments[0].split(' ').filter(Boolean));
    return splitAuthorName(given.join(' '), family.join(' '), true);
  }
  const words = withoutTrailingSuffix(segments.join(' ').split(' ').filter(Boolean));
  const last = words.pop() ?? '';
  return splitAuthorName(words.join(' '), last, false);
}

function isInitialPart(part: string, hasDot: boolean): boolean {
  return part.length === 1 && (hasDot || part === part.toUpperCase());
}

/** Capitals written without periods, as "ZH" or "ZH.", may stand for one initial each. */
const JOINED_CAPITALS_RE = /^([\p{Lu}]{2,3})\.?$/u;

interface GivenTokens {
  tokens: string[];
  /** For each token, whether the typed word makes it an initial: a single letter with a period in its word, or in upper case. */
  initials: boolean[];
}

function typedWordTokens(foldedWord: string, rawWord: string): GivenTokens {
  const rawParts = rawWord.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
  return {
    tokens: wordTokens([foldedWord]),
    initials: rawParts.map((part) => {
      const bare = part.replace(/[.,]+$/, '');
      return bare.length === 1 && (rawWord.includes('.') || bare === bare.toUpperCase());
    }),
  };
}

/** At most this many readings of typed given names are formed, so that a name of many capital groups stays cheap. */
const GIVEN_READINGS_LIMIT = 32;

/**
 * The readings of typed given names as tokens. A word of capitals without
 * periods reads as the word itself, and also as one initial per letter; the
 * readings combine these choices for every such word, so that either kind of
 * record can be matched.
 */
function givenTokenReadings(folded: string[], raw: string[]): GivenTokens[] {
  let readings: GivenTokens[] = [{ tokens: [], initials: [] }];
  folded.forEach((word, i) => {
    const typed = typedWordTokens(word, raw[i] ?? '');
    const alternatives: GivenTokens[] = [typed];
    const run = JOINED_CAPITALS_RE.exec(raw[i] ?? '');
    const letters = run ? [...run[1]].map((letter) => foldName(letter)).filter(Boolean) : [];
    if (letters.length > 0) alternatives.push({ tokens: letters, initials: letters.map(() => true) });
    if (readings.length * alternatives.length > GIVEN_READINGS_LIMIT) alternatives.pop();
    readings = readings.flatMap((reading) => alternatives.map((alternative) => ({
      tokens: [...reading.tokens, ...alternative.tokens],
      initials: [...reading.initials, ...alternative.initials],
    })));
  });
  return readings;
}

/**
 * A written word that abbreviates given names: one of its dot- or
 * hyphen-separated parts is a single letter, as "M.", "M.E.", "K.-L." or
 * "Kai-L.". A single letter counts only with a period or in upper case, so
 * that a lowercase conjunction such as the "y" of "Cruz y Cruz" is not one,
 * and a particle such as "'t" is not one either.
 */
function isInitialWord(word: string): boolean {
  if (word.includes("'")) return false;
  return word.split(/[.\-\s]+/u).filter(Boolean).some((part) => isInitialPart(part, word.includes('.')));
}

/** Whether the first given name begins with an initial (e.g. "M.", "M.E.", "U.-G.", not "Kai-L."). */
function firstGivenIsAbbreviated(first: string): boolean {
  const word = first.trim().split(/\s+/)[0];
  if (JOINED_CAPITALS_RE.test(word)) return true;
  if (!word || word.includes("'")) return false;
  const token = word.split(/[.\-\s]+/u).filter(Boolean)[0];
  return token !== undefined && isInitialPart(token, word.includes('.'));
}

/** Contiguous leading spelled given names before the first initial; a hyphenated word keeps its spelled prefix. */
/** Whether, under a reading of the leading typed words as the family name, the first given name after them is an initial. */
function familyFirstGivenIsAbbreviated(query: AuthorNameParts): boolean {
  if (query.typedWithComma) return false;
  const words = `${query.first} ${query.last}`.trim().split(/\s+/).filter(Boolean);
  for (let n = 1; n <= Math.min(FAMILY_NAME_MAX_WORDS, words.length - 1); n += 1) {
    if (firstGivenIsAbbreviated(words.slice(n).join(' '))) return true;
  }
  return false;
}

function leadingSpelledGiven(given: string[]): string[] {
  const prefix: string[] = [];
  for (const word of given) {
    if (JOINED_CAPITALS_RE.test(word)) break;
    if (!isInitialWord(word)) {
      prefix.push(word);
      continue;
    }
    for (const part of word.split(/[.\-\s]+/u).filter(Boolean)) {
      if (isInitialPart(part, word.includes('.'))) break;
      prefix.push(part);
    }
    break;
  }
  return prefix;
}

interface NameForm {
  given: string[];
  familyWords: string[];
}

function nameForm(value: string, preferredName: string): NameForm {
  const parsed = parseAuthorName(value || preferredName || '');
  return { given: wordTokens(parsed.givenWords), familyWords: parsed.familyWords };
}

/**
 * Whether a typed name denotes a record under the split of the record's
 * names. The typed family name must be the record's whole family name,
 * compared as INSPIRE compares words, so that a compound typed with a space
 * still denotes the record; a name typed with a comma states its family name,
 * which then has to be exactly the record's. The typed given names that
 * remain must agree with the record's from the first one on, an initial
 * standing for any name and later given names being omissible; an initial of
 * the record's never stands for a typed full name. A typed name that is the
 * family name alone matches as well, but only when nothing in it says it is
 * more than that: a comma states a split, and a family name holds no initial;
 * and then the words must be the record's as written.
 */
function nameDenotesForm(query: AuthorNameParts, form: NameForm): boolean {
  const typed = [...query.givenWords, ...query.familyWords];
  const familyKey = wordKey(form.familyWords);
  if (familyKey.length === 0 || typed.length === 0) return false;

  if (query.givenWords.length === 0 || (!query.typedWithComma && !query.givenRaw.some(isInitialWord))) {
    if (endsWithWords(form.familyWords, typed)) return true;
  }

  // The family name is the last k typed words; a comma fixes k.
  const splits = query.typedWithComma
    ? [query.familyWords.length]
    : Array.from({ length: typed.length - 1 }, (_, i) => typed.length - 1 - i);
  return splits.some((k) => {
    if (k < 1 || k > typed.length || wordKey(typed.slice(-k)).join(' ') !== familyKey.join(' ')) return false;
    const givenWords = typed.slice(0, -k);
    // The typed given words in their order, as typed; the raw words tell capitals from a name.
    const rawGiven = query.typedWithComma ? query.givenRaw : query.givenRaw.slice(0, givenWords.length);
    return givenTokenReadings(givenWords, rawGiven).some(({ tokens, initials }) => givenNamesDenote(tokens, initials, form.given));
  });
}

/**
 * Whether the typed name is the record's preferred name. Its given names are
 * the preferred name's, a hyphen among them counting as the boundary between
 * two words as it does in INSPIRE's own matching; an index may join the parts
 * of a hyphenated given name into one word. The record's family name is the
 * typed words at their end or, without a comma, at their start, in the same
 * place as in the preferred name: some names are written family name first,
 * and some records are indexed under two family names while publishing under
 * the first. A comma states the family name: it then has to be the whole
 * span of the record's family name that ends the preferred name, so that the
 * first word of a compound family name does not pass for a given name.
 */
function denotesPreferredName(query: AuthorNameParts, form: NameForm, preferredName: string): boolean {
  const typed = [...query.givenWords, ...query.familyWords];
  const preferred = withoutTrailingSuffix(preferredName.trim().split(/\s+/).filter(Boolean));
  const familyKey = wordKey(form.familyWords);
  const key = (words: string[]): string[] => wordKey(words);
  const same = (a: string[], b: string[]): boolean => a.join(' ') === b.join(' ');
  // A leading or trailing part of the family name, hyphen or space apart.
  const isEdge = (words: string[]): boolean => words.length > 0
    && (same(words, familyKey.slice(0, words.length)) || same(words, familyKey.slice(-words.length)));

  // Whether the last (or first) n typed words are the family name, standing in the same place of the preferred name, the other typed words being its given names. Returns the matched span length in `preferred`, or 0.
  const familyStands = (n: number, atStart: boolean): number => {
    const typedSpan = key(atStart ? typed.slice(0, n) : typed.slice(-n));
    if (!isEdge(typedSpan)) return 0;
    const typedGiven = key(atStart ? typed.slice(n) : typed.slice(0, -n));
    if (typedGiven.length === 0) return 0;
    // The preferred name may write the family name with another number of words, a hyphen for a space.
    for (let k = 1; k < preferred.length; k += 1) {
      if (same(typedSpan, key(atStart ? preferred.slice(0, k) : preferred.slice(-k)))
        && givenNamesDenote(typedGiven, typedGiven.map(() => false), key(atStart ? preferred.slice(k) : preferred.slice(0, -k)), true)) return k;
    }
    return 0;
  };

  if (query.typedWithComma) {
    const n = query.familyWords.length;
    const matched = n >= 1 && n < typed.length ? familyStands(n, false) : 0;
    if (matched === 0) return false;
    // No longer span of the family name may end the preferred name.
    for (let k = matched + 1; k < preferred.length; k += 1) {
      if (isEdge(key(preferred.slice(-k)))) return false;
    }
    return true;
  }
  for (let n = 1; n < typed.length; n += 1) {
    if (familyStands(n, false) > 0 || familyStands(n, true) > 0) return true;
  }
  return false;
}

/**
 * Whether the typed name is the record's preferred name with the family name
 * typed first, as East Asian names often are: the typed words that are the
 * family name stand at the start of the typed name and at the end of the
 * preferred name, with the same given names after and before them.
 */
/**
 * The readings of a name typed family name first: its first n words as the
 * family name, when they are the record's whole family name, and the given
 * names after them, an initial standing for a name and later names being
 * omissible.
 */
function familyFirstReadings(query: AuthorNameParts, form: NameForm): { family: string[]; tokens: string[]; initials: boolean[] }[] {
  if (query.typedWithComma) return [];
  const typed = [...query.givenWords, ...query.familyWords];
  const familyKey = wordKey(form.familyWords).join(' ');
  const readings: { family: string[]; tokens: string[]; initials: boolean[] }[] = [];
  for (let n = 1; n < typed.length; n += 1) {
    const typedFamily = wordKey(typed.slice(0, n));
    if (familyKey !== typedFamily.join(' ')) continue;
    // The given names after the family name, as typed; the last typed word is the family name of the plain reading.
    const rawGiven = typed.slice(n).map((_word, i) => (n + i < query.givenWords.length ? query.givenRaw[n + i] ?? '' : query.last));
    for (const given of givenTokenReadings(typed.slice(n), rawGiven)) {
      if (given.tokens.length > 0) readings.push({ family: typedFamily, tokens: given.tokens, initials: given.initials });
    }
  }
  return readings;
}

/**
 * Whether typed given names agree with a record's from the first one on: a
 * typed token equals a record token, a hyphen inside a token counting for
 * nothing; a typed initial stands for any record token; and one token may be
 * the joining of two on the other side, since "Zhenhao", "Zhen Hao" and
 * "Zhen-Hao" are one name spelled three ways. Later record names may be left
 * out unless `whole` is set.
 */
function givenNamesDenote(tokens: string[], initials: boolean[], given: string[], whole = false): boolean {
  const typed = tokens.map((token) => token.replace(/-/g, ''));
  const record = given.map((token) => token.replace(/-/g, ''));
  const match = (i: number, j: number): boolean => {
    if (i === typed.length) return !whole || j === record.length;
    if (j >= record.length) return false;
    const token = typed[i];
    if (initials[i] && token.length === 1) {
      // One initial stands for one record given name.
      return record[j].startsWith(token) && match(i + 1, j + 1);
    }
    if (token === record[j] && match(i + 1, j + 1)) return true;
    // A joined full given name equals two spelled given-name parts on the other side, never two single-letter initials.
    if (j + 1 < record.length && record[j].length > 1 && record[j + 1].length > 1 && token === record[j] + record[j + 1] && match(i + 1, j + 2)) return true;
    if (i + 1 < typed.length && !initials[i + 1] && token.length > 1 && typed[i + 1].length > 1 && token + typed[i + 1] === record[j] && match(i + 2, j + 1)) return true;
    return false;
  };
  return typed.length > 0 && record.length > 0 && match(0, 0);
}

/**
 * Whether a name typed family name first denotes the record by the split of
 * its own index: the typed family name is the record's, and the typed given
 * names after it agree with the record's. Many records carry no preferred
 * name, so their index alone has to settle this reading.
 */
function denotesByFamilyFirstIndex(query: AuthorNameParts, form: NameForm): boolean {
  return familyFirstReadings(query, form).some(({ tokens, initials }) => givenNamesDenote(tokens, initials, form.given));
}

/**
 * Whether a name typed family name first is the record's preferred name,
 * written given name first: the typed words that are the family name stand at
 * the start of the typed name and at the end of the preferred name, with the
 * same given names after and before them.
 */
function denotesByFamilyFirstTyped(query: AuthorNameParts, form: NameForm, preferredName: string): boolean {
  const preferred = withoutTrailingSuffix(preferredName.trim().split(/\s+/).filter(Boolean));
  const key = (words: string[]): string[] => wordKey(words);
  const same = (a: string[], b: string[]): boolean => a.join(' ') === b.join(' ');
  return familyFirstReadings(query, form).some(({ family, tokens, initials }) => {
    for (let k = 1; k < preferred.length; k += 1) {
      if (same(family, key(preferred.slice(-k))) && givenNamesDenote(tokens, initials, key(preferred.slice(0, -k)))) return true;
    }
    return false;
  });
}

/**
 * The readings under which a typed name denotes a record. The split of its
 * "Last, First" index decides; the record's preferred name matters when the
 * typed name is it, since some names are written family name first or under
 * one of two family names; a name typed family name first matches as well a
 * record whose preferred name is written given name first.
 */
/**
 * Whether a typed name denotes a record, under which readings, and whether
 * that is through a name variant or a previous name. INSPIRE stores
 * `name.name_variants` as "Last, First" like `name.value`, whereas
 * `name.previous_names` holds both "First Last" and "Last, First" forms; a
 * comma-formatted entry is matched only against index-style readings so it
 * never inverts given-first and family-first order.
 */
function authorReadings(
  metadata: InspireAuthorMetadata,
  query: AuthorNameParts,
): { denotes: boolean; familyFirstOnly: boolean; viaVariant: boolean; viaPreviousName: boolean } {
  const { preferred_name: preferredName, value, name_variants: variants, previous_names: previousNames } = metadata.name ?? {};
  const form = nameForm(value ?? '', preferredName ?? '');
  if (nameDenotesForm(query, form)) return { denotes: true, familyFirstOnly: false, viaVariant: false, viaPreviousName: false };
  if (preferredName && value && denotesPreferredName(query, form, preferredName)) {
    return { denotes: true, familyFirstOnly: false, viaVariant: false, viaPreviousName: false };
  }
  const familyFirst = denotesByFamilyFirstIndex(query, form)
    || Boolean(preferredName && value && denotesByFamilyFirstTyped(query, form, preferredName));
  if (familyFirst) return { denotes: true, familyFirstOnly: true, viaVariant: false, viaPreviousName: false };

  const matchAlternate = (rawEntry: string): { denotes: boolean; familyFirstOnly: boolean } => {
    const entry = rawEntry.replace(/^NOTE:\s*/i, '').trim();
    if (!entry) return { denotes: false, familyFirstOnly: false };
    const entryForm = nameForm(entry, '');
    const hasComma = entry.includes(',');
    if (nameDenotesForm(query, entryForm) || (!hasComma && denotesPreferredName(query, entryForm, entry))) {
      return { denotes: true, familyFirstOnly: false };
    }
    if (denotesByFamilyFirstIndex(query, entryForm) || (!hasComma && denotesByFamilyFirstTyped(query, entryForm, entry))) {
      return { denotes: true, familyFirstOnly: true };
    }
    return { denotes: false, familyFirstOnly: false };
  };

  for (const variant of variants ?? []) {
    const hit = matchAlternate(variant);
    if (hit.denotes) return { ...hit, viaVariant: true, viaPreviousName: false };
  }
  for (const previous of previousNames ?? []) {
    const hit = matchAlternate(previous);
    if (hit.denotes) return { ...hit, viaVariant: false, viaPreviousName: true };
  }
  return { denotes: false, familyFirstOnly: false, viaVariant: false, viaPreviousName: false };
}

/**
 * Whether any typed word matches a word of the record's stored names only
 * after accent or transliteration folding (never verbatim in NFC lowercase).
 * Hyphenation, spacing, and initials do not trigger an accent mismatch.
 */
function differsInAccents(query: AuthorNameParts, metadata: InspireAuthorMetadata): boolean {
  const fold = (text: string): string => (transliterateName(text) || text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const tokensOf = (text: string): string[] => {
    const nfc = text.normalize('NFC').toLowerCase();
    const raw = nfc.split(/[^\p{L}\p{N}']+/u).filter((word) => word.length > 1);
    const joined = nfc.split(/\s+/).filter((chunk) => chunk.includes('-'))
      .map((chunk) => chunk.replace(/-/g, '').replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, ''))
      .filter((word) => word.length > 1);
    const pairs: string[] = [];
    for (let i = 0; i + 1 < raw.length; i += 1) pairs.push(raw[i] + raw[i + 1]);
    return [...new Set([...raw, ...joined, ...pairs])];
  };
  const recordRaw = new Set<string>();
  const recordByFolded = new Map<string, Set<string>>();
  const recordNames = [
    metadata.name?.value,
    metadata.name?.preferred_name,
    ...(metadata.name?.name_variants ?? []),
    ...(metadata.name?.previous_names ?? []),
  ].filter((name): name is string => Boolean(name));
  for (const name of recordNames) {
    for (const token of tokensOf(name)) {
      recordRaw.add(token);
      const folded = fold(token);
      const bucket = recordByFolded.get(folded);
      if (bucket) bucket.add(token);
      else recordByFolded.set(folded, new Set([token]));
    }
  }
  for (const word of tokensOf(`${query.first} ${query.last}`)) {
    if (recordRaw.has(word)) continue;
    const matches = recordByFolded.get(fold(word));
    if (matches && [...matches].some((candidate) => candidate !== word)) return true;
  }
  return false;
}

/**
 * The letters of a typed word that carry diacritics replaced by `?`; a word
 * whose letters could all carry an accent keeps its first letter, so that it
 * does not match any word of its length.
 */
function accentMasked(part: string): string {
  const letters = [...part];
  const keepFirst = letters.every((letter) => ACCENTABLE_LETTERS.has(letter.toLowerCase()));
  return letters.map((letter, i) => (ACCENTABLE_LETTERS.has(letter.toLowerCase()) && !(keepFirst && i === 0) ? '?' : letter)).join('');
}

/** The words of a typed name as the accent-insensitive query uses them: transliterated, without initials. */
function accentWords(word: string): string[] {
  return (transliterateName(word) || word).split(/[^\p{L}\p{N}']+/u).filter((part) => part.length >= 2);
}

/**
 * The Elasticsearch query that reaches every record whose name differs from
 * the typed words in accents only: each word is asked with the letters that
 * carry diacritics as `?`, hyphen-split parts and separate words are required
 * together with `AND`, across `name.value`, `name.name_variants`, and
 * `name.previous_names`. Initials are left out, and queries with fewer than
 * two spelled words (or more than `TYPED_NAME_MAX_WORDS`) are skipped to avoid
 * slow bare-surname wildcard scans.
 */
function accentInsensitiveQuery(query: AuthorNameParts): string | null {
  const groups = `${query.first} ${query.last}`.trim().split(/\s+/).filter(Boolean)
    .map((word) => accentWords(word))
    .filter((words) => words.length > 0)
    .map((words) => `(${words.map(accentMasked).join(' AND ')})`);
  if (groups.length < 2 || groups.length > TYPED_NAME_MAX_WORDS) return null;
  const expression = `(${groups.join(' AND ')})`;
  return `name.value:${expression} OR name.name_variants:${expression} OR name.previous_names:${expression}`;
}

/** At most this many (preferred, indexed) phrase pairs are asked of INSPIRE in one request. */
const PHRASE_ALTERNATIVES_LIMIT = 12;
/** At most this many split/join phrase batches are emitted for one author lookup. */
const SPLIT_QUERY_LIMIT = 2;

/**
 * Exact-phrase queries that bridge joined vs hyphenated/spaced given names in
 * both directions: INSPIRE indexes "Zhen-Hao" as two words and "Zhenhao" as
 * one, so no single phrase matches both.
 * - Hyphenated given words are also asked joined ("Zhen-Hao" -> "ZhenHao").
 * - Adjacent spelled given words are also asked joined ("Zhen Hao" -> "ZhenHao").
 * - Single unhyphenated 5–8 letter given words are also asked split into two words.
 * With a comma, the family name is fixed and never split; without a comma, both
 * given-first and family-first readings are tried.
 */
function splitPhraseQueries(query: AuthorNameParts): string[] {
  const words = `${query.first} ${query.last}`.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > TYPED_NAME_MAX_WORDS) return [];

  const pairs: { preferred: string; indexed: string }[] = [];
  const seen = new Set<string>();
  const addPair = (family: string, given: string): void => {
    const cleanFamily = family.replace(/["\\]/g, '').trim();
    const cleanGiven = given.replace(/["\\]/g, '').trim();
    if (!cleanFamily || !cleanGiven) return;
    const preferred = `"${cleanGiven} ${cleanFamily}"`;
    const indexed = `"${cleanFamily}, ${cleanGiven}"`;
    const key = `${preferred}\0${indexed}`;
    if (!seen.has(key)) {
      seen.add(key);
      pairs.push({ preferred, indexed });
    }
  };

  const transformGiven = (family: string, givenWords: string[]): void => {
    if (givenWords.length === 0) return;
    // 1. Reverse-join hyphenated given words ("Zhen-Hao" -> "ZhenHao").
    givenWords.forEach((word, index) => {
      if (!word.includes('-')) return;
      const joined = (transliterateName(word) || word).replace(/-/g, '');
      if (joined.length >= 2) {
        const next = givenWords.map((w, i) => (i === index ? joined : w));
        addPair(family, next.join(' '));
      }
    });
    // 2. Reverse-join adjacent space-separated given words ("Zhen Hao" -> "ZhenHao").
    for (let i = 0; i + 1 < givenWords.length; i += 1) {
      const a = givenWords[i];
      const b = givenWords[i + 1];
      if (/[-'.]/.test(a) || /[-'.]/.test(b)) continue;
      if (a.length < 2 || a.length > 6 || b.length < 2 || b.length > 6 || a.length + b.length > 10) continue;
      const joined = `${transliterateName(a) || a}${transliterateName(b) || b}`;
      const next = [...givenWords.slice(0, i), joined, ...givenWords.slice(i + 2)];
      addPair(family, next.join(' '));
    }
    // 3. Split single unhyphenated 5–8 letter given words ("Zhenhao" -> "Zhen hao", etc.).
    givenWords.forEach((word, index) => {
      if (/[-'.]/.test(word)) return;
      const parts = accentWords(word);
      if (parts.length !== 1) return;
      const part = parts[0];
      if (part.length < 5 || part.length > 8) return;
      for (let at = 2; at <= part.length - 2; at += 1) {
        const next = givenWords.map((w, i) => (i === index ? `${part.slice(0, at)} ${part.slice(at)}` : w));
        addPair(family, next.join(' '));
      }
    });
  };

  if (query.typedWithComma) {
    const family = query.last.trim();
    const givenWords = query.first.trim().split(/\s+/).filter(Boolean);
    transformGiven(family, givenWords);
  } else {
    // Given-first reading: allow multi-word family names for short inputs.
    const maxFamily = Math.min(FAMILY_NAME_MAX_WORDS, words.length - 1);
    for (let familyLen = 1; familyLen <= maxFamily; familyLen += 1) {
      const splitAt = words.length - familyLen;
      transformGiven(words.slice(splitAt).join(' '), words.slice(0, splitAt));
    }
    // Family-first reading: first word as family name.
    transformGiven(words[0], words.slice(1));
  }

  const queries: string[] = [];
  for (let i = 0; i < pairs.length && queries.length < SPLIT_QUERY_LIMIT; i += PHRASE_ALTERNATIVES_LIMIT) {
    const group = pairs.slice(i, i + PHRASE_ALTERNATIVES_LIMIT);
    const preferred = group.map((p) => p.preferred);
    const indexed = group.map((p) => p.indexed);
    const previous = [...new Set([...preferred, ...indexed])];
    queries.push(
      `name.preferred_name:(${preferred.join(' OR ')}) OR name.value:(${indexed.join(' OR ')}) OR name.name_variants:(${indexed.join(' OR ')}) OR name.previous_names:(${previous.join(' OR ')})`,
    );
  }
  return queries;
}

/** The words a family-name reading may count: a particle before the family name is no given name. */
const FAMILY_NAME_MAX_WORDS = 3;
/** A longer typed name is read with its last word, or two, as the family name only. */
const TYPED_NAME_MAX_WORDS = 8;

/**
 * INSPIRE author queries that can surface the records a typed name denotes.
 * A phrase query matches whole tokens, so an initial matches no stored name:
 * when a split has spelled given names before an initial, a "Last, First"
 * prefix query on those leading spelled names is also asked. The queries on
 * "Last, First" come first: they are the narrowest, and a family name shared
 * by too many records must not cut the search short before they have been
 * asked. Without a comma the family name may begin up to two words before the
 * last word, and those splits are tried as well; the whole name may also be a
 * family name. INSPIRE takes one condition per author query.
 */
function authorNameQueries(query: AuthorNameParts): AuthorQueryPlan {
  const plan: AuthorQueryPlan = { exact: [], whole: null, family: [] };
  const words = `${query.first} ${query.last}`.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return plan;

  const seen = new Set<string>();
  const add = (list: string[], form: string): void => {
    // A phrase on the index is asked of name variants and previous names as well;
    // a preferred-name phrase is asked of previous names too, since INSPIRE stores
    // previous names in both "First Last" and "Last, First" forms.
    let query = form;
    if (!form.includes(' OR ')) {
      if (form.startsWith('name.value:"')) {
        const quoted = form.slice('name.value:'.length);
        query = `${form} OR name.name_variants:${quoted} OR name.previous_names:${quoted}`;
      } else if (form.startsWith('name.preferred_name:"')) {
        const quoted = form.slice('name.preferred_name:'.length);
        query = `${form} OR name.previous_names:${quoted}`;
      }
    }
    if (list.length < AUTHOR_QUERY_LIMIT && !seen.has(query)) {
      seen.add(query);
      list.push(query);
    }
  };
  // A second spelling is asked for whenever INSPIRE may index one.
  const lists: string[][] = [plan.exact];
  const withSecondSpelling = (): void => {
    for (const list of lists) {
      for (const form of [...list]) {
        const spelled = transliterateName(form);
        if (spelled) add(list, spelled);
      }
    }
  };

  const last = words.length - 1;
  if (last === 0) {
    const queries: string[] = [];
    lists.push(queries);
    add(queries, `name.preferred_name:"${words[0]}"`);
    add(queries, `name.value:"${words[0]}"`);
    withSecondSpelling();
    plan.family.push({ order: 'given-first', words, queries });
    return plan;
  }

  // Where the family name may start: at the comma; else at the last word, or one or two words earlier for a short name.
  const familyWordsMax = query.typedWithComma
    ? query.familyWords.length
    : Math.min(FAMILY_NAME_MAX_WORDS, last, words.length > TYPED_NAME_MAX_WORDS ? 2 : FAMILY_NAME_MAX_WORDS);
  const starts = query.typedWithComma
    ? [words.length - query.last.trim().split(/\s+/).filter(Boolean).length]
    : Array.from({ length: familyWordsMax }, (_, i) => last - i);

  const prefixQueries: string[] = [];
  for (const start of starts) {
    const familyName = words.slice(start).join(' ');
    const given = words.slice(0, start);
    add(plan.exact, `name.value:"${familyName}, ${given.join(' ')}"`);
    // Leading spelled given names before the first initial cover every denoted record via INSPIRE's prefix phrase match.
    const prefix = leadingSpelledGiven(given);
    if (prefix.length > 0 && prefix.join(' ') !== given.join(' ')) {
      prefixQueries.push(`name.value:"${familyName}, ${prefix.join(' ')}"`);
    }
  }
  add(plan.exact, `name.preferred_name:"${words.join(' ')}"`);
  for (const form of prefixQueries) add(plan.exact, form);
  // The name typed family name first: the preferred name of its record is then
  // written given name first, and an index may join the parts of a given name
  // into one word, which no query on the typed order reaches.
  if (!query.typedWithComma) {
    for (let n = 1; n <= familyWordsMax; n += 1) {
      const family = words.slice(0, n).join(' ');
      const given = words.slice(n).join(' ');
      add(plan.exact, `name.preferred_name:"${given} ${family}"`);
      add(plan.exact, `name.value:"${family}, ${given}"`);
    }
  }
  if (!query.typedWithComma && words.length <= TYPED_NAME_MAX_WORDS) {
    const queries: string[] = [];
    lists.push(queries);
    add(queries, `name.value:"${words.join(' ')}"`);
    if (queries.length > 0) plan.whole = { order: 'given-first', words, queries };
  }
  // The family name alone, longest reading first, across every reading of the family name:
  // the given-name-first readings, then those of a name typed family name first.
  for (const start of [...starts].reverse()) {
    if (start < 1) continue;
    const familyName = words.slice(start).join(' ');
    const queries: string[] = [];
    lists.push(queries);
    add(queries, `name.preferred_name:"${familyName}"`);
    add(queries, `name.value:"${familyName}"`);
    if (queries.length > 0) plan.family.push({ order: 'given-first', words: words.slice(start), queries });
  }
  if (!query.typedWithComma) {
    for (let n = familyWordsMax; n >= 1; n -= 1) {
      const familyName = words.slice(0, n).join(' ');
      const queries: string[] = [];
      lists.push(queries);
      add(queries, `name.preferred_name:"${familyName}"`);
      add(queries, `name.value:"${familyName}"`);
      if (queries.length > 0) plan.family.push({ order: 'family-first', words: words.slice(0, n), queries });
    }
  }
  withSecondSpelling();
  return plan;
}

function toAuthorCandidate(metadata: InspireAuthorMetadata): AuthorCandidate {
  const recid = metadata.control_number;
  const bai = metadata.ids?.find((id) => id.schema === 'INSPIRE BAI')?.value;
  const positions = metadata.positions || [];
  return {
    ...(recid !== undefined ? { recid } : {}),
    ...(bai ? { bai } : {}),
    name: metadata.name?.preferred_name || metadata.name?.value || bai || 'Unknown',
    native_name: metadata.name?.native_names?.[0],
    ...(metadata.name?.numeration ? { numeration: metadata.name.numeration } : {}),
    orcid: metadata.ids?.find((id) => id.schema === 'ORCID')?.value,
    stub: metadata.stub === true,
    ...(recid ? { inspire_url: `https://inspirehep.net/authors/${recid}` } : {}),
    affiliations: positions
      .filter((p) => p.current && p.institution)
      .map((p) => ({ name: p.institution!, country: p.country })),
    positions: positions
      .filter((p) => p.institution)
      .map((p) => ({ institution: p.institution!, rank: p.rank, current: p.current })),
    // Advisors flagged hidden are not shown on INSPIRE author pages either.
    advisors: (metadata.advisors || []).filter((a) => a.name && !a.hidden).map((a) => a.name!),
    arxiv_categories: metadata.arxiv_categories,
  };
}

/** Fetch one author record; null when INSPIRE has no record with that id. */
async function fetchAuthorRecord(url: string, observe?: (origin: Acquisition) => void): Promise<InspireAuthorMetadata | null> {
  const response = await limitedFetch(url);
  if (response.status === 404) return null;
  if (!response.ok) {
    throw upstreamError(`INSPIRE API error: ${response.status}`, { url, status: response.status });
  }
  const data = await response.json() as InspireAuthorResponse;
  if (observe) observe(acquisition(url, data));
  const expected = /\/authors\/(\d+)$/.exec(url)?.[1];
  if (expected && (normalizeLiteratureRecid(data.metadata?.control_number) !== expected
    || (data.id !== undefined && normalizeLiteratureRecid(data.id) !== expected))) {
    throw invalidProviderAnswer('INSPIRE returned missing or conflicting author record numbers', { url, expected });
  }
  return data.metadata ?? null;
}

/**
 * Run one author query form. INSPIRE reports how many records match in all,
 * which is the only sure sign that the records read were not all of them.
 */
async function searchAuthorRecords(query: string, size = AUTHOR_NAME_MAX_RECORDS, fields?: string): Promise<{ records: InspireAuthorMetadata[]; total: number }> {
  const params = new URLSearchParams({ q: query, size: String(size) });
  if (fields) params.set('fields', fields);
  const url = `${API_BASE}/authors?${params}`;
  const response = await limitedFetch(url);
  if (!response.ok) {
    throw upstreamError(`INSPIRE API error: ${response.status}`, { url, status: response.status });
  }
  const data = await response.json() as InspireAuthorResponse;
  const records = (data.hits?.hits ?? [])
    .map((hit) => hit.metadata)
    .filter((metadata): metadata is InspireAuthorMetadata => Boolean(metadata));
  // Without a reported total, a full page is taken as a sign of more records.
  const total = typeof data.hits?.total === 'number'
    ? data.hits.total
    : (records.length >= size ? size + 1 : records.length);
  return { records, total };
}

/** Number of literature records signed with a BAI; undefined when it cannot be obtained. */
async function countAuthorPapers(bai: string): Promise<number | undefined> {
  const params = new URLSearchParams({ q: `a:${bai}`, size: '1', fields: 'control_number' });
  try {
    const response = await limitedFetch(`${API_BASE}/literature?${params}`);
    if (!response.ok) return undefined;
    const data = await response.json() as { hits?: { total?: unknown } };
    return typeof data.hits?.total === 'number' ? data.hits.total : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Add paper counts and order candidates by them. A name shared by many people
 * is reported without counts rather than at the cost of many requests.
 */
async function withPaperCounts(candidates: AuthorCandidate[]): Promise<AuthorCandidate[]> {
  if (candidates.length === 0 || candidates.length > AUTHOR_COUNT_LIMIT) return candidates;
  const counted = await Promise.all(candidates.map(async (candidate) => {
    const paper_count = candidate.bai ? await countAuthorPapers(candidate.bai) : undefined;
    return paper_count === undefined ? candidate : { ...candidate, paper_count };
  }));
  return [...counted].sort((a, b) => (b.paper_count ?? -1) - (a.paper_count ?? -1));
}

async function resolveOneAuthor(
  matchedBy: AuthorIdentifierKind,
  query: string,
  metadata: InspireAuthorMetadata,
  options: GetAuthorOptions,
): Promise<AuthorResolution> {
  const candidate = toAuthorCandidate(metadata);
  const [resolved] = options.countPapers === false ? [candidate] : await withPaperCounts([candidate]);
  return {
    matched_by: matchedBy,
    query,
    resolved: true,
    ambiguous: false,
    ...resolved,
    candidates: [resolved],
    ...(resolved.stub
      ? { note: 'This is an auto-generated placeholder record without a curated name or affiliation.' }
      : {}),
  };
}

async function resolveAuthorByRecid(recid: string, options: GetAuthorOptions): Promise<AuthorResolution | null> {
  const metadata = await fetchAuthorRecord(`${API_BASE}/authors/${recid}`);
  return metadata ? resolveOneAuthor('author_recid', recid, metadata, options) : null;
}

/**
 * Resolve a name against curated INSPIRE author records. Placeholder records
 * are ignored, and every real record the name can denote is returned: INSPIRE
 * holds many people with the same name, so a name alone picks no one. A name
 * is resolved only when its searches ran to the end; once a search is cut off
 * at the record cap, a record it denotes may still lie beyond.
 */
async function resolveAuthorByName(raw: string, options: GetAuthorOptions): Promise<AuthorResolution> {
  const parsed = parseAuthorName(raw);
  const plan = authorNameQueries(parsed);
  if (`${parsed.first} ${parsed.last}`.trim() === '') {
    throw notFound('Author not found', { identifier: raw });
  }

  interface AuthorMatch {
    metadata: InspireAuthorMetadata;
    familyFirstOnly: boolean;
    viaVariant: boolean;
    viaPreviousName: boolean;
    accentOnly: boolean;
    slim: boolean;
  }
  const matches = new Map<number, AuthorMatch>();
  let truncated = false;
  let cutOffAt = Infinity;
  let queriesAsked = 0;
  const accentQuery = accentInsensitiveQuery(parsed);
  const splitQueries = splitPhraseQueries(parsed);
  const closingReserve = (accentQuery ? 1 : 0) + Math.min(splitQueries.length, SPLIT_QUERY_LIMIT);
  const primaryLimit = Math.max(1, AUTHOR_TOTAL_QUERY_LIMIT - closingReserve);

  const examine = async (
    query: string,
    countTotal = true,
    size = AUTHOR_NAME_MAX_RECORDS,
    kind: 'spelling' | 'accent' = 'spelling',
    budget = AUTHOR_TOTAL_QUERY_LIMIT,
  ): Promise<boolean> => {
    if (queriesAsked >= budget) return false;
    queriesAsked += 1;
    const { records, total } = await searchAuthorRecords(query, size, kind === 'accent' ? SLIM_AUTHOR_FIELDS : undefined);
    if (countTotal && total > records.length) {
      truncated = true;
      cutOffAt = Math.min(cutOffAt, records.length);
    }
    for (const record of records) {
      if (record.stub === true || record.control_number === undefined) continue;
      const readings = authorReadings(record, parsed);
      if (!readings.denotes) continue;
      const known = matches.get(record.control_number);
      // What holds under one finding only: family-name-first reading, variant, previous name, or accent mismatch.
      const familyFirstOnly = readings.familyFirstOnly && (known === undefined || known.familyFirstOnly);
      const viaVariant = readings.viaVariant && (known === undefined || known.viaVariant);
      const viaPreviousName = readings.viaPreviousName && (known === undefined || known.viaPreviousName);
      const accentOnly = differsInAccents(parsed, record) && (known === undefined || known.accentOnly);
      const slim = kind === 'accent' && (known === undefined || known.slim);
      matches.set(record.control_number, {
        metadata: (known && !known.slim) ? known.metadata : record,
        familyFirstOnly,
        viaVariant,
        viaPreviousName,
        accentOnly,
        slim,
      });
    }
    return true;
  };

  // The exact forms are all asked within the primary budget. They find every
  // record the name denotes as long as its first given name is spelled out,
  // INSPIRE's phrase queries matching that name wherever it stands; a cut-off
  // one only withholds resolution.
  for (const query of plan.exact) {
    if (!(await examine(query, true, AUTHOR_NAME_MAX_RECORDS, 'spelling', primaryLimit))) break;
  }
  if (plan.whole) {
    for (const query of plan.whole.queries) {
      if (!(await examine(query, true, AUTHOR_NAME_MAX_RECORDS, 'spelling', primaryLimit))) break;
    }
  }

  // A name whose first given name is an initial can also denote records that
  // spell it out, which only a search by family name finds. The given-name-first
  // reading is searched by its family name when it abbreviates the first given
  // name, under every reading of the family name, until one is cut off: a
  // shorter reading may denote records a longer one does not. The reading that
  // takes the typed words family name first is searched by its family name
  // when nothing was found yet, or when a record was found under that very
  // reading and its relatives, whose given names are spelled out, may still
  // be hidden. Its family name is often a common given name whose records
  // exceed the cap; so when the other reading alone has found records, the
  // search is not made, and the result rests on that reading.
  if (!truncated && (parsed.first.trim() === '' || firstGivenIsAbbreviated(parsed.first))) {
    for (const reading of plan.family) {
      if (reading.order !== 'given-first') continue;
      for (const query of reading.queries) {
        if (!(await examine(query, true, AUTHOR_NAME_MAX_RECORDS, 'spelling', primaryLimit))) break;
        if (truncated) break;
      }
      if (truncated || queriesAsked >= primaryLimit) break;
    }
  }
  const foundByFamilyFirstReading = [...matches.values()].some((match) => match.familyFirstOnly);
  if (!truncated && familyFirstGivenIsAbbreviated(parsed) && (matches.size === 0 || foundByFamilyFirstReading)) {
    for (const reading of plan.family) {
      if (reading.order !== 'family-first') continue;
      for (const query of reading.queries) {
        if (!(await examine(query, true, AUTHOR_NAME_MAX_RECORDS, 'spelling', primaryLimit))) break;
        if (truncated) break;
      }
      if (truncated || queriesAsked >= primaryLimit) break;
    }
  }

  // INSPIRE's fielded phrases keep accents as written, so a record stored
  // with other accents than the typed name is asked for by a query that
  // takes any character in their place, over all the typed words (only when
  // at least two spelled words are present). It reads the documented largest
  // page and only the name fields; a record it denotes that was not read in
  // full is hydrated below.
  if (accentQuery) await examine(accentQuery, true, MAX_PAGE_SIZE, 'accent', AUTHOR_TOTAL_QUERY_LIMIT);

  // A given name typed joined may be stored with a hyphen or a space, or the
  // other way round; each variant is asked as an exact phrase within the global cap.
  for (const query of splitQueries) {
    if (!(await examine(query, true, AUTHOR_NAME_MAX_RECORDS, 'spelling', AUTHOR_TOTAL_QUERY_LIMIT))) break;
  }

  if (truncated && matches.size === 0) {
    throw notFound(
      `No INSPIRE author denoted by this name was found among the first ${cutOffAt} matching author records of a cut-off search; pass a BAI or record id.`,
      { identifier: raw, truncated: true },
    );
  }
  // Only the records that can be listed are read in full, in one request by their record numbers.
  const slim = [...matches.entries()].filter(([, match]) => match.slim).slice(0, AUTHOR_CANDIDATE_LIMIT);
  if (slim.length > 0) {
    const full = await searchAuthorRecords(`control_number:(${slim.map(([recid]) => recid).join(' OR ')})`, AUTHOR_CANDIDATE_LIMIT);
    for (const record of full.records) {
      const match = record.control_number === undefined ? undefined : matches.get(record.control_number);
      if (match) match.metadata = record;
    }
  }
  const found = [...matches.values()].map((match) => match.metadata).map(toAuthorCandidate);
  const candidates = options.countPapers === false ? found : await withPaperCounts(found);
  if (candidates.length === 0) {
    throw notFound('Author not found', { identifier: raw });
  }

  const notes: string[] = [];
  if (candidates.length > AUTHOR_COUNT_LIMIT) {
    notes.push(`More than ${AUTHOR_COUNT_LIMIT} INSPIRE authors carry this name, so paper counts were not fetched.`);
  }
  // A bare family name can denote a hundred records, each with its affiliation history.
  const omittedCandidates = Math.max(0, candidates.length - AUTHOR_CANDIDATE_LIMIT);
  if (omittedCandidates > 0) {
    notes.push(`${candidates.length} INSPIRE authors are denoted; the first ${AUTHOR_CANDIDATE_LIMIT} are listed. Narrow the name, or pass a BAI or record id.`);
  }
  if (truncated) {
    notes.push(`A search was cut off after ${cutOffAt} matching author records, so the candidates may be incomplete and no single author was chosen; narrow the name, or pass a BAI or record id.`);
  }
  if (candidates.length > 1) {
    notes.push('Several INSPIRE authors carry this name; choose one by affiliation or advisor and pass its BAI or record id.');
  }
  const accented = [...matches.values()].filter((match) => match.accentOnly).length;
  if (accented > 0) {
    notes.push(`${accented} candidate${accented === 1 ? ' is' : 's are'} stored with accents other than those typed; the spelling typed is not the record's.`);
  }
  const variants = [...matches.values()].filter((match) => match.viaVariant);
  if (variants.length > 0) {
    notes.push(`The name${variants.length === 1 ? ' matches a name variant in use of the record' : ' matches name variants in use of the records'}, not the name the record is indexed under.`);
  }
  const previousNames = [...matches.values()].filter((match) => match.viaPreviousName);
  if (previousNames.length > 0) {
    notes.push(`The name${previousNames.length === 1 ? ' matches a previous name of the record' : ' matches previous names of the records'}, not the name the record is indexed under.`);
  }
  // A resolution that rests on reading the typed words family name first is said to, so that it can be checked.
  if (!truncated && candidates.length === 1) {
    const only = [...matches.values()].every((match) => match.familyFirstOnly);
    if (only) notes.push('The name was read with its family name first, as typed; the record writes it given name first.');
  }

  return {
    matched_by: 'name',
    query: raw,
    resolved: !truncated && candidates.length === 1,
    ambiguous: truncated || candidates.length > 1,
    ...(!truncated && candidates.length === 1 ? candidates[0] : {}),
    candidates: candidates.slice(0, AUTHOR_CANDIDATE_LIMIT),
    ...(omittedCandidates > 0 ? { omitted_candidates: omittedCandidates } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
}

/**
 * Resolve an author by BAI, ORCID, author record id (a digit string), INSPIRE
 * author-page URL, or name. A name that denotes more than one record is
 * reported as `ambiguous` with the candidates and no `bai`.
 */
export async function getAuthor(identifier: string, options: GetAuthorOptions = {}): Promise<AuthorResolution> {
  const trimmed = identifier.trim();
  const pageUrl = AUTHOR_PAGE_URL_RE.exec(trimmed);
  if (pageUrl) {
    const recid = pageUrl[1].replace(/^0+(?=\d)/, '');
    const resolution = await resolveAuthorByRecid(recid, options);
    if (!resolution) throw notFound('Author not found', { identifier, author_recid: recid });
    return resolution;
  }
  if (AUTHOR_RECID_RE.test(trimmed)) {
    // INSPIRE has no zero-padded record ids.
    const recid = trimmed.replace(/^0+(?=\d)/, '');
    const resolution = await resolveAuthorByRecid(recid, options);
    if (!resolution) {
      throw notFound(
        `No INSPIRE author record has the id ${recid}. A digit string is read as an author record id here; for a literature record use lookup_by_id or get_paper.`,
        { identifier, author_recid: recid },
      );
    }
    return resolution;
  }
  if (trimmed.includes('.') && /\.\d+$/.test(trimmed) && !/[\s/]/.test(trimmed)) {
    const url = `${API_BASE}/authors?q=ids.value:${encodeURIComponent(trimmed)}&size=${AUTHOR_CANDIDATE_LIMIT}`;
    const response = await limitedFetch(url);
    if (!response.ok) {
      throw upstreamError(`INSPIRE API error: ${response.status}`, { url, status: response.status });
    }
    const data = await response.json() as InspireAuthorResponse;
    const hits = data?.hits?.hits;
    const total = data?.hits?.total;
    if (!Array.isArray(hits)) throw invalidProviderAnswer('Malformed INSPIRE author search', { url });
    const exact: InspireAuthorMetadata[] = [];
    let incomplete = total !== hits.length || Boolean(data.links?.next);
    for (const hit of hits) {
      const meta = hit?.metadata;
      const number = normalizeLiteratureRecid(meta?.control_number);
      if (!number || !meta || !Array.isArray(meta.ids) || !meta.ids.length
        || meta.ids.some(id => !id?.schema || typeof id.value !== 'string' || !id.value.trim())
        || (hit.id !== undefined && normalizeLiteratureRecid(hit.id) !== number)) {
        incomplete = true;
        continue;
      }
      const bai = meta.ids.find(id => id?.schema === 'INSPIRE BAI' && id.value === trimmed);
      if (bai) exact.push({ ...meta, ids: [bai, ...meta.ids.filter(id => id !== bai)] });
    }
    if (!incomplete && exact.length === 0) throw notFound('Author not found', { identifier, bai: trimmed });
    if (!incomplete && exact.length === 1) return resolveOneAuthor('bai', trimmed, exact[0], options);
    return {
      matched_by: 'bai', query: trimmed, resolved: false, ambiguous: true,
      candidates: exact.slice(0, AUTHOR_CANDIDATE_LIMIT).map(toAuthorCandidate),
      note: incomplete ? 'INSPIRE author results may be incomplete.' : 'Several INSPIRE author records carry this BAI.',
    };
  }
  if (/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/i.test(trimmed)) {
    const metadata = await fetchAuthorRecord(`${API_BASE}/orcid/${trimmed}`);
    if (!metadata) throw notFound('Author not found', { identifier, orcid: trimmed });
    const ids = metadata.ids?.filter(id => id.schema === 'ORCID').map(id => id.value?.toUpperCase());
    if (!ids?.length || ids.some(value => value !== trimmed.toUpperCase())) {
      throw invalidProviderAnswer('INSPIRE returned missing or conflicting ORCID evidence', { identifier });
    }
    return resolveOneAuthor('orcid', trimmed, metadata, options);
  }
  return resolveAuthorByName(trimmed, options);
}

/**
 * List the literature signed with one author's BAI. A name is accepted only
 * when it denotes exactly one author record.
 */
export async function getAuthorPapers(
  identifier: string,
  options?: { size?: number; sort?: string },
): Promise<AuthorPapersResult> {
  // The listing itself shows how many papers there are; no count is fetched here.
  const resolution = await getAuthor(identifier, { countPapers: false });
  if (!resolution.resolved || !resolution.bai) {
    const found = resolution.candidates.length + (resolution.omitted_candidates ?? 0);
    throw invalidParams(
      resolution.resolved
        ? 'The INSPIRE author record has no BAI, so its papers cannot be selected.'
        : `The identifier was not resolved to a single INSPIRE author: ${found} candidate${found === 1 ? '' : 's'} found. ${resolution.note ?? ''}`.trim(),
      {
        identifier,
        candidates: resolution.candidates,
        ...(resolution.omitted_candidates ? { omitted_candidates: resolution.omitted_candidates } : {}),
        ...(resolution.note ? { note: resolution.note } : {}),
      },
    );
  }
  const result = await search(`a:${resolution.bai}`, { size: options?.size ?? 25, sort: options?.sort });
  return {
    author: {
      bai: resolution.bai,
      name: resolution.name ?? resolution.bai,
      ...(resolution.recid !== undefined ? { recid: resolution.recid } : {}),
      ...(resolution.inspire_url ? { inspire_url: resolution.inspire_url } : {}),
      ...(resolution.stub ? { stub: true } : {}),
    },
    ...result,
    // A placeholder's BAI collects every paper signed with that bare name, which may be several people's.
    ...(resolution.stub ? { warning: joinWarnings(result.warning, 'This is an auto-generated placeholder record without a curated name or affiliation; its BAI collects every paper signed with that bare name, which may belong to several people.') } : {}),
  };
}

/**
 * Replace `a:<author record id>` operands in a literature query by the
 * author's BAI, the only author identifier INSPIRE's literature search
 * resolves. Returns the query and a warning when an id was not resolved.
 * At most `AUTHOR_REFERENCE_LIMIT` distinct ids are looked up for one query.
 */
async function expandAuthorRecordReferences(query: string, refresh: boolean, lookups: AuthorLookup[]): Promise<{ query: string; warning?: string }> {
  const references = findAuthorRecordReferences(query);
  if (references.length === 0) return { query };

  const distinct = [...new Set(references.map((reference) => reference.recid))];
  const lookedUp = distinct.slice(0, AUTHOR_REFERENCE_LIMIT);
  const unresolved = distinct.slice(AUTHOR_REFERENCE_LIMIT);
  const baiByRecid = new Map<string, string>();
  const placeholders: string[] = [];
  for (const recid of lookedUp) {
    const author = await authorByRecid(recid, refresh, lookups);
    if (author?.placeholderBai) placeholders.push(`${recid} (BAI ${author.placeholderBai})`);
    else if (author?.bai) baiByRecid.set(recid, author.bai);
    else unresolved.push(recid);
  }

  // Replace from the end so that the positions found in the original query stay valid.
  let expanded = query;
  for (let i = references.length - 1; i >= 0; i--) {
    const reference = references[i];
    const bai = baiByRecid.get(reference.recid);
    if (bai) {
      expanded = `${expanded.slice(0, reference.start)}${reference.prefix}${reference.field}:${bai}${expanded.slice(reference.end)}`;
    }
  }

  // An auto-generated placeholder record is left as typed: its BAI collects every paper signed with
  // a bare name, which may belong to several people, so the caller chooses to search with that BAI.
  const placeholderWarning = placeholders.length > 0
    ? `The author record id(s) ${placeholders.join(', ')} are auto-generated placeholder records whose BAI collects every paper signed with that bare name, possibly of several people; they were not rewritten. Search with a:<BAI> to include those papers.`
    : undefined;
  if (unresolved.length === 0) return { query: expanded, ...(placeholderWarning ? { warning: placeholderWarning } : {}) };
  const reasons = joinWarnings(placeholderWarning, [
    `The author record id(s) ${unresolved.join(', ')} were not resolved to a BAI`,
    distinct.length > AUTHOR_REFERENCE_LIMIT ? ` (only the first ${AUTHOR_REFERENCE_LIMIT} per query are looked up)` : '',
    '; INSPIRE searches literature by BAI, not by author record id.',
  ].join(''));
  return { query: expanded, ...(reasons ? { warning: reasons } : {}) };
}

interface AuthorRecordReference {
  start: number;
  end: number;
  recid: string;
  /** Optional leading boolean prefix as typed: `+`, `-`, or empty. */
  prefix: '' | '+' | '-';
  /** The author operator as typed: `a`, `au`, `author`, `fa`, `first-author`, `firstauthor`, or `ea`. */
  field: string;
}

/**
 * The author-operator record-id operands of a query (`a:`, `au:`, `author:`,
 * `fa:`, `first-author:`, `firstauthor:`, `ea:`, with optional `+`/`-` prefix),
 * in order. An operand counts only where a field operand can start and outside
 * quoted phrases, so text such as `fulltext:"a:123"` is left as it is. A quote
 * opens a phrase only where an operand can start; elsewhere it is an apostrophe
 * (as in "O'Brien"), and a quote that never closes is read as a literal character.
 */
function findAuthorRecordReferences(query: string): AuthorRecordReference[] {
  const references: AuthorRecordReference[] = [];
  let quote: string | null = null;
  for (let i = 0; i < query.length; i++) {
    const char = query[i];
    if (quote) {
      // Inside a phrase a backslash escapes the next character, the closing quote included.
      if (char === '\\' && i + 1 < query.length) {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (i === 0 || /[\s(:\-+]/.test(query[i - 1])) {
      if (char === '"' || char === "'") {
        // A surname with a leading apostrophe after the author operator, "a:'t Hart", is a name as INSPIRE reads it, not a phrase.
        if (char === "'" && /(^|[\s(])[+-]?(a|au|author|fa|first-?author|ea):$/i.test(query.slice(0, i))) continue;
        const closing = query.indexOf(char, i + 1);
        if (closing < 0) continue; // never closed: an apostrophe, not a phrase
        quote = char;
        continue;
      }
    }
    if (!(i === 0 || /[\s(]/.test(query[i - 1]))) continue;
    const match = /([+-]?)(a|au|author|fa|first-?author|ea):(["']?)(\d{1,12})\3(?![\w.\-/:])/iy.exec(query.slice(i));
    if (!match) continue;
    // INSPIRE has no zero-padded record ids.
    const prefix = match[1] === '+' || match[1] === '-' ? match[1] : '';
    references.push({ start: i, end: i + match[0].length, recid: match[4].replace(/^0+(?=\d)/, ''), prefix, field: match[2] });
    i += match[0].length - 1;
  }
  return references;
}

/** How a literature search can name an author record. */
interface AuthorRecordName {
  bai?: string;
  /** The BAI of an auto-generated placeholder record, which collects papers of possibly several people. */
  placeholderBai?: string;
}

/**
 * The BAI of an author record, cached for the metadata lifetime; undefined
 * when it has none or cannot be read. A placeholder's BAI is kept apart, as
 * `placeholder:<bai>` in the cache, so that it is never substituted silently.
 */
async function authorByRecid(recid: string, refresh: boolean, lookups: AuthorLookup[]): Promise<AuthorRecordName | undefined> {
  const url = `${API_BASE}/authors/${recid}`;
  const cached = getAuthorBaiFromCache(recid, refresh);
  const lookup: AuthorLookup = { recid, url, source: 'network', outcome: 'unresolved' };
  lookups.push(lookup);
  let bai = cached?.bai;
  if (cached) {
    recordInspireCacheHit();
    Object.assign(lookup, cached.acquisition, { source: 'memory' });
  } else {
    let origin: Acquisition | undefined;
    try {
      const metadata = await fetchAuthorRecord(url, value => { origin = value; Object.assign(lookup, value); });
      const name = metadata && toAuthorCandidate(metadata).bai;
      if (!name || !origin) return undefined;
      bai = metadata.stub ? `placeholder:${name}` : name;
      setAuthorBaiToCache(recid, bai, origin);
    } catch {
      // Never cache an unresolved author. A later call may resolve it.
      return undefined;
    }
  }
  if (!bai) return undefined;
  const placeholder = bai.startsWith('placeholder:');
  lookup.bai = placeholder ? bai.slice('placeholder:'.length) : bai;
  lookup.outcome = placeholder ? 'placeholder' : 'resolved';
  return placeholder ? { placeholderBai: lookup.bai } : { bai };
}

/**
 * A digit string is also the shape of an INSPIRE author record id. When the
 * literature lookup misses and an author record has that id, say so, since
 * searching by title will not help a caller who copied it from an author page.
 */
async function explainMissingLiteratureRecord(err: unknown, recid: string): Promise<unknown> {
  if (!(err instanceof McpError) || err.code !== 'NOT_FOUND' || !AUTHOR_RECID_RE.test(recid)) return err;
  let metadata: InspireAuthorMetadata | null;
  try {
    metadata = await fetchAuthorRecord(`${API_BASE}/authors/${recid.replace(/^0+(?=\d)/, '')}`);
  } catch {
    return err;
  }
  if (!metadata) return err;
  const candidate = toAuthorCandidate(metadata);
  const placeholder = candidate.stub
    ? ' It is an auto-generated placeholder author record, whose BAI collects every paper signed with that bare name, which may belong to several people.'
    : '';
  return notFound(
    `No INSPIRE literature record found for this identifier. It is an INSPIRE author record (BAI ${candidate.bai ?? 'none'}${candidate.stub ? '' : `, ${candidate.name}`}).${placeholder} Use inspire_literature mode=get_author with identifier ${candidate.recid ?? recid} for the profile, or mode=get_author_papers to list the publications.`,
    {
      url: `${API_BASE}/literature/${recid}`,
      status: 404,
      recid,
      author: {
        recid: candidate.recid,
        bai: candidate.bai,
        name: candidate.stub ? undefined : candidate.name,
        inspire_url: candidate.inspire_url,
        ...(candidate.stub ? { stub: true } : {}),
      },
    },
  );
}

/**
 * A literature lookup by digit string as the lookup tools use it. Only this
 * path checks for an author record with that id; the batch tools, which look
 * up many records at once, keep to the plain literature request.
 */
export async function getPaperExplained(recid: string): Promise<Paper> {
  try {
    return await getPaper(recid);
  } catch (err) {
    throw await explainMissingLiteratureRecord(err, recid);
  }
}

import { invalidParams, notFound, upstreamError } from '@nullius/shared';
import { mapQualifiers, type Qualifiers, type QualifierMapping, type TableHeader } from './qualifiers.js';
import { hepdataFetch } from './rateLimiter.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface HepDataSearchResult {
  /** Unfiltered count reported by HEPData. */
  total: number;
  identity_issues?: Array<{
    hepdata_id: number;
    field: 'inspire_recid' | 'doi' | 'arxiv_id';
    expected: number | string;
    observed: number | string | null;
    reason: 'conflict' | 'unverified';
  }>;
  results: Array<{
    hepdata_id: number;
    title: string;
    inspire_recid: number | null;
    arxiv_id: string | null;
    collaborations: string[];
    data_tables_count: number | null;
    doi: string | null;
  }>;
}

export interface HepDataRecord {
  hepdata_id: number;
  title: string;
  inspire_recid: number | null;
  arxiv_id: string | null;
  doi: string | null;
  hepdata_doi: string | null;
  collaborations: string[];
  abstract: string;
  data_tables: Array<{ table_id: number; name: string; doi: string | null }>;
}

export interface HepDataTableData {
  name: string;
  description: string;
  doi: string | null;
  headers: TableHeader[];
  qualifiers?: Qualifiers;
  qualifier_mapping: QualifierMapping;
  values: Array<{
    x: Array<{ value?: string; low?: string; high?: string }>;
    y: Array<{
      value: string | number;
      errors?: Array<{
        label?: string;
        symerror?: number | string;
        asymerror?: { plus: number | string; minus: number | string };
      }>;
      group?: number;
    }>;
  }>;
}

export interface SearchParams {
  inspire_recid?: number;
  arxiv_id?: string;
  doi?: string;
  query?: string;
  reactions?: string;
  collaboration?: string;
  observables?: string;
  phrases?: string;
  cmenergies?: string;
  subject_areas?: string;
  sort_by?: 'relevance' | 'collaborations' | 'title' | 'date' | 'latest';
  page?: number;
  size?: number;
  max_results?: number;
}

// HARD upper bound on bounded auto-pagination. Requests above this are clamped
// down to this value so a single search can never trigger an unbounded crawl.
export const HEPDATA_MAX_RESULTS_CAP = 200;

function positiveRecordNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0) return value;
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// API functions
// ─────────────────────────────────────────────────────────────────────────────

type RawSearchResult = {
  id: number;
  title: string;
  inspire_id: string | number | null;
  arxiv_id: string | null;
  collaborations: string[];
  total_tables: number;
  doi: string | null;
};

export const SEARCH_KEY_CONSTRAINT = 'Use at most one of inspire_recid, arxiv_id, doi and query';

export function hasCompatibleSearchKeys(params: SearchParams): boolean {
  return [params.inspire_recid, params.arxiv_id, params.doi, params.query].filter(v => v != null).length <= 1;
}

function arxivId(value: string): string {
  return value.trim().replace(/^arxiv:\s*/i, '');
}

function doiId(value: string): string {
  return value.trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '');
}

function buildSearchQuery(params: SearchParams, page: number, size: number): URLSearchParams {
  const qs = new URLSearchParams({
    page: String(page),
    size: String(size),
    format: 'json',
  });

  if (params.inspire_recid != null) {
    qs.set('q', `ins${params.inspire_recid}`);
  } else if (params.arxiv_id != null) {
    qs.set('q', arxivId(params.arxiv_id));
  } else if (params.doi != null) {
    qs.set('q', doiId(params.doi));
  } else if (params.query != null) {
    qs.set('q', params.query);
  }

  if (params.reactions != null)     qs.set('reactions', params.reactions);
  if (params.collaboration != null) qs.set('collaboration', params.collaboration);
  if (params.observables != null)   qs.set('observables', params.observables);
  if (params.phrases != null)       qs.set('phrases', params.phrases);
  if (params.cmenergies != null)    qs.set('cmenergies', params.cmenergies);
  if (params.subject_areas != null) qs.set('subject_areas', params.subject_areas);
  if (params.sort_by != null)       qs.set('sort_by', params.sort_by);

  return qs;
}

function normalizeSearchResult(r: RawSearchResult): HepDataSearchResult['results'][number] {
  return {
    hepdata_id: positiveRecordNumber(r.id)!,
    title: r.title,
    inspire_recid: positiveRecordNumber(r.inspire_id),
    arxiv_id: r.arxiv_id ?? null,
    collaborations: r.collaborations ?? [],
    data_tables_count: r.total_tables ?? null,
    doi: r.doi ?? null,
  };
}

/** Fetch one search page. `total` is HEPData's overall match count for the query. */
async function fetchSearchPage(
  params: SearchParams,
  page: number,
  size: number,
): Promise<{ total: number; raw: RawSearchResult[] }> {
  const qs = buildSearchQuery(params, page, size);
  const response = await hepdataFetch(`/search/?${qs}`);
  if (!response.ok) {
    throw upstreamError(`HEPData search failed: ${response.status} ${response.statusText}`);
  }
  const data = await response.json() as { total: number; results: RawSearchResult[] };
  if (!Number.isSafeInteger(data?.total) || data.total < 0 || !Array.isArray(data.results) ||
      data.results.length > Math.max(0, data.total - (page - 1) * size) || data.results.some(row => !positiveRecordNumber(row?.id))) {
    throw upstreamError('HEPData returned an invalid search page');
  }
  return { total: data.total, raw: data.results };
}

function checkIdentity(params: SearchParams, row: HepDataSearchResult['results'][number]) {
  const field = (['inspire_recid', 'arxiv_id', 'doi'] as const).find(key => params[key] != null);
  if (!field) return;
  const expected = params[field]!;
  const observed = row[field];
  const issue = (reason: 'conflict' | 'unverified') => ({ hepdata_id: row.hepdata_id, field, expected, observed, reason });
  if (observed == null) return issue('unverified');
  if (field === 'inspire_recid') return observed === expected ? undefined : issue('conflict');
  if (typeof observed !== 'string' || !observed.trim()) return issue('unverified');
  if (field === 'doi') {
    return doiId(observed).toLowerCase() === doiId(params.doi!).toLowerCase() ? undefined : issue('conflict');
  }
  const wanted = arxivId(params.arxiv_id!).toLowerCase();
  const actual = arxivId(observed).toLowerCase();
  const version = /v[0-9]+$/;
  if (wanted.replace(version, '') !== actual.replace(version, '')) return issue('conflict');
  if (version.test(wanted) && wanted !== actual) return issue(version.test(actual) ? 'conflict' : 'unverified');
  return undefined;
}

export async function searchRecords(params: SearchParams): Promise<HepDataSearchResult> {
  if (!hasCompatibleSearchKeys(params)) throw invalidParams(SEARCH_KEY_CONSTRAINT);
  if ((params.arxiv_id != null && !arxivId(params.arxiv_id)) || (params.doi != null && !doiId(params.doi))) {
    throw invalidParams('An identifier must include a value after its prefix');
  }
  const size = Math.min(params.size ?? 10, 25);
  const startPage = params.page ?? 1;

  // Bounded auto-pagination: when max_results exceeds one page, walk forward
  // page-by-page (each call naturally rate-limited) accumulating results until
  // we have enough or a short page tells us HEPData has no more matches.
  const cap = Math.min(params.max_results ?? size, HEPDATA_MAX_RESULTS_CAP);

  const first = await fetchSearchPage(params, startPage, size);
  const accumulated: RawSearchResult[] = [...first.raw];

  // Stop conditions: cap reached, the page came back short (no more data), or
  // the page was empty. The short-page check uses the requested `size`.
  let page = startPage;
  let lastPageLen = first.raw.length;
  const remaining = first.total - (startPage - 1) * size;
  while (accumulated.length < Math.min(cap, remaining) && lastPageLen >= size && lastPageLen > 0) {
    page += 1;
    const next = await fetchSearchPage(params, page, size);
    if (next.total !== first.total) throw upstreamError('HEPData result count changed during search');
    lastPageLen = next.raw.length;
    if (lastPageLen === 0) break;
    accumulated.push(...next.raw);
  }

  const ids = accumulated.map(row => positiveRecordNumber(row.id));
  if (new Set(ids).size !== ids.length) throw upstreamError('HEPData repeated a record during search');

  // Apply the budget to candidates, including rejected records. A fuzzy
  // response must never cause extra requests to fill a quota of matches.
  const identity_issues: NonNullable<HepDataSearchResult['identity_issues']> = [];
  const results = accumulated.slice(0, cap).map(normalizeSearchResult).filter(row => {
    const issue = checkIdentity(params, row);
    if (issue) identity_issues.push(issue);
    return !issue;
  });
  return { total: first.total, results, ...(identity_issues.length ? { identity_issues } : {}) };
}

export async function getRecord(hepdataId: number): Promise<HepDataRecord> {
  const response = await hepdataFetch(`/record/${hepdataId}?format=json`);
  if (response.status === 404) throw notFound(`HEPData record not found: ${hepdataId}`);
  if (!response.ok) throw upstreamError(`HEPData record fetch failed: ${response.status}`);

  type RawRecord = {
    recid: number;
    record: {
      title: string;
      inspire_id: string | number | null;
      arxiv_id: string | null;
      doi: string | null;
      hepdata_doi: string | null;
      collaborations: string[];
      abstract?: string;
      data_abstract?: string;
    };
    data_tables: Array<{ id: number; name: string; doi: string | null }>;
  };
  const data = await response.json() as RawRecord;
  if (positiveRecordNumber(data.recid) !== hepdataId) {
    throw upstreamError('HEPData returned a different or missing record number', { expected: hepdataId, observed: data.recid });
  }
  if (!data.record || !Array.isArray(data.data_tables) || data.data_tables.some(t => !positiveRecordNumber(t?.id))) {
    throw upstreamError('HEPData record is missing its table listing or contains an invalid table ID');
  }
  const rec = data.record;

  return {
    hepdata_id: hepdataId,
    title: rec.title,
    inspire_recid: positiveRecordNumber(rec.inspire_id),
    arxiv_id: rec.arxiv_id ?? null,
    doi: rec.doi ?? null,
    hepdata_doi: rec.hepdata_doi ?? null,
    collaborations: rec.collaborations ?? [],
    abstract: rec.abstract ?? rec.data_abstract ?? '',
    data_tables: data.data_tables.map(t => ({
      table_id: positiveRecordNumber(t.id)!,
      name: t.name,
      doi: t.doi ?? null,
    })),
  };
}

export async function getTable(
  tableId: number,
  format: 'json' | 'yaml' | 'csv',
): Promise<HepDataTableData | string> {
  const response = await hepdataFetch(`/download/table/${tableId}/${format}`);
  if (response.status === 404) throw notFound(`HEPData table not found: ${tableId}`);
  if (!response.ok) throw upstreamError(`HEPData table fetch failed: ${response.status}`);

  // Text-renderable non-json formats are returned verbatim.
  if (format === 'yaml' || format === 'csv') {
    const text = await response.text();
    if (!text.trim() || /^\s*<(?:!doctype html|html)\b/i.test(text)) {
      throw upstreamError('HEPData returned an empty or HTML table');
    }
    return text;
  }

  const data = await response.json() as Omit<HepDataTableData, 'qualifier_mapping'>;
  if (!Array.isArray(data?.headers) || !Array.isArray(data.values) ||
      ('table_id' in data && positiveRecordNumber(data.table_id) !== tableId)) {
    throw upstreamError('Missing or mismatched HEPData table');
  }
  const { headers, values } = data;
  return {
    ...data,
    doi: data.doi ?? null,
    headers,
    values,
    qualifier_mapping: mapQualifiers(tableId, headers, values, data.qualifiers),
  };
}

export type HepDataDownloadFormat =
  | 'original'
  | 'json'
  | 'csv'
  | 'root'
  | 'yaml'
  | 'yoda'
  | 'yoda1'
  | 'yoda.h5';

export async function downloadSubmission(
  hepdataId: number,
  format: HepDataDownloadFormat = 'original',
): Promise<ArrayBuffer> {
  // `original` keeps the historical submission-zip path; every other format
  // is a sibling on the same /download/submission/{id}/{format} endpoint.
  const response = await hepdataFetch(`/download/submission/${hepdataId}/${format}`);
  if (response.status === 404) throw notFound(`HEPData submission not found: ${hepdataId}`);
  if (response.status !== 200) throw upstreamError(`HEPData download failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  const body = Buffer.from(bytes);
  // Reject error pages and wrong containers before assigning a data URI.
  // A recognizable container alone does not validate the tables inside.
  if (format === 'json') {
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); }
    catch { throw upstreamError('HEPData did not return JSON'); }
    if (!value || typeof value !== 'object' || 'error' in value ||
        (!Array.isArray(value) && !Object.keys(value).length) ||
        ('recid' in value && positiveRecordNumber(value.recid) !== hepdataId) ||
        ('hepdata_id' in value && positiveRecordNumber(value.hepdata_id) !== hepdataId)) {
      throw upstreamError('Invalid or mismatched HEPData JSON submission');
    }
  } else if (format === 'original' ? body.length < 52 || body.readUInt32LE() !== 0x04034b50 ||
      body.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]), body.length - 22) < 30
    : body.length < 18 || body.readUInt16BE() !== 0x1f8b || body[2] !== 8) {
    throw upstreamError('Unexpected HEPData submission container', { format });
  }
  return bytes;
}

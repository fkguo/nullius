import { createHash } from 'crypto';
import { normalizeZoteroDoi, normalizeZoteroArxivId, normalizeZoteroInspireRecid } from './identifiers.js';

import {
  INSPIRE_API_URL,
  buildArxivUrl,
  buildDoiUrl,
  buildInspireUrl,
  cleanMathTitle,
  invalidParams,
  upstreamError,
  type Paper,
  type PublicationInfo,
} from '@nullius/shared';

type InspireHit = {
  metadata?: {
    control_number?: number | string;
    author_count?: number;
    document_type?: string[];
    publication_type?: string[];
    titles?: Array<{ title?: string }>;
    authors?: Array<{ full_name?: string }>;
    earliest_date?: string;
    dois?: Array<{ value?: string }>;
    arxiv_eprints?: Array<{ value?: string; categories?: string[] }>;
    publication_info?: Array<Record<string, unknown>>;
    abstracts?: Array<{ value?: string }>;
    collaborations?: Array<{ value?: string }>;
    keywords?: Array<{ value?: string }>;
  };
  id?: string;
};

function journalPublication(record: Record<string, unknown>): PublicationInfo | undefined {
  const field = (key: string) => {
    const value = record[key];
    return typeof value === 'string' ? value.trim() || undefined : undefined;
  };
  const journal = field('journal_title') ?? field('journal');
  if (!journal) return undefined;
  const start = field('page_start');
  const end = field('page_end');
  const year = String(record.year ?? '').trim();
  return {
    journal,
    volume: field('journal_volume') ?? field('volume'),
    issue: field('journal_issue') ?? field('issue'),
    pages: field('artid') ?? (start && end ? start + '-' + end : start),
    year: /^[1-9][0-9]{3}$/.test(year) ? Number(year) : undefined,
    publisher: field('publisher'),
  };
}

function uniqueIdentifier(
  entries: Array<{ value?: string }> | undefined,
  normalize: (value: string) => string | undefined,
  field: string
): string | undefined {
  const values = new Map<string, string>();
  for (const entry of entries ?? []) {
    const value = typeof entry?.value === 'string' ? normalize(entry.value) : undefined;
    if (!value) throw invalidParams('Malformed INSPIRE ' + field + ' metadata');
    values.set(value.toLowerCase(), value);
  }
  if (values.size > 1) {
    throw invalidParams('Multiple INSPIRE ' + field + ' values. Choose the intended identifier with source.type=item.', {
      values: [...values.values()],
    });
  }
  return values.values().next().value;
}

function extractPaper(hit: InspireHit): Paper {
  const meta = hit.metadata ?? {};
  const recid = normalizeZoteroInspireRecid(meta.control_number ?? hit.id);
  if ((meta.control_number !== undefined || hit.id !== undefined) &&
      (!recid || (hit.id !== undefined && normalizeZoteroInspireRecid(hit.id) !== recid))) {
    throw invalidParams('Invalid or inconsistent INSPIRE record number in response');
  }
  const arxiv_id = uniqueIdentifier(meta.arxiv_eprints, normalizeZoteroArxivId, 'arXiv');
  const doi = uniqueIdentifier(meta.dois, normalizeZoteroDoi, 'DOI');

  const titleRaw = meta.titles?.[0]?.title ?? '';
  const title = cleanMathTitle(titleRaw) || 'Untitled';
  const authors = (meta.authors ?? []).map(a => a.full_name?.trim() ?? '');
  if (authors.some(name => !name) || (meta.author_count !== undefined && meta.author_count !== authors.length)) {
    throw invalidParams('Incomplete INSPIRE author list. Check the source before importing.', {
      author_count: meta.author_count ?? authors.length,
      named_authors: authors.filter(Boolean).length,
    });
  }

  const publications = new Map<string, PublicationInfo>();
  for (const record of meta.publication_info ?? []) {
    const entry = journalPublication(record);
    if (entry) publications.set(JSON.stringify(entry), entry);
  }
  if (publications.size > 1) {
    throw invalidParams('Multiple journal publications. Choose one and preview it with source.type=item.', {
      publications: Array.from(publications.values()), earliest_date: meta.earliest_date,
    });
  }
  const publication = publications.values().next().value;
  const types = [...(meta.document_type ?? []), ...(meta.publication_type ?? [])]
    .map(type => type.trim().toLowerCase());
  const preprint = types.includes('preprint');
  if (types.some(type => !['article', 'review', 'preprint'].includes(type))
    || (publication && preprint)
    || (!publication && (meta.publication_info?.length || (!arxiv_id && !preprint)))) {
    throw invalidParams('Choose the Zotero itemType and supply the record with source.type=item.', {
      recid, document_type: meta.document_type, publication_type: meta.publication_type,
    });
  }
  const earliestYear = meta.earliest_date?.match(/^([1-9][0-9]{3})(?:-|$)/)?.[1];

  const paper: Paper = {
    recid: recid || undefined,
    arxiv_id,
    doi,
    title,
    authors,
    year: publication ? publication.year : earliestYear ? Number(earliestYear) : undefined,
    earliest_date: meta.earliest_date,
    inspire_url: recid ? buildInspireUrl(recid) : undefined,
    arxiv_url: arxiv_id ? buildArxivUrl(arxiv_id) : undefined,
    doi_url: doi ? buildDoiUrl(doi) : undefined,
    abstract: meta.abstracts?.[0]?.value,
    collaborations: meta.collaborations?.map(c => c.value).filter((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? [],
    keywords: meta.keywords?.map(k => k.value).filter((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? [],
    arxiv_categories: meta.arxiv_eprints?.[0]?.categories ?? [],
    publication,
  };

  return paper;
}

async function fetchInspireJson(url: string): Promise<InspireHit> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (err) {
    const cause = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.cause) : undefined;
    throw upstreamError('INSPIRE API request failed', {
      url,
      error: err instanceof Error ? err.message : String(err),
      cause,
    });
  }

  if (!res.ok) {
    throw upstreamError(`INSPIRE API error: ${res.status}`, { url, status: res.status });
  }

  return (await res.json()) as InspireHit;
}

export async function getPaper(recid: string): Promise<Paper> {
  const trimmed = normalizeZoteroInspireRecid(recid);
  if (!trimmed) throw invalidParams('recid must be a positive decimal integer', { recid });
  const url = `${INSPIRE_API_URL}/literature/${encodeURIComponent(trimmed)}`;
  const paper = extractPaper(await fetchInspireJson(url));
  if (paper.recid !== trimmed) throw invalidParams('INSPIRE response does not match the requested record number', { recid });
  return paper;
}

export async function getByDoi(doi: string): Promise<Paper> {
  const trimmed = doi.trim();
  if (!trimmed) throw invalidParams('doi cannot be empty');
  const url = `${INSPIRE_API_URL}/doi/${encodeURIComponent(trimmed)}`;
  return extractPaper(await fetchInspireJson(url));
}

export async function getByArxiv(arxivId: string): Promise<Paper> {
  const trimmed = arxivId.trim();
  if (!trimmed) throw invalidParams('arxiv_id cannot be empty');
  const url = `${INSPIRE_API_URL}/arxiv/${encodeURIComponent(trimmed)}`;
  return extractPaper(await fetchInspireJson(url));
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}


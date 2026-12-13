/** Identifier values are bare. The filter builder alone adds field prefixes. */
export type OpenAlexEntity =
  | 'works'
  | 'authors'
  | 'sources'
  | 'institutions'
  | 'topics'
  | 'publishers'
  | 'funders';

export interface IdentifierResult {
  type: 'openalex' | 'doi' | 'orcid' | 'ror' | 'issn' | 'pmid' | 'openalex_url';
  entity: OpenAlexEntity;
  normalized: string;
}

const PREFIX_TO_ENTITY: Record<string, OpenAlexEntity> = {
  W: 'works',
  A: 'authors',
  S: 'sources',
  I: 'institutions',
  T: 'topics',
  P: 'publishers',
  F: 'funders',
};

const OPENALEX_ID_RE = /^([WAISTPF]\d+)$/i;
const OPENALEX_URL_RE = /^https?:\/\/openalex\.org\/([WAISTPF]\d+)\/?$/i;
const DOI_URL_RE = /^https?:\/\/(?:dx\.)?doi\.org\/([^?#]*)/i;
const DOI_RE = /^(10\.\d{4,}\/\S+)$/i;
const ORCID_RE = /^(?:https?:\/\/orcid\.org\/|orcid:)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i;
const ROR_RE = /^(?:https?:\/\/ror\.org\/|ror:)?(0[a-z\d]{6}\d{2})$/i;
const ISSN_RE = /^(?:issn:)?(\d{4}-\d{3}[\dX])$/i;
const PMID_RE = /^(?:pmid:|pubmed:)?(\d{7,})$/i;
const PMID_URL_RE = /^https?:\/\/(?:pubmed\.ncbi\.nlm\.nih\.gov|www\.ncbi\.nlm\.nih\.gov\/pubmed)\/(\d+)\/?$/i;

export function detectIdentifier(raw: unknown): IdentifierResult | null {
  if (typeof raw !== 'string') return null;
  const input = raw.trim();
  const url = OPENALEX_URL_RE.exec(input);
  const id = (url ?? OPENALEX_ID_RE.exec(input))?.[1].toUpperCase();
  if (id) {
    return { type: url ? 'openalex_url' : 'openalex', entity: PREFIX_TO_ENTITY[id[0]], normalized: id };
  }
  // URL delimiters belong to the resolver. Decode its path only once,
  // preserving literal ?, # and % in bare or doi:-prefixed identifiers.
  const resolver = DOI_URL_RE.exec(input);
  let candidate = input.replace(/^doi:/i, '');
  if (resolver) {
    try {
      candidate = decodeURIComponent(resolver[1]);
    } catch {
      return null;
    }
  }
  const doi = DOI_RE.exec(candidate);
  if (doi) return { type: 'doi', entity: 'works', normalized: doi[1].toLowerCase() };
  const orcid = ORCID_RE.exec(input);
  if (orcid) return { type: 'orcid', entity: 'authors', normalized: orcid[1].toUpperCase() };
  const pmid = PMID_RE.exec(input);
  if (pmid) return { type: 'pmid', entity: 'works', normalized: pmid[1] };
  const ror = ROR_RE.exec(input);
  if (ror) return { type: 'ror', entity: 'institutions', normalized: ror[1].toLowerCase() };
  const issn = ISSN_RE.exec(input);
  if (issn) return { type: 'issn', entity: 'sources', normalized: issn[1].toUpperCase() };
  return null;
}

export function inferEntity(raw: string): OpenAlexEntity | null {
  return detectIdentifier(raw)?.entity ?? null;
}

/** A foreign URL with the right last segment is not an OpenAlex identity. */
export function shortId(raw: unknown, entity: OpenAlexEntity): string | undefined {
  const id = detectIdentifier(raw);
  if (id?.entity !== entity || (id.type !== 'openalex' && id.type !== 'openalex_url')) return;
  return id.normalized;
}

export function identifierFilter({ type, normalized }: IdentifierResult): string | undefined {
  switch (type) {
    case 'openalex':
    case 'openalex_url': return undefined;
    case 'doi': return `doi:https://doi.org/${normalized}`;
    case 'pmid': return `ids.pmid:${normalized}`;
    default: return `${type}:${normalized}`;
  }
}

export function entityId(row: Record<string, unknown> | undefined, entity: OpenAlexEntity): string | undefined {
  const id = shortId(row?.id, entity);
  const ids = row?.ids as Record<string, unknown> | undefined;
  if (ids?.openalex != null && shortId(ids.openalex, entity) !== id) return;
  return id;
}

export function matchesIdentifier(target: IdentifierResult, row: Record<string, unknown>): boolean {
  const id = entityId(row, target.entity);
  if (!id) return false;
  const { type, normalized } = target;
  if (type === 'openalex' || type === 'openalex_url') return id === normalized;

  const ids = row.ids as Record<string, unknown> | undefined;
  const matches = (raw: unknown): boolean => {
    if (typeof raw !== 'string') return false;
    if (type === 'pmid') return (PMID_URL_RE.exec(raw)?.[1] ?? PMID_RE.exec(raw)?.[1]) === normalized;
    const detected = detectIdentifier(raw);
    return detected?.type === type && detected.normalized === normalized;
  };
  if (type === 'issn') {
    const field = row.issn ?? ids?.issn;
    return (Array.isArray(field) ? field.some(matches) : matches(field)) || matches(row.issn_l);
  }
  if (type === 'pmid') return matches(ids?.pmid);
  const fields = [row[type], ids?.[type]].filter(field => field != null);
  return fields.length > 0 && fields.every(matches);
}

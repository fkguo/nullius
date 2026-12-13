import { normalizeArxivId } from '@nullius/arxiv-mcp/tooling';
import { INSPIRE_API_URL, type PaperIdentifiers } from '@nullius/shared';
import { invalidProviderAnswer } from '../core/cache/externalApiCache.js';

/** Keep digit strings exact even beyond Number.MAX_SAFE_INTEGER. */
export function normalizeLiteratureRecid(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  const digits = typeof value === 'string' ? value.trim() : '';
  return /^0*[1-9]\d*$/.test(digits) ? digits.replace(/^0+/, '') : undefined;
}

export function literatureRecid(hit: { id?: unknown; metadata?: { control_number?: unknown } }): string | undefined {
  const control = hit.metadata?.control_number;
  const recid = normalizeLiteratureRecid(control);
  const id = normalizeLiteratureRecid(hit.id);
  if ((control !== undefined && !recid) || (hit.id !== undefined && !id) || (id && recid && id !== recid)) {
    throw invalidProviderAnswer('INSPIRE returned a malformed or conflicting literature record number', {
      id: hit.id, control_number: control,
    });
  }
  return recid ?? id;
}

export function literatureDoi(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const link = /^https?:\/\/(?:dx\.)?doi\.org\/([^?#\s]+)(?:[?#]\S*)?$/i.exec(trimmed);
  let doi = trimmed.replace(/^doi:\s*/i, '');
  if (link) {
    try { doi = decodeURIComponent(link[1]); } catch { return undefined; }
  }
  return /^10\.\d+(?:\.\d+)*\/\S+$/.test(doi) ? doi : undefined;
}

export function literatureArxivId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return normalizeArxivId(value.trim().replace(/^arxiv\s*:\s*/i, '')) ?? undefined;
}

export interface LiteratureIdentity extends PaperIdentifiers {
  /** Additional values explicitly carried on the same INSPIRE record. */
  dois?: string[];
  arxiv_ids?: string[];
  recid_redirect?: { from: string; to: string; url: string };
}

/** Compare strong identifiers as a conjunction. A versioned e-print denotes
 * the same work here, without asserting that its source revision was read. */
export function matchesLiteratureIdentity(paper: LiteratureIdentity, expected: PaperIdentifiers): boolean {
  const recid = normalizeLiteratureRecid(paper.recid);
  if (!recid) return false;
  if (expected.recid !== undefined) {
    const requested = normalizeLiteratureRecid(expected.recid);
    const redirect = paper.recid_redirect;
    if (!requested || (recid !== requested && !(redirect?.from === requested && redirect.to === recid
      && redirect.url === `${INSPIRE_API_URL}/literature/${recid}`))) return false;
  }
  if (expected.doi !== undefined) {
    const doi = literatureDoi(expected.doi)?.toLowerCase();
    if (!doi || ![paper.doi, ...(Array.isArray(paper.dois) ? paper.dois : [])]
      .some(value => literatureDoi(value)?.toLowerCase() === doi)) return false;
  }
  if (expected.arxiv_id !== undefined) {
    const arxiv = literatureArxivId(expected.arxiv_id)?.toLowerCase();
    if (!arxiv || ![paper.arxiv_id, ...(Array.isArray(paper.arxiv_ids) ? paper.arxiv_ids : [])]
      .some(value => literatureArxivId(value)?.toLowerCase() === arxiv)) return false;
  }
  return true;
}

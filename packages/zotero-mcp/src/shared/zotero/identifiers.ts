import { invalidParams } from '@nullius/shared';

type IdentifierField = 'doi' | 'arxiv_id' | 'inspire_recid';

export interface ZoteroItemIdentifiers {
  zotero_item_key: string;
  title?: string;
  doi?: string;
  arxiv_id?: string;
  inspire_recid?: string;
  /** More than one distinct value was supplied for the same identifier. */
  conflicts?: IdentifierField[];
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function strings(data: Record<string, unknown>, ...fields: string[]): string[] {
  return fields.map(field => data[field])
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map(v => v.trim());
}

export function normalizeZoteroInspireRecid(raw: unknown): string | undefined {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : undefined;
  if (typeof raw !== 'string') return undefined;
  const token = raw.trim();
  return /^0*[1-9][0-9]*$/.test(token) ? token.replace(/^0+/, '') : undefined;
}

/** An explicit DOI is a complete token. Even punctuation at the end can be part of the suffix. */
export function normalizeZoteroDoi(raw: string): string | undefined {
  let doi = raw.trim().replace(/^doi\s*:\s*/i, '');
  const link = doi.match(/^https?:\/\/(?:dx\.)?doi\.org\/([^?#\s]+)(?:[?#]\S*)?$/i);
  if (link) {
    try { doi = decodeURIComponent(link[1]); } catch { return undefined; }
  }
  return /^10\.\d+(?:\.\d+)*\/[^\s\x00-\x1f\x7f]+$/.test(doi) ? doi : undefined;
}

/** Preserve the revision. Only work-level matching may remove it. */
export function normalizeZoteroArxivId(raw: string): string | undefined {
  const value = raw.trim().replace(/^arxiv\s*:\s*/i, '');
  const link = value.match(/^https?:\/\/(?:export\.)?arxiv\.org\/(abs|pdf|src|e-print)\/([^?#\s]+)(?:[?#]\S*)?$/i);
  let id = link?.[2] ?? value;
  if (link?.[1].toLowerCase() === 'pdf') id = id.replace(/\.pdf$/i, '');
  return /^(?:\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[a-z-]+)?\/\d{7})(?:v[1-9]\d*)?$/i.test(id)
    ? id.replace(/V(?=\d+$)/, 'v')
    : undefined;
}

const normalize = {
  doi: normalizeZoteroDoi,
  arxiv_id: normalizeZoteroArxivId,
  inspire_recid: normalizeZoteroInspireRecid,
};

function collectIdentifiers(data: Record<string, unknown>) {
  const values: Partial<Record<IdentifierField, string>> = {};
  const conflicts = new Set<IdentifierField>();
  const warnings = new Set<string>();

  function add(field: IdentifierField, raw: string): void {
    const value = normalize[field](raw);
    if (!value) {
      warnings.add('Unrecognized ' + field + ' format');
      return;
    }
    if (conflicts.has(field)) return;
    const previous = values[field];
    if (!previous) {
      values[field] = value;
      return;
    }
    if (previous.toLowerCase() === value.toLowerCase()) return;
    // A bare work identifier and its explicit revision can coexist. Two different revisions cannot.
    if (field === 'arxiv_id') {
      const base = (id: string) => id.toLowerCase().replace(/v\d+$/, '');
      if (base(previous) === base(value) && (!/v\d+$/.test(previous) || !/v\d+$/.test(value))) {
        if (/v\d+$/.test(value)) values[field] = value;
        return;
      }
    }
    delete values[field];
    conflicts.add(field);
    warnings.add('Conflicting ' + field + ' identifiers');
  }

  function explicit(field: IdentifierField, ...aliases: string[]): void {
    for (const key of aliases) {
      const raw = data[key];
      if (raw == null || raw === '') continue;
      if (typeof raw !== 'string') warnings.add('Unrecognized ' + field + ' format');
      else if (raw.trim()) add(field, raw);
    }
  }
  explicit('doi', 'DOI', 'doi');
  explicit('arxiv_id', 'arXiv', 'arxiv', 'arXivID', 'arXivId', 'arxivId', 'arxiv_id');

  for (const url of strings(data, 'url', 'URL')) {
    if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(url)) add('doi', url);
    if (/^https?:\/\/(?:export\.)?arxiv\.org\/(?:abs|pdf|src|e-print)\//i.test(url)) add('arxiv_id', url);
    const record = url.match(/^https?:\/\/inspirehep\.net\/(?:api\/)?literature\/([^/?#]+)\/?(?:[?#]\S*)?$/i);
    if (record) add('inspire_recid', record[1]);
  }
  for (const archive of strings(data, 'archive', 'Archive')) {
    for (const location of strings(data, 'archiveLocation', 'archive_location', 'ArchiveLocation')) {
      if (/^inspire$/i.test(archive)) add('inspire_recid', location);
      if (/^arxiv$/i.test(archive)) add('arxiv_id', location);
      if (/^doi$/i.test(archive)) add('doi', location);
    }
  }

  // Treat only standalone identifiers and labeled fields as item metadata. A citation
  // mentioned in prose is not evidence for the identity of the containing item.
  const withoutCategory = (v: string) => v.replace(/\s+\[[a-z0-9.-]+\]$/i, '');
  for (const journal of strings(data, 'journalAbbreviation', 'journalAbbrev', 'JournalAbbreviation',
    'publicationTitle', 'PublicationTitle')) {
    const id = withoutCategory(journal);
    if (normalizeZoteroArxivId(id)) add('arxiv_id', id);
  }
  for (const extra of strings(data, 'extra', 'Extra')) {
    for (const rawLine of extra.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!/^(?:doi|arxiv|_eprint|inspire)\s*:/i.test(line)) {
        if (normalizeZoteroDoi(line)) add('doi', line);
        else if (normalizeZoteroArxivId(withoutCategory(line))) add('arxiv_id', withoutCategory(line));
        continue;
      }
      for (const entry of line.split(/(?:[;,]\s*|\s+)(?=(?:doi|arxiv|_eprint|inspire)\s*:)/i)) {
        const label = entry.match(/^(doi|arxiv|_eprint|inspire)\s*:\s*(.*)$/i);
        if (!label) continue;
        const field = label[1].toLowerCase();
        const value = label[2].trim();
        if (field === 'doi') add('doi', value);
        else if (field === 'inspire') add('inspire_recid', value.replace(/;$/, ''));
        else add('arxiv_id', withoutCategory(value));
      }
    }
  }

  return { ...values, ...(conflicts.size ? { conflicts: Array.from(conflicts) } : {}), warnings: Array.from(warnings) };
}

export function parseZoteroExtraIdentifiers(extra: string): Partial<Pick<ZoteroItemIdentifiers, IdentifierField | 'conflicts'>> {
  const { warnings: _warnings, ...values } = collectIdentifiers({ extra });
  return values;
}

export function extractZoteroItemIdentifiers(item: unknown): ZoteroItemIdentifiers {
  if (!isRecord(item)) throw invalidParams('Invalid Zotero item (expected object)');
  if (typeof item.key !== 'string' || !item.key.trim()) throw invalidParams('Invalid Zotero item: missing key');

  const data = isRecord(item.data) ? item.data : {};
  return {
    zotero_item_key: item.key.trim(),
    title: strings(data, 'title', 'Title')[0],
    ...collectIdentifiers(data),
  };
}

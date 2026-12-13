/** Bare paper identifiers. A revision, when present, starts at v1. */
export const ARXIV_ID_REGEX = /^(?:\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[a-z-]+)?\/\d{7})(?:v[1-9]\d*)?$/i;

/** Keep the requested revision on all metadata and content requests. */
export function normalizeArxivRevision(input: string): string | null {
  // Check the raw path before URL normalization can erase dot segments.
  const link = input.match(/^https?:\/\/(?:export\.)?arxiv\.org\/(abs|pdf|src|e-print)\/([^?#\s]+)(?:[?#]\S*)?$/i);
  let id = link ? link[2] : input.replace(/^arxiv:/i, '');
  if (link?.[1].toLowerCase() === 'pdf') id = id.replace(/\.pdf$/i, '');
  return ARXIV_ID_REGEX.test(id) ? id.replace(/V(?=\d+$)/, 'v') : null;
}

/** Work key for deduplication only. */
export function normalizeArxivId(input: string): string | null {
  return normalizeArxivRevision(input)?.replace(/v\d+$/, '') ?? null;
}

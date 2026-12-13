import type { IdentifierResult } from './identifiers.js';

/** Include identity fields even with narrow projections. No select requests all fields. */
export function augmentSelect(
  select: string | undefined,
  entity: string,
  lookup?: IdentifierResult['type'],
): string | undefined {
  if (!select) return select;
  const fields = select.split(',').map(f => f.trim()).filter(Boolean);
  const required = entity === 'works' ? ['id', 'doi'] : ['id'];
  if (lookup === 'pmid') required.push('ids');
  if (lookup === 'orcid' || lookup === 'ror') required.push(lookup);
  if (lookup === 'issn') required.push('issn', 'issn_l');
  for (const req of required) {
    if (!fields.includes(req)) fields.unshift(req);
  }
  return fields.join(',');
}

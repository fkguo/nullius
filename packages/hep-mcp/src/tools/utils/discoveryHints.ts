/**
 * NEW-CONN-01: Discovery next_actions hints.
 *
 * Deterministic rules that attach `next_actions` hints to discovery tool results,
 * guiding users toward the next logical step in the research pipeline.
 * Hint-only — never auto-executes.
 */

import {
  HEPDATA_SEARCH,
} from '@nullius/shared';

interface NextAction {
  tool: string;
  args: Record<string, unknown>;
  reason: string;
}

/**
 * Build next_actions for discovery results that contain papers.
 * Returns empty array if no papers found.
 */
export function discoveryNextActions(papers: unknown): NextAction[] {
  const actions: NextAction[] = [];
  const recids = extractRecids(papers);
  for (const recid of recids.slice(0, 5)) {
    actions.push({
      tool: HEPDATA_SEARCH,
      args: { inspire_recid: recid },
      reason: 'Search HEPData for experimental measurement data associated with this paper.',
    });
  }

  return actions;
}

/**
 * Extract INSPIRE recids (numeric) from papers array for HEPData lookup.
 */
function extractRecids(papers: unknown): number[] {
  if (!Array.isArray(papers)) return [];
  const recids: number[] = [];
  for (const paper of papers) {
    if (recids.length >= 5) break;
    if (!paper || typeof paper !== 'object') continue;
    const item = paper as Record<string, unknown>;
    const nested = item.identifiers as Record<string, unknown> | undefined;
    const raw = item.recid ?? item.id ?? nested?.recid;
    // HEPData takes a number. Never round a perfectly valid long string ID
    // into a hint for a different record.
    const id = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) recids.push(id);
  }
  return recids;
}

/**
 * Build next_actions for zotero import results.
 */
export function zoteroImportNextActions(identifiers: string[]): NextAction[] {
  if (identifiers.length === 0) return [];
  return [];
}

/**
 * Attach next_actions to a result object. Returns a new object with
 * `next_actions` merged in. If the result is not an object, wraps it.
 */
export function withNextActions<T>(result: T, nextActions: NextAction[]): T & { next_actions?: NextAction[] } {
  if (nextActions.length === 0) return result as T & { next_actions?: NextAction[] };
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { ...result, next_actions: nextActions };
  }
  return result as T & { next_actions?: NextAction[] };
}

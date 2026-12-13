import { createHash } from 'node:crypto';
import { invalidParams } from '@nullius/shared';

export interface PaginationOptions {
  per_page: number;
  page: number;
  cursor?: string;
  max_results?: number;
}

export const PAGE_START_ERROR = 'For max_results above per_page, start at page 1 or provide a cursor.';

export function validPageStart(args: PaginationOptions): boolean {
  return !!args.cursor || (args.page ?? 1) === 1 || args.max_results == null || args.max_results <= args.per_page;
}

// Only the upstream token or page number becomes a query parameter. Keep the
// count and page boundary across calls. Bound the prior ID list at one
// maximum-size page, independently of the length of the traversal.
export const CURSOR_ID_LIMIT = 200;
const PREFIX = 'oa-resume:';
export interface Position {
  start: string | number;
  offset: number;
  pageHash?: string;
  total?: number;
  /** Number preceding this page. Unknown for an external upstream cursor. */
  before?: number;
  previousPage?: string;
  priorIds?: string[];
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

export function encodePosition(query: string, pos: Position): string {
  const { start, offset, pageHash, total, before, previousPage, priorIds } = pos;
  const check = digest([query, start, offset, pageHash, total, before, previousPage, priorIds]);
  const payload = JSON.stringify({ start, offset, pageHash, total, before, previousPage, priorIds, check });
  return PREFIX + Buffer.from(payload).toString('base64url');
}

export function initialPosition(query: string, args: PaginationOptions): Position {
  if (!validPageStart(args)) throw invalidParams(PAGE_START_ERROR);
  const { cursor, page, per_page } = args;
  if (!cursor?.startsWith(PREFIX)) {
    const start = cursor ?? (page > 1 ? page : '*');
    return { start, offset: 0, priorIds: [], before: start === '*' ? 0 : undefined };
  }

  let pos: Position & { check: string };
  try {
    pos = JSON.parse(Buffer.from(cursor.slice(PREFIX.length), 'base64url').toString());
  } catch {
    throw invalidParams('Malformed OpenAlex continuation cursor');
  }
  if (!pos || pos.check !== digest([query, pos.start, pos.offset, pos.pageHash, pos.total, pos.before, pos.previousPage, pos.priorIds]) ||
      (pos.total !== undefined && (!Number.isSafeInteger(pos.total) || pos.total < 0)) ||
      (pos.before !== undefined && (!Number.isSafeInteger(pos.before) || pos.before < 0)) ||
      (pos.priorIds !== undefined && (!Array.isArray(pos.priorIds) || pos.priorIds.length > CURSOR_ID_LIMIT ||
        pos.priorIds.some(id => typeof id !== 'string') || new Set(pos.priorIds).size !== pos.priorIds.length)) ||
      (pos.previousPage !== undefined && typeof pos.previousPage !== 'string') ||
      !(typeof pos.start === 'string' ? pos.start.trim() : Number.isSafeInteger(pos.start) && pos.start > 0) ||
      !Number.isSafeInteger(pos.offset) || pos.offset < 0 || pos.offset >= per_page ||
      (pos.offset > 0 && typeof pos.pageHash !== 'string')) {
    throw invalidParams('Invalid continuation cursor. Reuse the same OpenAlex query and per_page.');
  }
  return pos;
}

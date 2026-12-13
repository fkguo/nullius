/**
 * OpenAlex API client functions.
 *
 * All functions go through the rate-limited singleton fetcher.
 * Bulk queries start with a cursor. Single pages can also use page numbers.
 */

import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { isDeepStrictEqual } from 'node:util';
import {
  fsyncParentDirectoryDurable,
  fileIdentityOfFd,
  invalidParams,
  McpError,
  notFound,
  unlinkIfSameFile,
  upstreamError,
  uniqueShortId,
} from '@nullius/shared';
import type { FileIdentity } from '@nullius/shared';
import { openalexFetch, getCostSummary, getResponseMeta, isBudgetExceeded } from './rateLimiter.js';
import { buildQueryParams } from './paramMapping.js';
import {
  CURSOR_ID_LIMIT, digest, encodePosition, initialPosition, PAGE_START_ERROR, validPageStart,
  type PaginationOptions, type Position,
} from './pagination.js';
import { augmentSelect } from './selectAugment.js';
import { detectIdentifier, entityId, identifierFilter, matchesIdentifier, shortId } from './identifiers.js';
import type { OpenAlexEntity as EntityType } from './identifiers.js';
import { guardPath } from './pathGuard.js';
import type {
  OpenAlexListResponse,
  OpenAlexGroupByEntry,
  OpenAlexAutocompleteResponse,
  OpenAlexEntity,
  Work,
} from './types.js';

// ── Data directory ────────────────────────────────────────────────────────────

function expandTilde(p: string): string {
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

export function getDataDir(): string {
  const explicit = process.env.OPENALEX_DATA_DIR;
  if (explicit?.trim().length) return path.resolve(expandTilde(explicit));
  const hepDataDir = process.env.HEP_DATA_DIR;
  if (hepDataDir?.trim().length) return path.resolve(path.join(expandTilde(hepDataDir), 'openalex'));
  return path.resolve(path.join(os.homedir(), '.nullius', 'openalex'));
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// ── Response parsing ──────────────────────────────────────────────────────────

async function parseJson<T>(response: Response, context: string): Promise<T> {
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw upstreamError(`${context}: failed to read response body`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    const snippet = text.slice(0, 200);
    throw upstreamError(`${context}: invalid JSON from OpenAlex: ${snippet}`);
  }
}

async function assertOk(response: Response, context: string): Promise<void> {
  if (response.ok) return;
  if (response.status === 404) {
    throw notFound(`${context}: not found (HTTP 404)`);
  }
  if (response.status === 400) {
    let msg = `${context}: bad request (HTTP 400)`;
    try {
      const body = await response.json() as { message?: string; error?: string };
      if (body.message) msg = `${context}: ${body.message}`;
      else if (body.error) msg = `${context}: ${body.error}`;
    } catch {}
    throw invalidParams(msg);
  }
  if (response.status === 401) {
    throw invalidParams(`${context}: invalid or missing API key (HTTP 401)`);
  }
  if (response.status === 403) {
    throw invalidParams(`${context}: quota exhausted or forbidden (HTTP 403)`);
  }
  throw upstreamError(`${context}: HTTP ${response.status}`);
}

// ── Pagination result types ───────────────────────────────────────────────────

export interface PaginatedResult<T> {
  total_count: number;
  returned_count: number;
  complete: boolean;
  stop_reason?: 'max_results' | 'budget_exceeded' | 'rate_limited' | 'incomplete_page' | 'unverified_cursor' | 'end_of_results';
  results?: T[];
  results_file?: string;
  results_sha256?: string;
  cursor?: string;
  has_more: boolean;
  cost: ReturnType<typeof getCostSummary>;
  _meta: ReturnType<typeof getResponseMeta>;
}

// ── Core pagination engine ────────────────────────────────────────────────────

async function paginatedFetch<T extends OpenAlexEntity>(
  basePath: string,
  qs: URLSearchParams,
  opts: PaginationOptions,
  entity?: EntityType,
  dataDir: () => string = getDataDir,
): Promise<PaginatedResult<T>> {
  const { per_page: perPage, max_results: limit } = opts;
  const bulk = limit != null && limit > perPage;
  qs.set('per-page', String(perPage));
  const query = `${basePath}?${qs}`;
  const first = initialPosition(query, opts);

  async function collect(write: (row: T) => void): Promise<PaginatedResult<T>> {
    const visited = new Set<string | number>();
    const seen = new Set<string>(first.priorIds);
    let position: Position | undefined = first;
    let total = first.total;
    let returned = 0;
    let reason: PaginatedResult<T>['stop_reason'];
    while (position) {
      if (bulk && isBudgetExceeded()) {
        reason = 'budget_exceeded';
        break;
      }
      const { start, offset }: Position = position;
      visited.add(start);
      const params = new URLSearchParams(qs);
      params.set(typeof start === 'number' ? 'page' : 'cursor', String(start));
      const context = `openalex ${basePath}`;
      let response: Response;
      try {
        response = await openalexFetch(`${basePath}?${params}`);
        await assertOk(response, context);
      } catch (err) {
        if (!bulk || !(err instanceof McpError && err.code === 'RATE_LIMIT')) throw err;
        reason = isBudgetExceeded() ? 'budget_exceeded' : 'rate_limited';
        break;
      }
      const data = await parseJson<OpenAlexListResponse<T>>(response, context);
      const rows = data?.results;
      const meta = data?.meta;
      if (!Array.isArray(rows) || rows.length > perPage || !Number.isSafeInteger(meta?.count) ||
          meta.count < 0 || (meta.next_cursor != null && typeof meta.next_cursor !== 'string')) {
        throw upstreamError(`${context}: malformed page`);
      }
      total ??= meta.count;
      const before: number | undefined = typeof start === 'number'
        ? Math.min((start - 1) * perPage, total) : position.before;
      if (meta.count !== total || (before ?? returned) + rows.length > total) {
        throw upstreamError(`${context}: page disagrees with the reported count. Restart the query.`);
      }

      // Only IDs preceding this page are carried across a partial-page
      // replay. The current page is checked in full against its fingerprint.
      const pageHash = entity && digest(rows.map(row => {
        const id = entityId(row, entity);
        if (!id) throw upstreamError(`${context}: missing or mismatched entity ID`);
        if (seen.has(id)) throw upstreamError(`${context}: repeated entity ID ${id}`);
        seen.add(id);
        return id;
      }));
      if (offset && (offset >= rows.length || position.pageHash !== pageHash)) {
        throw upstreamError(`${context}: page changed during continuation. Restart the query.`);
      }
      if (pageHash && position.previousPage === pageHash) {
        throw upstreamError(`${context}: repeated page of entity IDs`);
      }

      const end = limit == null ? rows.length : Math.min(rows.length, offset + limit - returned);
      for (let i = offset; i < end; i++) write(rows[i]);
      returned += end - offset;
      if (end < rows.length) {
        position = { start, offset: end, pageHash, before, total, previousPage: position.previousPage, priorIds: position.priorIds };
        reason = 'max_results';
        break;
      }

      // Numbered pages need not include next_cursor. Do not mistake the end
      // of a capped slice, or a missing cursor before the count, for exhaustion.
      const after: number | undefined = before === undefined ? undefined : before + rows.length;
      const next: string | number | undefined = meta.next_cursor ||
        (typeof start === 'number' && rows.length === perPage && start * perPage < total ? start + 1 : undefined);
      if (!next) {
        const target = qs.has('sample') ? Math.min(Number(qs.get('sample')), total) : total;
        if (after === undefined) reason = 'unverified_cursor';
        else if (after < target) reason = 'incomplete_page';
        else if (!first.priorIds) reason = 'unverified_cursor';
        else reason = 'end_of_results';
        position = undefined;
        break;
      }
      if (!rows.length || visited.has(next)) throw upstreamError(`${context}: pagination made no progress`);
      position = {
        start: next, offset: 0, total, before: after, previousPage: pageHash,
        priorIds: first.priorIds && seen.size <= CURSOR_ID_LIMIT ? [...seen] : undefined,
      };
      if (returned === limit) reason = 'max_results';
      if (!bulk || reason) break;
    }
    return {
      total_count: total ?? 0,
      returned_count: returned,
      complete: reason === 'end_of_results',
      stop_reason: reason,
      cursor: position && encodePosition(query, position),
      has_more: Boolean(position),
      cost: getCostSummary(),
      _meta: getResponseMeta(),
    };
  }

  if (!bulk) {
    const results: T[] = [];
    const status = await collect(row => results.push(row));
    return { ...status, results };
  }

  // Bulk mode: auto-paginate via cursor, write JSONL to file. The results dir
  // is held to the data dir, so a `results` link that leads out of it is
  // refused before anything is written.
  const baseDir = dataDir();
  const resultsDir = guardPath(baseDir, path.join(baseDir, 'results'), 'results dir');
  ensureDir(resultsDir);
  const realDir = fs.realpathSync(resultsDir);
  const directory = fs.statSync(realDir, { bigint: true });
  const checkDirectory = () => {
    const current = fs.statSync(resultsDir, { bigint: true });
    if (dataDir() !== baseDir || fs.realpathSync(resultsDir) !== realDir ||
        current.dev !== directory.dev || current.ino !== directory.ino) {
      throw invalidParams('OpenAlex results directory changed during export');
    }
  };
  const fileId = uniqueShortId((id) => fs.existsSync(path.join(resultsDir, `${id}.jsonl`)));
  const outFile = path.join(resultsDir, `${fileId}.jsonl`);
  // Fresh staging name beside the export, so publication stays within one
  // directory and no entry left at a predictable name is reused.
  const tmpFile = `${outFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;

  let status: PaginatedResult<T>;
  // 'wx+' includes O_CREAT|O_EXCL: the open fails on any existing entry at tmpFile,
  // a symlink included (whatever it points to), so the results can only land
  // in a file created here.
  const fd = fs.openSync(tmpFile, 'wx+');
  // Cleanup removes tmpFile only while it still names the file created here
  // (same device and inode); an entry someone else put at that name stays.
  let staged: FileIdentity | undefined;
  const removeStaged = () => {
    try { checkDirectory(); } catch { return; }
    unlinkIfSameFile(tmpFile, staged);
  };
  const hash = createHash('sha256');
  let results_sha256: string;
  try {
    staged = fileIdentityOfFd(fd);
    status = await collect(row => {
      const bytes = Buffer.from(JSON.stringify(row) + '\n');
      fs.writeFileSync(fd, bytes);
      hash.update(bytes);
    });
    fs.fsyncSync(fd);
    // A page fetch yields control. Check the staged bytes, including any
    // earlier rows that could have changed in place during a later fetch.
    results_sha256 = hash.digest('hex');
    const stored = createHash('sha256');
    const block = Buffer.allocUnsafe(65536);
    let offset = 0;
    const size = fs.fstatSync(fd).size;
    while (offset < size) {
      const n = fs.readSync(fd, block, 0, Math.min(block.length, size - offset), offset);
      if (!n) throw invalidParams('OpenAlex staging file truncated during export');
      stored.update(block.subarray(0, n));
      offset += n;
    }
    if (stored.digest('hex') !== results_sha256) throw invalidParams('OpenAlex results changed during export');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* best-effort */ }
    removeStaged();
    throw err;
  }
  // A staging file that cannot be closed is not committed.
  try {
    fs.closeSync(fd);
  } catch (err) {
    removeStaged();
    throw err;
  }

  // Publish without replacing a result another request created between pages.
  try {
    checkDirectory();
    const entry = fs.lstatSync(tmpFile, { bigint: true });
    if (!entry.isFile() || entry.dev !== staged.dev || entry.ino !== staged.ino || entry.nlink !== 1n) {
      throw invalidParams('OpenAlex staging file changed during export');
    }
    fs.linkSync(tmpFile, outFile);
  } finally {
    removeStaged();
  }
  fsyncParentDirectoryDurable(outFile);
  return { ...status, results_file: outFile, results_sha256 };
}

// ── Tool handlers ─────────────────────────────────────────────────────────────

import type { z } from 'zod';
import type {
  OpenAlexSearchSchema,
  OpenAlexSemanticSearchSchema,
  OpenAlexGetSchema,
  OpenAlexFilterSchema,
  OpenAlexGroupSchema,
  OpenAlexReferencesSchema,
  OpenAlexCitationsSchema,
  OpenAlexBatchSchema,
  OpenAlexAutocompleteSchema,
} from '../tools/schemas.js';

export async function handleSearch(
  args: z.output<typeof OpenAlexSearchSchema>,
  dataDir?: () => string,
): Promise<PaginatedResult<Work>> {
  const qs = buildQueryParams({
    search: args.query,
    filter: args.filter,
    sort: args.sort,
    select: augmentSelect(args.select, 'works'),
    ...(args.sample != null ? { sample: args.sample } : {}),
    ...(args.seed != null ? { seed: args.seed } : {}),
  });

  return paginatedFetch<Work>('/works', qs, args, 'works', dataDir);
}

export async function handleSemanticSearch(
  args: z.output<typeof OpenAlexSemanticSearchSchema>,
): Promise<PaginatedResult<Work>> {
  const qs = buildQueryParams({
    q: args.query,
    filter: args.filter,
    select: augmentSelect(args.select, 'works'),
  });

  return paginatedFetch<Work>('/works', qs, args);
}

function completeList<T>(data: OpenAlexListResponse<T>): boolean {
  return Array.isArray(data?.results) && !data.meta?.next_cursor && data.meta?.count === data.results.length;
}

export async function handleGet(
  args: z.output<typeof OpenAlexGetSchema>,
): Promise<{ entity_type: string; result: OpenAlexEntity; cost: ReturnType<typeof getCostSummary> }> {
  const target = detectIdentifier(args.id);
  if (!target) throw invalidParams('Unsupported or malformed OpenAlex identifier');
  if (args.entity && args.entity !== target.entity) {
    throw invalidParams(`Expected an identifier for ${args.entity}, got ${target.entity}`);
  }
  const filter = identifierFilter(target);
  const qs = buildQueryParams({
    filter,
    select: augmentSelect(args.select, target.entity, target.type),
  });
  const endpoint = `/${target.entity}${filter ? '' : '/' + target.normalized}`;
  const context = `openalex_get ${args.id}`;
  const response = await openalexFetch(qs.size ? `${endpoint}?${qs}` : endpoint);
  await assertOk(response, context);
  const data = await parseJson<OpenAlexEntity | OpenAlexListResponse<OpenAlexEntity>>(response, context);

  let result: OpenAlexEntity;
  if (!filter) {
    if (!data || typeof data !== 'object' || 'results' in data || !matchesIdentifier(target, data)) {
      throw upstreamError(`${context}: response does not match requested entity and ID`);
    }
    result = data;
  } else {
    const list = data as OpenAlexListResponse<OpenAlexEntity>;
    if (!completeList(list)) {
      throw upstreamError(`${context}: cannot verify a unique match in an incomplete or malformed list`);
    }
    if (list.results.length === 0) throw notFound(`Entity not found: ${args.id}`);
    const matches = list.results.filter(row => matchesIdentifier(target, row));
    if (matches.length !== 1) {
      throw upstreamError(`${context}: expected one matching ${target.type}, found ${matches.length}`);
    }
    result = matches[0];
  }
  return { entity_type: target.entity, result, cost: getCostSummary() };
}

export async function handleFilter(
  args: z.output<typeof OpenAlexFilterSchema>,
  dataDir?: () => string,
): Promise<PaginatedResult<OpenAlexEntity>> {
  const qs = buildQueryParams({
    filter: args.filter,
    search: args.search,
    sort: args.sort,
    select: augmentSelect(args.select, args.entity),
  });

  return paginatedFetch<OpenAlexEntity>(`/${args.entity}`, qs, args, args.entity, dataDir);
}

export async function handleGroup(
  args: z.output<typeof OpenAlexGroupSchema>,
): Promise<{
  entity_type: string;
  group_by: string;
  groups: OpenAlexGroupByEntry[];
  total_groups: number;
  cost: ReturnType<typeof getCostSummary>;
}> {
  const qs = buildQueryParams({
    group_by: args.group_by,
    filter: args.filter,
  });

  const response = await openalexFetch(`/${args.entity}?${qs}`);
  await assertOk(response, `openalex_group ${args.entity}`);
  const data = await parseJson<OpenAlexListResponse<OpenAlexEntity>>(
    response, `openalex_group ${args.entity}`,
  );

  return {
    entity_type: args.entity,
    group_by: args.group_by,
    groups: data.group_by ?? [],
    total_groups: data.meta.groups_count ?? (data.group_by?.length ?? 0),
    cost: getCostSummary(),
  };
}

export async function handleReferences(
  args: z.output<typeof OpenAlexReferencesSchema>,
): Promise<PaginatedResult<Work> & { unresolved_ids: string[]; unexpected_ids: string[] }> {
  // Outgoing edges come from the verified parent work, not a reverse lookup.
  if (args.per_page != null && (!Number.isInteger(args.per_page) || args.per_page < 1)) {
    throw invalidParams('per_page must be a positive integer');
  }
  const { result } = await handleGet({ id: args.work_id, entity: 'works', select: 'id,referenced_works' });
  const refs = result.referenced_works;
  if (!Array.isArray(refs) || !refs.every(id => typeof id === 'string')) {
    throw upstreamError('openalex_references: missing or malformed referenced_works');
  }
  const unresolved = new Set<string>();
  const unexpected = new Set<string>();
  const requested = new Set<string>();
  for (const raw of refs) {
    const id = shortId(raw, 'works');
    if (id) requested.add(id);
    else unresolved.add(raw);
  }
  const ids = [...requested];
  const total = ids.length + unresolved.size;
  const results: Work[] = [];
  let complete = true;
  const batchSize = Math.min(BATCH_CHUNK_SIZE, args.per_page ?? BATCH_CHUNK_SIZE);
  for (let i = 0; i < ids.length; i += batchSize) {
    const chunk = ids.slice(i, i + batchSize);
    const qs = buildQueryParams({
      filter: `ids.openalex:${chunk.join('|')}`,
      select: augmentSelect(args.select, 'works'),
      per_page: chunk.length,
    });
    const context = `openalex_references_chunk_${i}`;
    const response = await openalexFetch(`/works?${qs}`);
    await assertOk(response, context);
    const data = await parseJson<OpenAlexListResponse<Work>>(response, context);
    if (!Array.isArray(data?.results)) throw upstreamError(`${context}: invalid result list`);
    if (!completeList(data)) complete = false;
    const found = new Map<string, Work | null>();
    for (const work of data.results) {
      const id = entityId(work, 'works');
      if (!id || !chunk.includes(id)) {
        unexpected.add(id ?? String(work?.id));
      } else {
        // An exact repeat contributes one edge. Conflicting records cannot resolve it.
        const previous = found.get(id);
        found.set(id, previous === undefined || isDeepStrictEqual(previous, work) ? work : null);
      }
    }
    for (const id of chunk) {
      const work = found.get(id);
      if (work) results.push(work);
      else unresolved.add(id);
    }
  }
  return {
    total_count: total,
    returned_count: results.length,
    complete: complete && unresolved.size === 0 && unexpected.size === 0,
    unresolved_ids: [...unresolved],
    unexpected_ids: [...unexpected],
    stop_reason: 'end_of_results',
    results,
    has_more: false,
    cost: getCostSummary(),
    _meta: getResponseMeta(),
  };
}

export async function handleCitations(
  args: z.output<typeof OpenAlexCitationsSchema>,
  dataDir?: () => string,
): Promise<PaginatedResult<Work>> {
  if (!validPageStart(args)) throw invalidParams(PAGE_START_ERROR);
  const workId = shortId(args.work_id, 'works') ??
    shortId((await handleGet({ id: args.work_id, entity: 'works', select: 'id' })).result.id, 'works');
  if (!workId) throw upstreamError('openalex_citations: missing work ID');

  const citesFilter = args.filter
    ? `cites:${workId},${args.filter}`
    : `cites:${workId}`;
  const qs = buildQueryParams({
    filter: citesFilter,
    sort: args.sort,
    select: augmentSelect(args.select, 'works'),
  });

  return paginatedFetch<Work>('/works', qs, args, 'works', dataDir);
}

// Batch lookup chunk size — OpenAlex pipe-OR has a URL length limit (~4000 bytes)
const BATCH_CHUNK_SIZE = 50;

export async function handleBatch(
  args: z.output<typeof OpenAlexBatchSchema>,
): Promise<{
  total_requested: number;
  total_found: number;
  results: Array<{ id_input: string; status: 'found' | 'not_found' | 'error'; result?: OpenAlexEntity; error?: string }>;
  cost: ReturnType<typeof getCostSummary>;
}> {
  const results: Array<{ id_input: string; status: 'found' | 'not_found' | 'error'; result?: OpenAlexEntity; error?: string }> = [];

  // Group IDs into chunks to avoid URL length overflow
  for (let i = 0; i < args.ids.length; i += BATCH_CHUNK_SIZE) {
    const chunk = args.ids.slice(i, i + BATCH_CHUNK_SIZE);

    const byEndpoint = new Map<EntityType, Array<{ input: string; id: string }>>();
    const otherIds: string[] = [];
    for (const input of chunk) {
      const detected = detectIdentifier(input);
      if (detected?.type === 'openalex' || detected?.type === 'openalex_url') {
        const group = byEndpoint.get(detected.entity) ?? [];
        group.push({ input, id: detected.normalized });
        byEndpoint.set(detected.entity, group);
      } else {
        otherIds.push(input);
      }
    }

    for (const [endpoint, group] of byEndpoint) {
      try {
        const qs = buildQueryParams({
          filter: `ids.openalex:${group.map(row => row.id).join('|')}`,
          per_page: group.length,
          select: augmentSelect(args.select, endpoint),
        });
        const response = await openalexFetch(`/${endpoint}?${qs}`);
        await assertOk(response, 'openalex_batch');
        const data = await parseJson<OpenAlexListResponse<OpenAlexEntity>>(response, 'openalex_batch');
        if (!completeList(data)) throw upstreamError('openalex_batch: incomplete or invalid result list');
        const requested = new Set(group.map(({ id }) => id));
        const returned = data.results.map(row => entityId(row, endpoint));
        const uncertain = returned.some(id => !id || !requested.has(id)) || new Set(returned).size !== returned.length;
        for (const { input, id } of group) {
          const found = data.results.filter(r => entityId(r, endpoint) === id);
          if (found.length > 1) {
            results.push({ id_input: input, status: 'error', error: 'Multiple matching entities' });
          } else if (found.length === 1) {
            results.push({ id_input: input, status: 'found', result: found[0] });
          } else {
            results.push(uncertain
              ? { id_input: input, status: 'error', error: 'Unexpected or repeated batch identities; missing result is unverified' }
              : { id_input: input, status: 'not_found' });
          }
        }
      } catch (err) {
        for (const { input } of group) {
          results.push({ id_input: input, status: 'error', error: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    // Fetch others individually
    for (const id of otherIds) {
      try {
        const r = await handleGet({ id, select: args.select });
        results.push({ id_input: id, status: 'found', result: r.result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof McpError && err.code === 'NOT_FOUND') {
          results.push({ id_input: id, status: 'not_found' });
        } else {
          results.push({ id_input: id, status: 'error', error: msg });
        }
      }
    }
  }

  return {
    total_requested: args.ids.length,
    total_found: results.filter(r => r.status === 'found').length,
    results,
    cost: getCostSummary(),
  };
}

export async function handleAutocomplete(
  args: z.output<typeof OpenAlexAutocompleteSchema>,
): Promise<{ entity_type: string; results: OpenAlexAutocompleteResponse['results']; cost: ReturnType<typeof getCostSummary> }> {
  const qs = new URLSearchParams({ q: args.query });
  const response = await openalexFetch(`/autocomplete/${args.entity}?${qs}`);
  await assertOk(response, `openalex_autocomplete ${args.entity}`);
  const data = await parseJson<OpenAlexAutocompleteResponse>(response, `openalex_autocomplete ${args.entity}`);

  return {
    entity_type: args.entity,
    results: data.results,
    cost: getCostSummary(),
  };
}

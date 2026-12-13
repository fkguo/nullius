import * as fs from 'fs';
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';

import { buildArxivUrl, invalidParams, McpError, notFound, shortId, upstreamError, writeBytesAtomicDurable } from '@nullius/shared';

import type { Paper } from '@nullius/shared';
import * as inspireApi from './inspireClient.js';
import * as crossrefApi from './crossrefClient.js';
import {
  zoteroConnectorPostJson,
  zoteroConnectorPostVoid,
  zoteroGetBinary,
  zoteroGetJson,
  zoteroGetJsonAllow404,
  zoteroGetText,
  zoteroPostJson,
  zoteroPutJson,
} from './client.js';
import { zoteroInspireWrite, pingZoteroWriteEndpoint } from '../shared/zotero/writeApi.js';
import {
  createConfirmAction,
  type ZoteroAddConfirmPayloadV1,
  type ZoteroStrongIdentifiers,
  type ZoteroSelection,
  type ZoteroUpdateTarget,
  type ZoteroDeleteConfirmPayloadV1,
} from './confirm.js';
import {
  extractZoteroItemIdentifiers,
  type ZoteroItemIdentifiers,
  normalizeZoteroArxivId,
  normalizeZoteroDoi,
  normalizeZoteroInspireRecid,
} from './identifiers.js';
import {
  isRecord,
  normalizeZoteroKey,
  parseAttachmentSummaries,
  verifyZoteroChildren,
  isPdfAttachment,
} from '../shared/zotero/helpers.js';

function isRecordWithKey(value: unknown): value is { key: string; data?: unknown } {
  return isRecord(value) && typeof value.key === 'string' && Boolean(value.key.trim());
}

function readStringField(obj: Record<string, unknown>, candidates: string[]): string | undefined {
  for (const key of candidates) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function readNumberField(obj: Record<string, unknown>, candidates: string[]): number | undefined {
  for (const key of candidates) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function normalizeZoteroExactIdentifier(value: string, fieldName: string): string {
  const v = value.trim();
  if (!v) throw invalidParams(`${fieldName} cannot be empty`);
  return v;
}

function buildZoteroSelectUri(itemKey: string): string {
  return `zotero://select/library/items/${encodeURIComponent(itemKey)}`;
}

function checkPdfHeader(bytes: Uint8Array): void {
  if (!Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-')) {
    throw upstreamError('Zotero attachment declared as PDF is missing its PDF header');
  }
}

function sha256FileHex(filePath: string, expectPdf = false): { sha256: string; bytes: number } {
  const h = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  let bytes = 0;
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      if (expectPdf && !offset) checkPdfHeader(buf.subarray(0, n));
      h.update(buf.subarray(0, n));
      offset += n;
      bytes += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: h.digest('hex'), bytes };
}

function resolveZoteroDataDir(): string {
  const raw = process.env.ZOTERO_DATA_DIR;
  if (!raw || !raw.trim()) {
    return path.join(os.homedir(), 'Zotero');
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  if (trimmed === '~') {
    return os.homedir();
  }
  return trimmed;
}

function resolveZoteroFulltextCachePath(attachmentKey: string): string {
  const dataDir = resolveZoteroDataDir();
  return path.join(dataDir, 'storage', attachmentKey, '.zotero-ft-cache');
}

function toZoteroCreators(paper: Paper): ZoteroCreatorSummary[] {
  if (paper.author_details) {
    return paper.author_details.map(author => author.last_name
      ? { creatorType: 'author', firstName: author.first_name ?? '', lastName: author.last_name }
      : { creatorType: 'author', name: author.full_name });
  }
  // INSPIRE supplies family, given. Keep undelimited names intact.
  return paper.authors.map(name => {
    const comma = name.indexOf(',');
    if (comma <= 0) return { creatorType: 'author', name };
    return { creatorType: 'author', lastName: name.slice(0, comma).trim(), firstName: name.slice(comma + 1).trim() };
  });
}

function buildExtraWithIdentifiers(paper: Paper): string {
  const lines: string[] = [];
  if (paper.arxiv_id) {
    const primary = paper.arxiv_categories?.[0];
    if (primary && /^\d/.test(paper.arxiv_id)) lines.push(`arXiv:${paper.arxiv_id} [${primary}]`);
    else lines.push(`arXiv:${paper.arxiv_id}`);
  }
  return lines.join('\n');
}

function buildZoteroItemFromPaper(paper: Paper): Record<string, unknown> {
  const journal = paper.publication?.journal;
  // Both clients admit only journal records or identified preprints.
  const itemType = paper.publication ? 'journalArticle' : 'preprint';
  const year = paper.publication ? paper.publication.year : paper.year;
  const doi = paper.doi && normalizeZoteroDoi(paper.doi);
  if (paper.doi && !doi) throw invalidParams('Invalid DOI in source metadata');
  const doiUrl = doi && 'https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/');

  return {
    itemType,
    title: paper.title,
    creators: toZoteroCreators(paper),
    date: year ? String(year) : undefined,
    DOI: doi,
    url: paper.arxiv_url || doiUrl || paper.inspire_url,
    publicationTitle: journal,
    volume: paper.publication?.volume,
    pages: paper.publication?.pages,
    issue: paper.publication?.issue,
    archive: paper.recid ? 'INSPIRE' : undefined,
    archiveLocation: paper.recid ? String(paper.recid) : undefined,
    extra: buildExtraWithIdentifiers(paper),
  };
}

type ZoteroCreatorSummary = { creatorType?: string; name?: string; firstName?: string; lastName?: string };

type ZoteroItemDataSummary = {
  itemType?: string;
  title?: string;
  creators?: ZoteroCreatorSummary[];
  creator_count?: number;
  author_count?: number;
  creators_truncated?: boolean;
  date?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  DOI?: string;
  url?: string;
  publicationTitle?: string;
  archive?: string;
  archiveLocation?: string;
};

function summarizeZoteroItemData(data: Record<string, unknown>): ZoteroItemDataSummary {
  const pick = (k: string) => (Object.prototype.hasOwnProperty.call(data, k) ? (data as any)[k] : undefined);
  const safeString = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : undefined);

  const title = safeString(pick('title')) ?? safeString(pick('Title'));
  const itemType = safeString(pick('itemType')) ?? safeString(pick('item_type'));
  const doi = readStringField(data, ['DOI', 'doi']);
  const url = readStringField(data, ['url', 'URL']);
  const date = safeString(pick('date'));
  const publicationTitle = safeString(pick('publicationTitle'));
  const archive = safeString(pick('archive'));
  const archiveLocation = readStringField(data, ['archiveLocation', 'archive_location']);

  const creatorsRaw = pick('creators');
  const creators = Array.isArray(creatorsRaw)
    ? creatorsRaw
        .slice(0, 10)
        .map(c => {
          if (!isRecord(c)) return null;
          const creatorType = typeof c.creatorType === 'string' ? c.creatorType : undefined;
          const name = typeof c.name === 'string' ? c.name : undefined;
          const firstName = typeof c.firstName === 'string' ? c.firstName : undefined;
          const lastName = typeof c.lastName === 'string' ? c.lastName : undefined;
          return { creatorType, name, firstName, lastName };
        })
        .filter(Boolean) as ZoteroCreatorSummary[]
    : undefined;

  return {
    itemType,
    title,
    creators,
    creator_count: Array.isArray(creatorsRaw) ? creatorsRaw.length : undefined,
    author_count: Array.isArray(creatorsRaw)
      ? creatorsRaw.filter(c => isRecord(c) && c.creatorType === 'author').length
      : undefined,
    creators_truncated: Array.isArray(creatorsRaw) ? creatorsRaw.length > (creators?.length ?? 0) : undefined,
    date,
    volume: safeString(pick('volume')),
    issue: safeString(pick('issue')),
    pages: safeString(pick('pages')),
    DOI: doi,
    url,
    publicationTitle,
    archive,
    archiveLocation,
  };
}

type ZoteroItemSummary = {
  item_key: string;
  item_type?: string;
  title?: string;
  select_uri: string;
  identifiers: { doi?: string; arxiv_id?: string; inspire_recid?: string };
  conflicts?: ZoteroItemIdentifiers['conflicts'];
  warnings?: string[];
  creators?: ZoteroCreatorSummary[];
  creator_count?: number;
  author_count?: number;
  creators_truncated?: boolean;
  date?: string;
  publication_title?: string;
};

type ZoteroItemSummaryWithAttachments = ZoteroItemSummary & { attachment_keys?: string[] };

function buildZoteroItemSummary(item: unknown, extracted?: ZoteroItemIdentifiers): ZoteroItemSummary | null {
  if (!isRecordWithKey(item)) return null;
  const data = isRecord((item as any).data) ? ((item as any).data as Record<string, unknown>) : {};
  const summary = summarizeZoteroItemData(data);
  const parsed = extracted ?? extractZoteroItemIdentifiers(item);
  const title = summary.title ?? parsed.title;

  return {
    item_key: parsed.zotero_item_key,
    item_type: summary.itemType,
    title,
    select_uri: buildZoteroSelectUri(parsed.zotero_item_key),
    identifiers: {
      doi: parsed.doi,
      arxiv_id: parsed.arxiv_id,
      inspire_recid: parsed.inspire_recid,
    },
    conflicts: parsed.conflicts,
    warnings: parsed.warnings.length ? parsed.warnings : undefined,
    creators: summary.creators,
    creator_count: summary.creator_count,
    author_count: summary.author_count,
    creators_truncated: summary.creators_truncated,
    date: summary.date,
    publication_title: summary.publicationTitle,
  };
}

export async function zoteroListCollections(params?: {
  limit?: number;
  start?: number;
}): Promise<{
  meta: { url: string; status: number; total_results?: number };
  collections: unknown[];
}> {
  const limit = params?.limit ?? 50;
  const start = params?.start ?? 0;
  const res = await zoteroGetJson<unknown[]>('/users/0/collections', { limit, start });
  return { meta: res.meta, collections: res.data };
}

export async function zoteroListItems(params?: {
  collection_key?: string;
  limit?: number;
  start?: number;
}): Promise<{
  meta: { url: string; status: number; total_results?: number };
  scope: { kind: 'collection'; collection_key: string } | { kind: 'library_top' };
  items: unknown[];
}> {
  const limit = params?.limit ?? 20;
  const start = params?.start ?? 0;
  const collectionKey = params?.collection_key ? normalizeZoteroKey(params.collection_key, 'collection_key') : undefined;

  if (collectionKey) {
    const res = await zoteroGetJson<unknown[]>(`/users/0/collections/${encodeURIComponent(collectionKey)}/items/top`, { limit, start });
    return { meta: res.meta, scope: { kind: 'collection', collection_key: collectionKey }, items: res.data };
  }

  const res = await zoteroGetJson<unknown[]>('/users/0/items/top', { limit, start });
  return { meta: res.meta, scope: { kind: 'library_top' }, items: res.data };
}

type ZoteroItemsScope = { kind: 'collection'; collection_key: string } | { kind: 'library' };

async function queryZoteroItems(params: {
  scope: ZoteroItemsScope;
  top_level_only: boolean;
  q?: string;
  qmode?: 'titleCreatorYear' | 'everything';
  tag?: string;
  itemType?: string;
  includeTrashed?: boolean;
  sort?: 'dateAdded' | 'dateModified' | 'title' | 'creator' | 'itemType' | 'date';
  direction?: 'asc' | 'desc';
  limit: number;
  start: number;
}): Promise<{ meta: { url: string; status: number; total_results?: number }; items: unknown[] }> {
  const pathname = (() => {
    if (params.scope.kind === 'collection') {
      const base = `/users/0/collections/${encodeURIComponent(params.scope.collection_key)}/items`;
      return params.top_level_only ? `${base}/top` : base;
    }
    return params.top_level_only ? '/users/0/items/top' : '/users/0/items';
  })();

  const res = await zoteroGetJson<unknown[]>(pathname, {
    q: params.q,
    qmode: params.q ? params.qmode : undefined,
    tag: params.tag,
    itemType: params.itemType,
    includeTrashed: params.includeTrashed ? 1 : undefined,
    sort: params.sort,
    direction: params.direction,
    limit: params.limit,
    start: params.start,
  });

  if (!Array.isArray(res.data)) throw upstreamError('Invalid Zotero item search response');
  return { meta: res.meta, items: res.data };
}

export async function zoteroSearchItems(params: {
  q?: string;
  qmode?: 'titleCreatorYear' | 'everything';
  tag?: string;
  item_type?: string;
  collection_key?: string;
  top_level_only?: boolean;
  include_trashed?: boolean;
  sort?: 'dateAdded' | 'dateModified' | 'title' | 'creator' | 'itemType' | 'date';
  direction?: 'asc' | 'desc';
  limit?: number;
  start?: number;
}): Promise<{
  meta: { url: string; status: number; total_results?: number };
  scope: { kind: 'collection'; collection_key: string } | { kind: 'library' };
  query: {
    q?: string;
    qmode?: 'titleCreatorYear' | 'everything';
    tag?: string;
    item_type?: string;
    collection_key?: string;
    top_level_only: boolean;
    include_trashed: boolean;
    sort?: 'dateAdded' | 'dateModified' | 'title' | 'creator' | 'itemType' | 'date';
    direction?: 'asc' | 'desc';
    limit: number;
    start: number;
  };
  items: ZoteroItemSummary[];
  summary: { returned: number; total_results_header?: number };
}> {
  const q = params.q?.trim() || undefined;
  const tag = params.tag?.trim() || undefined;
  const itemType = params.item_type?.trim() || undefined;
  const collectionKey = params.collection_key ? normalizeZoteroKey(params.collection_key, 'collection_key') : undefined;
  const topLevelOnly = params.top_level_only ?? true;
  const includeTrashed = params.include_trashed ?? false;
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
  const start = Math.max(params.start ?? 0, 0);

  const scope = collectionKey ? { kind: 'collection' as const, collection_key: collectionKey } : { kind: 'library' as const };
  const res = await queryZoteroItems({
    scope,
    top_level_only: topLevelOnly,
    q,
    qmode: q ? params.qmode ?? 'titleCreatorYear' : undefined,
    tag,
    itemType,
    includeTrashed,
    sort: params.sort,
    direction: params.direction,
    limit,
    start,
  });

  const items: ZoteroItemSummary[] = [];

  for (const item of res.items) {
    const summary = buildZoteroItemSummary(item);
    if (!summary) continue;
    items.push(summary);
  }

  return {
    meta: res.meta,
    scope,
    query: {
      q,
      qmode: q ? (params.qmode ?? 'titleCreatorYear') : undefined,
      tag,
      item_type: itemType,
      collection_key: collectionKey,
      top_level_only: topLevelOnly,
      include_trashed: includeTrashed,
      sort: params.sort,
      direction: params.direction,
      limit,
      start,
    },
    items,
    summary: {
      returned: items.length,
      total_results_header: res.meta.total_results,
    },
  };
}

function sha256HexString(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function verifiedItemData(item: unknown, key: string): Record<string, unknown> {
  if (!isRecord(item) || item.key !== key || !isRecord(item.data) ||
      (item.data.key !== undefined && item.data.key !== key)) {
    throw upstreamError('Zotero returned a missing or mismatched item key', { item_key: key });
  }
  if (typeof item.data.itemType !== 'string' || !item.data.itemType.trim()) {
    throw upstreamError('Zotero returned an item without an item type', { item_key: key });
  }
  return item.data;
}

async function readZoteroAttachments(itemKey: string) {
  const res = await zoteroGetJson<unknown>(`/users/0/items/${encodeURIComponent(itemKey)}/children`);
  verifyZoteroChildren(res.data, itemKey, res.meta.total_results);
  return parseAttachmentSummaries(res.data);
}

export async function zoteroGetItem(params: { item_key: string }): Promise<{
  item_key: string;
  select_uri: string;
  identifiers: { doi?: string; arxiv_id?: string; inspire_recid?: string; title?: string };
  item: unknown;
  conflicts?: ZoteroItemIdentifiers['conflicts'];
  warnings: string[];
}> {
  const itemKey = normalizeZoteroKey(params.item_key, 'item_key');
  const res = await zoteroGetJson<unknown>(`/users/0/items/${encodeURIComponent(itemKey)}`);
  verifiedItemData(res.data, itemKey);
  const extracted = extractZoteroItemIdentifiers(res.data);
  return {
    item_key: itemKey,
    select_uri: buildZoteroSelectUri(itemKey),
    identifiers: {
      doi: extracted.doi,
      arxiv_id: extracted.arxiv_id,
      inspire_recid: extracted.inspire_recid,
      title: extracted.title,
    },
    item: res.data,
    conflicts: extracted.conflicts,
    warnings: extracted.warnings,
  };
}

export async function zoteroGetItemAttachments(params: { item_key: string }): Promise<{
  item_key: string;
  select_uri: string;
  attachments: Array<{
    attachment_key: string;
    select_uri: string;
    filename?: string;
    content_type?: string;
    link_mode?: string;
    is_pdf: boolean;
  }>;
  summary: { attachments_total: number; pdf_attachments_total: number };
}> {
  const itemKey = normalizeZoteroKey(params.item_key, 'item_key');
  const attachments = (await readZoteroAttachments(itemKey)).map(att => ({
    ...att,
    select_uri: buildZoteroSelectUri(att.attachment_key),
    is_pdf: isPdfAttachment(att),
  }));
  const pdf = attachments.filter(a => a.is_pdf).length;
  return {
    item_key: itemKey,
    select_uri: buildZoteroSelectUri(itemKey),
    attachments,
    summary: { attachments_total: attachments.length, pdf_attachments_total: pdf },
  };
}

export async function zoteroDownloadAttachment(params: { attachment_key: string }): Promise<{
  attachment_key: string;
  select_uri: string;
  filename?: string;
  content_type?: string;
  link_mode?: string;
  file_path: string;
  sha256: string;
  size: number;
  source: 'file_redirect' | 'inline_bytes';
  meta: { item_url: string; file_url: string; redirected_location?: string };
}> {
  const attachmentKey = normalizeZoteroKey(params.attachment_key, 'attachment_key');

  const itemRes = await zoteroGetJson<Record<string, unknown>>(`/users/0/items/${encodeURIComponent(attachmentKey)}`);
  const data = verifiedItemData(itemRes.data, attachmentKey);
  if (data.itemType !== 'attachment') {
    throw upstreamError('Zotero item is not an attachment', { attachment_key: attachmentKey });
  }
  const filename = typeof data.filename === 'string' ? data.filename : undefined;
  const contentType = typeof data.contentType === 'string' ? data.contentType : undefined;
  const linkMode = typeof data.linkMode === 'string' ? data.linkMode : undefined;

  const expectPdf = contentType?.split(';')[0].trim().toLowerCase() === 'application/pdf' ||
    (!contentType && /\.pdf$/i.test(filename ?? ''));
  const fileRes = await zoteroGetBinary(`/users/0/items/${encodeURIComponent(attachmentKey)}/file`);

  if (fileRes.kind === 'file') {
    if (!fs.existsSync(fileRes.filePath)) {
      throw notFound('Zotero attachment file not found on disk', {
        attachment_key: attachmentKey,
        file_path: fileRes.filePath,
      });
    }
    const stat = fs.statSync(fileRes.filePath);
    if (!stat.isFile()) {
      throw invalidParams('Zotero attachment file path is not a file', { file_path: fileRes.filePath });
    }

    const { sha256, bytes } = sha256FileHex(fileRes.filePath, expectPdf);
    if (!bytes) throw upstreamError('Zotero returned an empty attachment', { attachment_key: attachmentKey });
    return {
      attachment_key: attachmentKey,
      select_uri: buildZoteroSelectUri(attachmentKey),
      filename,
      content_type: contentType,
      link_mode: linkMode,
      file_path: fileRes.filePath,
      sha256,
      size: bytes,
      source: 'file_redirect',
      meta: {
        item_url: itemRes.meta.url,
        file_url: fileRes.url,
        redirected_location: fileRes.location,
      },
    };
  }

  if (expectPdf && fileRes.bytes.length) checkPdfHeader(fileRes.bytes);
  if (!fileRes.bytes.length) throw upstreamError('Zotero returned an empty attachment', { attachment_key: attachmentKey });
  const tmpName = `zotero-mcp-${attachmentKey}-${shortId()}`;
  const tmpPath = path.join(os.tmpdir(), tmpName);
  writeBytesAtomicDurable(tmpPath, Buffer.from(fileRes.bytes));
  const sha256 = inspireApi.sha256Hex(fileRes.bytes);

  return {
    attachment_key: attachmentKey,
    select_uri: buildZoteroSelectUri(attachmentKey),
    filename,
    content_type: contentType,
    link_mode: linkMode,
    file_path: tmpPath,
    sha256,
    size: fileRes.bytes.length,
    source: 'inline_bytes',
    meta: {
      item_url: itemRes.meta.url,
      file_url: fileRes.url,
    },
  };
}

export async function zoteroGetAttachmentFulltext(params: { attachment_key: string }): Promise<{
  attachment_key: string;
  status: 'ok' | 'not_indexed';
  source: 'ft_cache_file';
  zotero_data_dir: string;
  file_path?: string;
  expected_cache_path: string;
  size?: number;
  guidance?: string[];
}> {
  const attachmentKey = normalizeZoteroKey(params.attachment_key, 'attachment_key');
  const zoteroDataDir = resolveZoteroDataDir();
  const cachePath = resolveZoteroFulltextCachePath(attachmentKey);

  if (!fs.existsSync(cachePath)) {
    return {
      attachment_key: attachmentKey,
      status: 'not_indexed',
      source: 'ft_cache_file',
      zotero_data_dir: zoteroDataDir,
      expected_cache_path: cachePath,
      guidance: [
        'Ensure Zotero has indexed the attachment (Full Text Indexing).',
        'Verify ZOTERO_DATA_DIR points to the Zotero data directory containing storage/<attachmentKey>/.zotero-ft-cache.',
      ],
    };
  }

  const stat = fs.statSync(cachePath);
  if (!stat.isFile() || stat.size <= 0) {
    return {
      attachment_key: attachmentKey,
      status: 'not_indexed',
      source: 'ft_cache_file',
      zotero_data_dir: zoteroDataDir,
      expected_cache_path: cachePath,
      guidance: ['Zotero fulltext cache exists but is empty; re-index the attachment in Zotero.'],
    };
  }

  return {
    attachment_key: attachmentKey,
    status: 'ok',
    source: 'ft_cache_file',
    zotero_data_dir: zoteroDataDir,
    expected_cache_path: cachePath,
    file_path: cachePath,
    size: stat.size,
  };
}

function normalizePathPart(part: string): string {
  return part.replace(/\s+/g, ' ').trim();
}

function samePathParts(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isConnectorTargetNode(value: unknown): value is { id: string; name: string; level: number } {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && typeof value.name === 'string' && typeof value.level === 'number';
}

function resolveConnectorSelectedTargetId(params: { selectedId: string; targetIds: string[] }): string | undefined {
  const { selectedId, targetIds } = params;
  if (targetIds.includes(selectedId)) return selectedId;
  const candidates = targetIds.filter(id => id.startsWith(`${selectedId}/`) || id.endsWith(`/${selectedId}`));
  if (candidates.length === 1) return candidates[0];
  return undefined;
}

async function listAllZoteroCollections(): Promise<unknown[]> {
  const out: unknown[] = [];
  const limit = 200;
  let start = 0;

  for (let page = 0; page < 100; page += 1) {
    const res = await zoteroGetJson<unknown[]>('/users/0/collections', { limit, start });
    const data = Array.isArray(res.data) ? res.data : [];
    out.push(...data);
    if (data.length < limit) break;
    start += limit;
    if (res.meta.total_results !== undefined && out.length >= res.meta.total_results) break;
  }

  return out;
}

function buildLocalCollectionPaths(collections: unknown[]): Array<{ key: string; pathParts: string[] }> {
  const nodes = new Map<string, { name: string; parent?: string }>();

  for (const c of collections) {
    if (!isRecord(c)) continue;
    const key = typeof c.key === 'string' ? c.key.trim() : '';
    if (!key) continue;
    const data = isRecord(c.data) ? c.data : {};
    const name = typeof data.name === 'string' ? normalizePathPart(data.name) : '';
    if (!name) continue;
    const parentCollection =
      typeof data.parentCollection === 'string' && data.parentCollection.trim() ? data.parentCollection.trim() : undefined;
    nodes.set(key, { name, parent: parentCollection });
  }

  const cache = new Map<string, string[]>();
  const resolving = new Set<string>();

  function resolvePath(key: string): string[] | undefined {
    const cached = cache.get(key);
    if (cached) return cached;
    const node = nodes.get(key);
    if (!node) return undefined;
    if (resolving.has(key)) return undefined;
    resolving.add(key);
    const parentPath = node.parent ? resolvePath(node.parent) : [];
    resolving.delete(key);
    const p = [...(parentPath ?? []), node.name];
    cache.set(key, p);
    return p;
  }

  const out: Array<{ key: string; pathParts: string[] }> = [];
  for (const key of nodes.keys()) {
    const pathParts = resolvePath(key);
    if (!pathParts || pathParts.length === 0) continue;
    out.push({ key, pathParts });
  }

  return out;
}

async function listAllZoteroCollectionsWithMeta(): Promise<{
  meta: { url: string; status: number; total_results?: number };
  collections: unknown[];
}> {
  const out: unknown[] = [];
  const limit = 200;
  let start = 0;
  let meta: { url: string; status: number; total_results?: number } | undefined;

  for (let page = 0; page < 100; page += 1) {
    const res = await zoteroGetJson<unknown[]>('/users/0/collections', { limit, start });
    if (!meta) meta = res.meta;
    const data = Array.isArray(res.data) ? res.data : [];
    out.push(...data);
    if (data.length < limit) break;
    start += limit;
    if (res.meta.total_results !== undefined && out.length >= res.meta.total_results) break;
  }

  return { meta: meta ?? { url: '/users/0/collections', status: 200 }, collections: out };
}

export async function zoteroListCollectionPaths(params?: {
  query?: string;
  match?: 'contains' | 'starts_with';
  case_sensitive?: boolean;
  limit?: number;
  start?: number;
}): Promise<{
  meta: { url: string; status: number; total_results?: number };
  query: { query?: string; match: 'contains' | 'starts_with'; case_sensitive: boolean; limit: number; start: number };
  collection_paths: Array<{ collection_key: string; path_parts: string[]; path: string }>;
  summary: { returned: number; total: number; filtered: number };
}> {
  const qRaw = typeof params?.query === 'string' ? params.query.trim() : '';
  const query = qRaw ? qRaw : undefined;
  const match = params?.match ?? 'contains';
  const caseSensitive = params?.case_sensitive ?? false;
  const limit = Math.min(Math.max(Math.trunc(params?.limit ?? 200), 1), 500);
  const start = Math.max(Math.trunc(params?.start ?? 0), 0);

  const res = await listAllZoteroCollectionsWithMeta();
  const paths = buildLocalCollectionPaths(res.collections)
    .map(p => ({ collection_key: p.key, path_parts: p.pathParts, path: p.pathParts.join(' / ') }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const normalizedQuery = query && !caseSensitive ? query.toLowerCase() : query;
  const filtered = normalizedQuery
    ? paths.filter(p => {
        const hay = caseSensitive ? p.path : p.path.toLowerCase();
        if (match === 'starts_with') return hay.startsWith(normalizedQuery);
        return hay.includes(normalizedQuery);
      })
    : paths;

  const slice = filtered.slice(start, start + limit);
  return {
    meta: res.meta,
    query: {
      query,
      match,
      case_sensitive: caseSensitive,
      limit,
      start,
    },
    collection_paths: slice,
    summary: {
      returned: slice.length,
      total: paths.length,
      filtered: filtered.length,
    },
  };
}

async function resolveSelectedCollectionKey(params: {
  allow_library_root: boolean;
}): Promise<ZoteroSelection> {
  const connectorRes = await zoteroConnectorPostJson<unknown>('/connector/getSelectedCollection', {});
  const payload = connectorRes.data;
  if (!isRecord(payload)) {
    throw invalidParams('Invalid Zotero connector response (expected object)');
  }

  const selectedIdStr =
    readStringField(payload, ['id', 'selectedCollectionID', 'selectedCollectionId', 'collectionID', 'collectionId'])
    ?? readStringField(isRecord(payload.collection) ? payload.collection : {}, ['id'])
    ?? readStringField(isRecord(payload.selectedCollection) ? payload.selectedCollection : {}, ['id']);
  const selectedIdNum =
    readNumberField(payload, ['id', 'selectedCollectionID', 'selectedCollectionId', 'collectionID', 'collectionId'])
    ?? readNumberField(isRecord(payload.collection) ? payload.collection : {}, ['id', 'collectionID', 'collectionId'])
    ?? readNumberField(isRecord(payload.selectedCollection) ? payload.selectedCollection : {}, ['id', 'collectionID', 'collectionId']);
  const selectedId = selectedIdStr ?? (selectedIdNum !== undefined ? `C${selectedIdNum}` : undefined);
  if (!selectedId) throw invalidParams('Zotero connector did not return selected collection id');

  const libraryId =
    readNumberField(payload, ['libraryID', 'libraryId'])
    ?? readNumberField(isRecord(payload.collection) ? payload.collection : {}, ['libraryID', 'libraryId'])
    ?? readNumberField(isRecord(payload.selectedCollection) ? payload.selectedCollection : {}, ['libraryID', 'libraryId']);

  const targetsRaw = (payload as any).targets;
  const targets = Array.isArray(targetsRaw) ? targetsRaw.filter(isConnectorTargetNode) : [];
  if (targets.length === 0) {
    throw invalidParams('Zotero connector did not return targets tree (is Zotero open?)');
  }

  const targetIds = targets.map(t => t.id);
  const selectedTargetId = resolveConnectorSelectedTargetId({ selectedId, targetIds }) ?? selectedId;

  const stack: Array<{ id: string; name: string }> = [];
  const pathById = new Map<string, string[]>();
  let rootId: string | undefined;
  for (const t of targets) {
    const level = Math.max(0, Math.floor(t.level));
    while (stack.length > level) stack.pop();
    if (stack.length < level) {
      while (stack.length < level) stack.push({ id: '', name: '' });
    }
    stack[level] = { id: t.id, name: normalizePathPart(t.name) };
    stack.length = level + 1;
    if (t.id === selectedTargetId) rootId = stack[0]?.id;
    pathById.set(t.id, stack.map(n => n.name).filter(Boolean));
  }

  const selectedPathParts = pathById.get(selectedTargetId) ?? pathById.get(selectedId);
  if (!selectedPathParts || selectedPathParts.length === 0) {
    throw invalidParams('Cannot resolve selected collection path from Zotero connector targets', { selected_id: selectedId });
  }

  const selected = targets.filter(t => t.id === selectedTargetId);
  if (selected.length !== 1 || !selectedTargetId.trim() || selected[0].level !== selectedPathParts.length - 1) {
    throw invalidParams('Cannot verify a unique Zotero destination. Check the selection and preview again.');
  }
  // A collection path is local to one library. Never map a group collection to
  // a personal /users/0 key just because their displayed paths coincide.
  const roots = targets.filter(t => t.level === 0 && t.id === rootId);
  const root = roots[0];
  const rootNumber = /^L(\d+)$/i.exec(rootId ?? '')?.[1];
  const rootLibraryId = rootNumber ? Number(rootNumber) : undefined;
  const userLibraryId = readNumberField(payload, ['userLibraryID', 'userLibraryId']);
  const libraryTypes = [
    readStringField(payload, ['libraryType', 'library_type']),
    isRecord(payload.library) ? readStringField(payload.library, ['type']) : undefined,
    isRecord(root) ? readStringField(root, ['libraryType', 'library_type']) : undefined,
  ].filter((v): v is string => Boolean(v));
  if (roots.length !== 1 || libraryTypes.some(type => type.toLowerCase() !== 'user') ||
      (rootLibraryId !== undefined && (!Number.isSafeInteger(rootLibraryId) ||
        (libraryId !== undefined && libraryId !== rootLibraryId) ||
        (userLibraryId !== undefined && userLibraryId !== rootLibraryId))) ||
      (selected[0].level > 0 && !libraryTypes.length && (userLibraryId === undefined || userLibraryId !== rootLibraryId))) {
    throw invalidParams('Cannot verify the selected collection belongs to the personal Zotero library. Check the selection and preview again.');
  }
  const destination = { target_id: selectedTargetId, path: selectedPathParts.join(' / '), library_id: libraryId ?? rootLibraryId };
  if (selected[0].level === 0) {
    if (!params.allow_library_root) {
      throw invalidParams(
        'Zotero is currently selecting the library root. Please select a collection in Zotero (left sidebar), or pass allow_library_root=true to write to library root.',
        { selected_id: selectedId }
      );
    }
    return { kind: 'library_root', ...destination };
  }

  const collectionParts = selectedPathParts.slice(1);
  const allCollections = await listAllZoteroCollections();
  const localPaths = buildLocalCollectionPaths(allCollections);

  const matches = localPaths.filter(p => samePathParts(p.pathParts, collectionParts));
  if (matches.length !== 1) {
    throw invalidParams(
      matches.length === 0
        ? 'Cannot map selected Zotero collection to collection_key (path not found). Consider renaming to disambiguate or pass collection_keys explicitly.'
        : 'Cannot map selected Zotero collection to collection_key (ambiguous path). Consider renaming to disambiguate or pass collection_keys explicitly.',
      {
        selected_path: selectedPathParts.join(' / '),
        matched: matches.length,
      }
    );
  }

  const collection_name = collectionParts[collectionParts.length - 1] ?? '';
  return {
    kind: 'collection',
    collection_key: matches[0].key,
    ...destination,
    collection_name,
  };
}

async function verifySelection(expected: ZoteroSelection): Promise<void> {
  const selected = await resolveSelectedCollectionKey({ allow_library_root: true });
  if (selected.kind !== expected.kind || selected.target_id !== expected.target_id ||
      selected.library_id !== expected.library_id || selected.path !== expected.path ||
      (selected.kind === 'collection' && expected.kind === 'collection' && selected.collection_key !== expected.collection_key)) {
    throw invalidParams('The selected Zotero library or collection changed. Preview again.', { expected, selected });
  }
}

export async function zoteroGetSelectedCollection(params?: {
  allow_library_root?: boolean;
}): Promise<{
  collection_key: string;
  path: string;
  library_id?: number;
  collection_name: string;
}> {
  const allowLibraryRoot = params?.allow_library_root ?? false;
  const resolved = await resolveSelectedCollectionKey({ allow_library_root: allowLibraryRoot });
  if (resolved.kind !== 'collection') {
    throw invalidParams(
      'Zotero is currently selecting the library root. Please select a collection in Zotero (left sidebar) to resolve a collection_key.',
      { path: resolved.path }
    );
  }

  return {
    collection_key: resolved.collection_key,
    path: resolved.path,
    library_id: resolved.library_id,
    collection_name: resolved.collection_name,
  };
}

function normalizeTagStrings(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const trimmed = tags
    .filter(t => typeof t === 'string')
    .map(t => t.trim());
  if (trimmed.some(t => !t)) {
    throw invalidParams('tags cannot include empty strings');
  }
  return Array.from(new Set(trimmed));
}

function normalizeCollectionKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  const trimmed = keys
    .filter(k => typeof k === 'string')
    .map(k => normalizeZoteroKey(k, 'collection_keys'));
  return Array.from(new Set(trimmed));
}

function zoteroTagsPayload(tags: string[]): Array<{ tag: string }> {
  return tags.map(tag => ({ tag }));
}

function toZoteroNoteHtml(markdown: string): string {
  const t = markdown.trim();
  if (!t) return '';
  // Minimal plaintext → HTML wrapper; Zotero expects HTML.
  const escaped = t
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<div>${escaped.replace(/\n/g, '<br/>')}</div>`;
}

function extractCreatedItemKey(payload: unknown, noteParent?: string): string | undefined {
  // Every create request sends one item. Only its own success entry is evidence.
  if (!isRecord(payload) || !isRecord(payload.successful) || Object.keys(payload.successful).length !== 1) return;
  for (const other of [payload.failed, payload.unchanged]) {
    if (other !== undefined && (!isRecord(other) || Object.keys(other).length)) return;
  }
  const created = payload.successful['0'];
  if (!isRecord(created) || typeof created.key !== 'string' || !ZOTERO_KEY_RE.test(created.key) || created.key === noteParent) return;
  if (created.data !== undefined && (!isRecord(created.data) ||
      (created.data.key !== undefined && created.data.key !== created.key) ||
      (noteParent && ((created.data.parentItem !== undefined && created.data.parentItem !== noteParent) ||
        (created.data.itemType !== undefined && created.data.itemType !== 'note'))))) return;
  return created.key;
}

function mergeCollections(existing: unknown, toAdd: string[]): { merged: string[]; added: number } {
  const out = new Set<string>();
  if (Array.isArray(existing)) {
    for (const c of existing) {
      if (typeof c === 'string' && c.trim()) out.add(c.trim());
    }
  }
  const before = out.size;
  for (const c of toAdd) out.add(c);
  return { merged: Array.from(out), added: out.size - before };
}

function mergeTags(existing: unknown, toAdd: string[]): { merged: Array<{ tag: string }>; added: number } {
  const merged: Array<{ tag: string }> = [];
  for (const value of Array.isArray(existing) ? existing : []) {
    if (isRecord(value) && typeof value.tag === 'string') merged.push({ ...value, tag: value.tag });
    if (typeof value === 'string') merged.push({ tag: value });
  }
  const before = merged.length;
  const seen = new Set(merged.map(value => value.tag.trim().toLowerCase()));
  for (const tag of toAdd) {
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    merged.push({ tag });
  }
  return { merged, added: merged.length - before };
}

function isZoteroLocalApiWriteUnsupported(err: unknown): boolean {
  if (!(err instanceof McpError) || err.code !== 'UPSTREAM_ERROR') return false;
  if (!isRecord(err.data)) return false;
  const status = (err.data as any).status;
  const body = (err.data as any).body;
  if (typeof status !== 'number') return false;
  const msg = typeof body === 'string' ? body.toLowerCase() : '';
  return status === 405 || status === 501 ||
    (status === 400 && (msg.trim() === 'unsupported' || msg.includes('method not implemented') || msg.includes('does not support method')));
}

async function zoteroConnectorSaveItems(params: { items: unknown[]; uri: string }): Promise<void> {
  await zoteroConnectorPostVoid('/connector/saveItems', {
    items: params.items,
    uri: params.uri,
  });
}

async function verifyConnectorDestination(params: { selection?: ZoteroSelection; collection_keys: string[] }): Promise<void> {
  if (params.selection) {
    await verifySelection(params.selection);
  } else {
    if (params.collection_keys.length !== 1) {
      throw invalidParams('Connector saveItems requires a single verified destination. Preview again with one collection.');
    }
    const selected = await resolveSelectedCollectionKey({ allow_library_root: false });
    if (selected.kind !== 'collection' || selected.collection_key !== params.collection_keys[0]) {
      throw invalidParams('Select the requested Zotero collection and preview again.', {
        selected, requested_collection_key: params.collection_keys[0],
      });
    }
  }
}

type NoteOutcome = {
  note_added: boolean;
  note_error?: { code: string; message: string; retry_safe: false };
};

async function noteChildKeys(parent: string, html?: string): Promise<Set<string>> {
  const res = await zoteroGetJson<unknown>('/users/0/items/' + encodeURIComponent(parent) + '/children', { limit: 100 });
  verifyZoteroChildren(res.data, parent, res.meta.total_results);
  if (res.meta.total_results === undefined && res.data.length >= 100) throw upstreamError('Incomplete Zotero child listing');
  const keys = new Set<string>();
  for (const child of res.data) {
    if (isRecordWithKey(child) && isRecord(child.data) && child.data.itemType === 'note' &&
        (html === undefined || (child.data.parentItem === parent && child.data.note === html && !child.data.deleted))) keys.add(child.key);
  }
  return keys;
}

async function createZoteroNote(
  parent: string, params: { note?: string; selection?: ZoteroSelection; collection_keys: string[] }
): Promise<NoteOutcome> {
  const note = toZoteroNoteHtml(params.note ?? '');
  if (!note) return { note_added: false };
  const item = { itemType: 'note', parentItem: parent, note };
  try {
    try {
      const receipt = await zoteroPostJson<unknown>('/users/0/items', [item]);
      if (!extractCreatedItemKey(receipt.data, parent)) throw upstreamError('Missing or conflicting note creation receipt');
    } catch (err) {
      if (!isZoteroLocalApiWriteUnsupported(err)) throw err;
      // Connector has no per-item receipt. A matching note may already exist.
      const before = await noteChildKeys(parent);
      await verifyConnectorDestination(params);
      await zoteroConnectorSaveItems({ items: [item], uri: 'https://local.zotero/connector/saveItems' });
      const after = await noteChildKeys(parent, note);
      if ([...after].filter(key => !before.has(key)).length !== 1) throw upstreamError('Unverified Connector note');
    }
    return { note_added: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      note_added: false,
      note_error: {
        code: err instanceof McpError ? err.code : 'UPSTREAM_ERROR', retry_safe: false,
        message: reason + '. Check the notes on item ' + parent + ' before retrying. Do not repeat the item write.',
      },
    };
  }
}

function extractIdentifiersFromItemData(
  data: Record<string, unknown>,
  extracted = extractZoteroItemIdentifiers({ key: 'source', data })
): ZoteroStrongIdentifiers {
  const { doi, arxiv_id, inspire_recid, conflicts, warnings } = extracted;
  if (warnings.length || conflicts?.length) {
    throw invalidParams('Unrecognized or conflicting Zotero identifiers. Check the item before importing.', {
      item_key: extracted.zotero_item_key, identifiers: { doi, arxiv_id, inspire_recid }, warnings, conflicts,
    });
  }
  return { doi, arxiv_id, inspire_recid };
}

const DEDUPE_LIMIT = 20;
const STRONG_FIELDS = ['doi', 'arxiv_id', 'inspire_recid'] as const;

function assertCompleteSearch(scanned: number, total?: number): void {
  if (total === undefined ? scanned >= DEDUPE_LIMIT : scanned !== total) {
    throw invalidParams('Incomplete Zotero search. Check the candidates before previewing again.', { scanned, total });
  }
}

type Candidate = { item_key: string; title?: string; version?: number; identifiers: ZoteroStrongIdentifiers };

function sameIdentifiers(a: ZoteroStrongIdentifiers, b: ZoteroStrongIdentifiers): boolean {
  return STRONG_FIELDS.every(field => a[field] === b[field]);
}

async function resolveExistingItem(input: ZoteroStrongIdentifiers): Promise<
  (Candidate & { candidates_sha256: string }) | undefined
> {
  const fields = STRONG_FIELDS.filter(field => input[field]);
  const candidates = new Map<string, Candidate>();
  for (const field of fields) {
    const value = input[field]!;
    const { items, meta } = await queryZoteroItems({
      scope: { kind: 'library' }, top_level_only: false, itemType: '-attachment',
      q: field === 'arxiv_id' ? value.replace(/v\d+$/i, '') : value,
      qmode: 'everything', limit: DEDUPE_LIMIT, start: 0,
    });
    assertCompleteSearch(items.length, meta.total_results);
    for (const item of items) {
      if (!isRecord(item) || typeof item.key !== 'string' || !item.key.trim() || !isRecord(item.data)) {
        throw upstreamError('Incomplete Zotero candidate. Preview again after checking the library.');
      }
      if (['note', 'attachment', 'annotation'].includes(String(item.data.itemType).toLowerCase())) continue;
      const extracted = extractZoteroItemIdentifiers(item);
      const item_key = normalizeZoteroKey(extracted.zotero_item_key, 'item_key');
      const identifiers = extractIdentifiersFromItemData(item.data, extracted);
      const version = typeof item.version === 'number' ? item.version : undefined;
      const previous = candidates.get(item_key);
      if ((item.data.key !== undefined && item.data.key !== item_key) ||
          (previous && (!sameIdentifiers(previous.identifiers, identifiers) || previous.version !== version))) {
        throw invalidParams('Zotero candidate changed during search. Preview again.', { item_key });
      }
      candidates.set(item_key, { item_key, title: extracted.title, identifiers, version });
    }
  }
  // Free-text results may include unrelated works. Keep every exact hit for any strong field.
  const matches = (c: Candidate, key: keyof ZoteroStrongIdentifiers, workOnly = false) => {
    const value = workOnly && key === 'arxiv_id' ? input[key]?.replace(/v\d+$/i, '') : input[key];
    return matchItemIdentifiers({ ...c.identifiers, zotero_item_key: c.item_key }, { [key]: value }, 'exact');
  };
  const all = Array.from(candidates.values())
    .filter(c => fields.some(k => matches(c, k, true)))
    .sort((a, b) => a.item_key.localeCompare(b.item_key));
  if (!all.length) return undefined;

  // A contradictory identifier excludes the candidate. A missing identifier leaves it unresolved.
  const possible = all.filter(c => fields.every(k => !c.identifiers[k] || matches(c, k)));
  if (possible.length !== 1 || !fields.every(k => possible[0].identifiers[k])) {
    throw invalidParams('No unique Zotero match for all identifiers. Check the candidates and preview again.', {
      identifiers: input, candidates: all,
    });
  }
  return { ...possible[0], candidates_sha256: sha256HexString(JSON.stringify(all)) };
}

async function readUpdateTarget(candidate: Candidate): Promise<{ target: ZoteroUpdateTarget; data: Record<string, unknown> }> {
  const { data: item } = await zoteroGetJson<unknown>('/users/0/items/' + encodeURIComponent(candidate.item_key));
  if (!isRecord(item) || item.key !== candidate.item_key || !isRecord(item.data) ||
      typeof item.version !== 'number' || !Number.isSafeInteger(item.version) || item.version < 0 ||
      (candidate.version !== undefined && item.version !== candidate.version) ||
      (item.data.key !== undefined && item.data.key !== candidate.item_key) ||
      (item.data.version !== undefined && item.data.version !== item.version) ||
      item.data.deleted || ['note', 'attachment', 'annotation'].includes(String(item.data.itemType).toLowerCase())) {
    throw invalidParams('Unverified Zotero key or version. Check the item and preview again.', { item_key: candidate.item_key });
  }
  const identifiers = extractIdentifiersFromItemData(item.data);
  if (!sameIdentifiers(candidate.identifiers, identifiers)) {
    throw invalidParams('Zotero identifiers changed. Preview again.', { expected: candidate, identifiers });
  }
  return { target: { item_key: candidate.item_key, version: item.version, identifiers }, data: item.data };
}

async function readAttachmentKeys(item: unknown, itemKey: string): Promise<string[]> {
  const key = normalizeZoteroKey(itemKey, 'item_key');
  verifiedItemData(item, key);
  return (await readZoteroAttachments(key)).map(a => a.attachment_key);
}

function normalizedTitle(title: string): string {
  return title.toLowerCase().replace(/\s+/g, ' ').trim();
}

function matchItemIdentifiers(
  extracted: Omit<ZoteroItemIdentifiers, 'warnings'>,
  query: { doi?: string; arxiv_id?: string; inspire_recid?: string; title?: string; item_key?: string },
  match: 'exact' | 'fuzzy'
): boolean {
  if (query.item_key && extracted.zotero_item_key !== query.item_key) return false;
  if (match === 'exact' && extracted.conflicts?.length && (query.doi || query.arxiv_id || query.inspire_recid)) return false;

  if (query.doi) {
    const q = query.doi.trim();
    if (!q) return false;
    const h = (extracted.doi ?? '').trim();
    if (!h) return false;
    if (match === 'fuzzy') {
      if (!h.toLowerCase().includes(q.toLowerCase())) return false;
    } else {
      if (h.toLowerCase() !== q.toLowerCase()) return false;
    }
  }

  if (query.arxiv_id) {
    const q = query.arxiv_id.trim();
    if (!q) return false;
    const h = (extracted.arxiv_id ?? '').trim();
    if (!h) return false;
    if (match === 'fuzzy') {
      if (!h.toLowerCase().includes(q.toLowerCase())) return false;
    } else {
      const qBase = q.replace(/v\d+$/i, '');
      const hBase = h.replace(/v\d+$/i, '');
      if (hBase.toLowerCase() !== qBase.toLowerCase()) return false;
      if (qBase !== q && hBase !== h && q.toLowerCase() !== h.toLowerCase()) return false;
    }
  }

  if (query.inspire_recid) {
    const q = query.inspire_recid.trim();
    if (!q) return false;
    const h = (extracted.inspire_recid ?? '').trim();
    if (!h) return false;
    if (match === 'fuzzy') {
      if (!h.includes(q)) return false;
    } else {
      if (h !== q) return false;
    }
  }

  if (query.title) {
    const q = normalizedTitle(query.title);
    if (!q) return false;
    const h = normalizedTitle(extracted.title ?? '');
    if (!h) return false;
    if (match === 'fuzzy') {
      if (!h.includes(q)) return false;
    } else {
      if (h !== q) return false;
    }
  }

  return true;
}

function matchItemFilters(
  item: unknown,
  query: {
    tags: string[];
    authors: string[];
    publication_title?: string;
    year?: number;
    volume?: string;
    issue?: string;
  },
  match: 'exact' | 'fuzzy'
): boolean {
  if (!isRecord(item)) return false;
  const data = isRecord(item.data) ? item.data : {};

  if (query.tags.length > 0) {
    const tagsRaw = (data as any).tags;
    const tags = Array.isArray(tagsRaw)
      ? tagsRaw
        .map((t: any) => (typeof t?.tag === 'string' ? String(t.tag).trim().toLowerCase() : undefined))
        .filter(Boolean)
      : [];
    for (const q of query.tags) {
      if (!tags.includes(q.toLowerCase())) return false;
    }
  }

  if (query.authors.length > 0) {
    const creatorsRaw = (data as any).creators;
    const creators = Array.isArray(creatorsRaw)
      ? creatorsRaw
        .map((c: any) => {
          const full =
            typeof c?.name === 'string'
              ? String(c.name)
              : `${typeof c?.firstName === 'string' ? c.firstName : ''} ${typeof c?.lastName === 'string' ? c.lastName : ''}`.trim();
          return full.trim().toLowerCase();
        })
        .filter((v: string) => v.length > 0)
      : [];

    for (const q of query.authors) {
      const qn = q.toLowerCase();
      const ok = match === 'fuzzy'
        ? creators.some(c => c.includes(qn))
        : creators.some(c => c === qn);
      if (!ok) return false;
    }
  }

  if (query.publication_title) {
    const pub = typeof (data as any).publicationTitle === 'string' ? String((data as any).publicationTitle).trim() : '';
    if (!pub) return false;
    if (match === 'fuzzy') {
      if (!pub.toLowerCase().includes(query.publication_title.toLowerCase())) return false;
    } else {
      if (pub.toLowerCase() !== query.publication_title.toLowerCase()) return false;
    }
  }

  if (query.year !== undefined) {
    const date = typeof (data as any).date === 'string' ? String((data as any).date) : '';
    const m = date.match(/\b(\d{4})\b/);
    const y = m ? Number(m[1]) : undefined;
    if (y !== query.year) return false;
  }

  if (query.volume) {
    const v = typeof (data as any).volume === 'string' ? String((data as any).volume).trim() : '';
    if (!v) return false;
    if (match === 'fuzzy') {
      if (!v.toLowerCase().includes(query.volume.toLowerCase())) return false;
    } else {
      if (v !== query.volume) return false;
    }
  }

  if (query.issue) {
    const v = typeof (data as any).issue === 'string' ? String((data as any).issue).trim() : '';
    if (!v) return false;
    if (match === 'fuzzy') {
      if (!v.toLowerCase().includes(query.issue.toLowerCase())) return false;
    } else {
      if (v !== query.issue) return false;
    }
  }

  return true;
}

function isItemInAnyCollection(item: unknown, collectionKeys: Set<string>): boolean {
  if (!isRecord(item)) return false;
  const data = isRecord(item.data) ? item.data : {};
  const raw = (data as any).collections;
  if (!Array.isArray(raw)) return false;
  for (const k of raw) {
    if (typeof k !== 'string') continue;
    const trimmed = k.trim();
    if (trimmed && collectionKeys.has(trimmed)) return true;
  }
  return false;
}

async function resolveDescendantCollectionKeys(collectionKey: string): Promise<string[]> {
  const res = await listAllZoteroCollectionsWithMeta();

  const childrenByParent = new Map<string, string[]>();
  for (const coll of res.collections) {
    if (!isRecord(coll)) continue;
    const key = typeof coll.key === 'string' ? coll.key.trim() : '';
    if (!key) continue;
    const data = isRecord((coll as any).data) ? ((coll as any).data as Record<string, unknown>) : {};
    const parent = typeof (data as any).parentCollection === 'string' ? String((data as any).parentCollection).trim() : '';
    if (!parent) continue;
    const arr = childrenByParent.get(parent) ?? [];
    arr.push(key);
    childrenByParent.set(parent, arr);
  }

  for (const arr of childrenByParent.values()) {
    arr.sort();
  }

  const out: string[] = [];
  const visited = new Set<string>([collectionKey]);
  const queue = [...(childrenByParent.get(collectionKey) ?? [])];

  const maxDescendants = 2000;
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (visited.has(key)) continue;
    visited.add(key);
    out.push(key);
    if (out.length >= maxDescendants) {
      throw invalidParams('Too many descendant collections (max 2000)', { collection_key: collectionKey });
    }
    const children = childrenByParent.get(key);
    if (children && children.length > 0) queue.push(...children);
  }

  return out;
}

function pickZoteroSearchToken(params: {
  identifiers: {
    doi?: string;
    arxiv_id?: string;
    inspire_recid?: string;
    title?: string;
  };
  filters: {
    tags: string[];
    authors: string[];
    publication_title?: string;
    year?: number;
    volume?: string;
    issue?: string;
  };
}): string | undefined {
  if (params.identifiers.doi) return params.identifiers.doi;
  if (params.identifiers.arxiv_id) return params.identifiers.arxiv_id;
  if (params.identifiers.inspire_recid) return params.identifiers.inspire_recid;
  if (params.identifiers.title) return params.identifiers.title;
  if (params.filters.publication_title) return params.filters.publication_title;
  if (params.filters.authors[0]) return params.filters.authors[0];
  if (params.filters.tags[0]) return params.filters.tags[0];
  return undefined;
}

async function fetchZoteroItemCandidates(params: {
  token: string;
  limit: number;
  collection_keys?: string[];
}): Promise<{ items: unknown[]; total_results?: number; collections_scanned?: number }> {
  const keys = (params.collection_keys ?? []).map(k => k.trim()).filter(Boolean);

  if (keys.length <= 0) {
    const res = await queryZoteroItems({
      scope: { kind: 'library' },
      top_level_only: false,
      q: params.token,
      itemType: '-attachment',
      limit: params.limit,
      start: 0,
    });
    return { items: res.items, total_results: res.meta.total_results };
  }

  if (keys.length === 1) {
    const res = await queryZoteroItems({
      scope: { kind: 'collection', collection_key: keys[0] },
      top_level_only: false,
      q: params.token,
      itemType: '-attachment',
      limit: params.limit,
      start: 0,
    });
    return { items: res.items, total_results: res.meta.total_results, collections_scanned: 1 };
  }

  const seen = new Set<string>();
  const items: unknown[] = [];
  let scanned = 0;

  for (const key of keys) {
    if (items.length >= params.limit) break;
    const remaining = Math.max(params.limit - items.length, 1);
    const res = await queryZoteroItems({
      scope: { kind: 'collection', collection_key: key },
      top_level_only: false,
      q: params.token,
      itemType: '-attachment',
      limit: remaining,
      start: 0,
    });
    scanned += 1;

    for (const item of res.items) {
      if (items.length >= params.limit) break;
      if (!isRecordWithKey(item)) continue;
      const k = typeof (item as any).key === 'string' ? String((item as any).key).trim() : '';
      if (!k) continue;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push(item);
    }
  }

  return { items, collections_scanned: scanned };
}

function normalizeZoteroFindIdentifiers(
  identifiers: Record<string, unknown>,
  match: 'exact' | 'fuzzy'
): {
  doi?: string;
  arxiv_id?: string;
  inspire_recid?: string;
  title?: string;
  item_key?: string;
} {
  const doiRaw = typeof (identifiers as any).doi === 'string' ? (identifiers as any).doi : undefined;
  const arxivRaw = typeof (identifiers as any).arxiv_id === 'string' ? (identifiers as any).arxiv_id : undefined;
  const recidRaw = typeof (identifiers as any).inspire_recid === 'string' ? (identifiers as any).inspire_recid : undefined;
  const titleRaw = typeof (identifiers as any).title === 'string' ? (identifiers as any).title : undefined;
  const itemKeyRaw = typeof (identifiers as any).item_key === 'string' ? (identifiers as any).item_key : undefined;

  const title = titleRaw ? normalizeZoteroExactIdentifier(titleRaw, 'identifiers.title') : undefined;
  const item_key = itemKeyRaw ? normalizeZoteroKey(itemKeyRaw, 'identifiers.item_key') : undefined;
  const inspire_recid = normalizeZoteroInspireRecid(recidRaw);
  if (recidRaw !== undefined && !inspire_recid) {
    throw invalidParams('inspire_recid must be a positive decimal integer', { inspire_recid: recidRaw });
  }

  if (match !== 'exact') {
    return {
      doi: doiRaw?.trim() || undefined,
      arxiv_id: arxivRaw?.trim() || undefined,
      inspire_recid,
      title,
      item_key,
    };
  }

  const doi = doiRaw ? normalizeZoteroDoi(normalizeZoteroExactIdentifier(doiRaw, 'identifiers.doi')) : undefined;
  if (doiRaw && !doi) throw invalidParams('Unrecognized DOI format', { doi: doiRaw });

  const arxiv_id = arxivRaw
    ? normalizeZoteroArxivId(normalizeZoteroExactIdentifier(arxivRaw, 'identifiers.arxiv_id'))
    : undefined;
  if (arxivRaw && !arxiv_id) throw invalidParams('Unrecognized arXiv ID format', { arxiv_id: arxivRaw });

  return {
    doi,
    arxiv_id,
    inspire_recid,
    title,
    item_key,
  };
}

function normalizeZoteroFindFilters(
  filters: Record<string, unknown>,
  match: 'exact' | 'fuzzy'
): {
  tags: string[];
  authors: string[];
  publication_title?: string;
  year?: number;
  volume?: string;
  issue?: string;
} {
  const tags = Array.isArray((filters as any).tags)
    ? (filters as any).tags.filter((t: any) => typeof t === 'string').map((t: string) => t.trim()).filter(Boolean)
    : [];
  const authors = Array.isArray((filters as any).authors)
    ? (filters as any).authors.filter((t: any) => typeof t === 'string').map((t: string) => t.trim()).filter(Boolean)
    : [];
  const publication_title = typeof (filters as any).publication_title === 'string' ? String((filters as any).publication_title).trim() : undefined;
  const volume = typeof (filters as any).volume === 'string' ? String((filters as any).volume).trim() : undefined;
  const issue = typeof (filters as any).issue === 'string' ? String((filters as any).issue).trim() : undefined;
  const year = typeof (filters as any).year === 'number' && Number.isFinite((filters as any).year) ? Math.trunc((filters as any).year) : undefined;

  const norm = (s: string) => (match === 'exact' ? s.trim() : s.trim());
  return {
    tags: Array.from(new Set(tags.map(norm))),
    authors: Array.from(new Set(authors.map(norm))),
    publication_title: publication_title ? norm(publication_title) : undefined,
    year,
    volume: volume ? norm(volume) : undefined,
    issue: issue ? norm(issue) : undefined,
  };
}

export async function zoteroFindItems(params: {
  collection_key?: string;
  include_children?: boolean;
  identifiers?: {
    doi?: string;
    arxiv_id?: string;
    inspire_recid?: string;
    title?: string;
    item_key?: string;
  };
  filters?: {
    tags?: string[];
    authors?: string[];
    publication_title?: string;
    year?: number;
    volume?: string;
    issue?: string;
  };
  limit?: number;
  include_attachments?: boolean;
  match?: 'exact' | 'fuzzy';
}): Promise<{
  query: {
    collection_key?: string;
    include_children: boolean;
    identifiers: {
      doi?: string;
      arxiv_id?: string;
      inspire_recid?: string;
      title?: string;
      item_key?: string;
    };
    filters: {
      tags: string[];
      authors: string[];
      publication_title?: string;
      year?: number;
      volume?: string;
      issue?: string;
    };
  };
  items: ZoteroItemSummaryWithAttachments[];
  summary: { matched: number; returned: number; scanned?: number; total_results_header?: number; collections_scanned?: number };
}> {
  const match = params.match ?? 'exact';
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
  const includeAttachments = params.include_attachments ?? false;

  const identifiers = normalizeZoteroFindIdentifiers((params.identifiers ?? {}) as unknown as Record<string, unknown>, match);
  const filters = normalizeZoteroFindFilters((params.filters ?? {}) as unknown as Record<string, unknown>, match);
  const collectionKey = params.collection_key ? normalizeZoteroKey(params.collection_key, 'collection_key') : undefined;
  const includeChildren = params.include_children ?? false;

  const scopedCollectionKeys = collectionKey
    ? includeChildren
      ? [collectionKey, ...(await resolveDescendantCollectionKeys(collectionKey))]
      : [collectionKey]
    : undefined;
  const scopedCollectionKeySet = scopedCollectionKeys ? new Set(scopedCollectionKeys) : undefined;

  if (identifiers.item_key) {
    const res = await zoteroGetJsonAllow404<unknown>(`/users/0/items/${encodeURIComponent(identifiers.item_key)}`);
    if ('status' in res) {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 0 },
      };
    }
    const item = res.data;
    if (!isRecordWithKey(item)) {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 0 },
      };
    }

    const itemData = isRecord(item.data) ? item.data : {};
    const itemType = typeof (itemData as any).itemType === 'string' ? String((itemData as any).itemType) : '';
    const itemTypeNorm = itemType.trim().toLowerCase();
    if (itemTypeNorm === 'attachment' || itemTypeNorm === 'note' || itemTypeNorm === 'annotation') {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 1 },
      };
    }
    if (scopedCollectionKeySet && !isItemInAnyCollection(item, scopedCollectionKeySet)) {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 1 },
      };
    }

    const extracted = extractZoteroItemIdentifiers(item);
    if (!matchItemIdentifiers(extracted, identifiers, match)) {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 1 },
      };
    }
    if (!matchItemFilters(item, filters, match)) {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 1 },
      };
    }
    const attachment_keys = includeAttachments
      ? await readAttachmentKeys(item, extracted.zotero_item_key)
      : undefined;

    const summary = buildZoteroItemSummary(item, extracted);
    if (!summary) {
      return {
        query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
        items: [],
        summary: { matched: 0, returned: 0, scanned: 1 },
      };
    }

    const matchItem: ZoteroItemSummaryWithAttachments = { ...summary, attachment_keys };
    const items = [matchItem];

    return {
      query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
      items,
      summary: { matched: 1, returned: 1, scanned: 1 },
    };
  }

  const token = pickZoteroSearchToken({ identifiers, filters });
  if (!token) throw invalidParams('identifiers or filters must include at least one non-empty field');
  if (token.length > 512 && token !== identifiers.inspire_recid && !(match === 'exact' && token === identifiers.doi)) {
    throw invalidParams('Search token too long (max 512 chars)', { length: token.length });
  }

  const candidates = await fetchZoteroItemCandidates({ token, limit, collection_keys: scopedCollectionKeys });
  const items: ZoteroItemSummaryWithAttachments[] = [];

  for (const item of candidates.items) {
    if (!isRecordWithKey(item)) continue;
    const itemData = isRecord((item as any).data) ? (item as any).data : {};
    const itemType = typeof (itemData as any).itemType === 'string' ? String((itemData as any).itemType) : '';
    const itemTypeNorm = itemType.trim().toLowerCase();
    if (itemTypeNorm === 'attachment' || itemTypeNorm === 'note' || itemTypeNorm === 'annotation') continue;
    const extracted = extractZoteroItemIdentifiers(item);

    if (!matchItemIdentifiers(extracted, identifiers, match)) continue;
    if (!matchItemFilters(item, filters, match)) continue;

    const attachment_keys = includeAttachments
      ? await readAttachmentKeys(item, extracted.zotero_item_key)
      : undefined;

    const summary = buildZoteroItemSummary(item, extracted);
    if (!summary) continue;
    items.push({ ...summary, attachment_keys });
  }

  return {
    query: { collection_key: collectionKey, include_children: includeChildren, identifiers, filters },
    items,
    summary: {
      matched: items.length,
      returned: items.length,
      scanned: candidates.items.length,
      total_results_header: candidates.total_results,
      collections_scanned: candidates.collections_scanned,
    },
  };
}

async function updateExistingZoteroItem(params: {
  selection?: ZoteroSelection;
  target: ZoteroUpdateTarget;
  collection_keys: string[];
  tags: string[];
  note?: string;
}): Promise<{ collections_added: number; tags_added: number } & NoteOutcome> {
  const { data } = await readUpdateTarget(params.target);
  const { item_key: key, version } = params.target;
  const mergedCollections = mergeCollections(data.collections, params.collection_keys);
  const mergedTags = mergeTags(data.tags, params.tags);

  // Deduplication never authorizes replacing bibliographic metadata on an existing item.
  if (mergedCollections.added || mergedTags.added) {
    const next = { ...data };
    if (mergedCollections.added) next.collections = mergedCollections.merged;
    if (mergedTags.added) next.tags = mergedTags.merged;
    let putAccepted = false;
    try {
      await zoteroPutJson('/users/0/items/' + encodeURIComponent(key), { key, version, data: next }, undefined, {
        'If-Unmodified-Since-Version': String(version),
      });
      putAccepted = true;
      const current = await readUpdateTarget({ item_key: key, identifiers: params.target.identifiers });
      if (current.target.version < version ||
          mergeCollections(current.data.collections, mergedCollections.merged).added ||
          mergeTags(current.data.tags, mergedTags.merged.map(t => t.tag)).added) {
        throw upstreamError('Read-back does not contain the expected collections and tags');
      }
    } catch (err) {
      const context = { item_key: key, version, retry_safe: false };
      if (!putAccepted && err instanceof McpError && isRecord(err.data) && err.data.status === 412) {
        throw invalidParams('Zotero rejected the previewed item version. Check the library and preview again.', context);
      }
      if (!putAccepted && isZoteroLocalApiWriteUnsupported(err)) {
        throw invalidParams('Cannot update collections or tags through the read-only Zotero Local API. Use dedupe=return_existing.', context);
      }
      throw upstreamError('Cannot verify the Zotero update. Check the library before retrying.', {
        ...context, may_have_been_updated: true, reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    collections_added: mergedCollections.added,
    tags_added: mergedTags.added,
    ...(await createZoteroNote(key, params)),
  };
}

function inferContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.pdf': return 'application/pdf';
    case '.epub': return 'application/epub+zip';
    case '.html': case '.htm': return 'text/html';
    case '.txt': return 'text/plain';
    case '.djvu': return 'image/vnd.djvu';
    case '.doc': return 'application/msword';
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    default: return 'application/octet-stream';
  }
}

async function createZoteroAttachment(params: {
  parent_item_key: string;
  file_path: string;
  mode: 'import' | 'link';
}): Promise<{ attachment_key: string; mode: 'import' | 'link'; link_mode_label?: string; path?: string }> {
  if (!path.isAbsolute(params.file_path)) {
    throw invalidParams('file_path must be an absolute path', { file_path: params.file_path });
  }
  const absPath = path.resolve(params.file_path);
  if (!fs.existsSync(absPath)) {
    throw invalidParams('file_path does not exist', { file_path: absPath });
  }

  const contentType = inferContentType(absPath);

  // The native Zotero Local API is GET-only and cannot create attachments, so we
  // route through the zotero-inspire write endpoint (POST /connector/zinspireWrite).
  // `import` copies the file into Zotero storage and never mutates the source;
  // `link` references it in place (and may be renamed by file-management plugins).
  const res = await zoteroInspireWrite('attach_file', {
    parent_item_key: params.parent_item_key,
    file_path: absPath,
    mode: params.mode,
    content_type: contentType,
  });

  const key = typeof res.attachment_key === 'string' ? res.attachment_key : '';
  if (!ZOTERO_KEY_RE.test(key) || key === params.parent_item_key) {
    throw upstreamError('Zotero write endpoint did not return an attachment key', {
      parent_item_key: params.parent_item_key,
      file_path: absPath,
    });
  }
  return {
    attachment_key: key,
    mode: params.mode,
    link_mode_label: typeof res.link_mode_label === 'string' ? res.link_mode_label : undefined,
    path: typeof res.path === 'string' ? res.path : undefined,
  };
}

async function createZoteroItem(params: {
  selection?: ZoteroSelection;
  data: Record<string, unknown>;
  collection_keys: string[];
  tags: string[];
  note?: string;
}): Promise<{ item_key: string } & NoteOutcome> {
  const payloadData: Record<string, unknown> = {
    ...params.data,
    collections: params.collection_keys,
    tags: zoteroTagsPayload(params.tags),
  };

  let itemKey: string | undefined;
  try {
    const created = await zoteroPostJson<unknown>('/users/0/items', [payloadData]);
    itemKey = extractCreatedItemKey(created.data);
    if (!itemKey) throw invalidParams('Zotero Local API did not return created item key');
  } catch (err) {
    if (!isZoteroLocalApiWriteUnsupported(err)) throw err;

    // Connector writes to the active UI target, which may have changed during the Local API request.
    await verifyConnectorDestination(params);

    const uri = typeof payloadData.url === 'string' && payloadData.url.trim() ? payloadData.url.trim() : 'https://local.zotero/connector/saveItems';
    const identifiers = extractIdentifiersFromItemData(payloadData);
    try {
      await zoteroConnectorSaveItems({ items: [payloadData], uri });

      // The same complete search found no match at confirmation. A title alone
      // cannot distinguish a newly saved item from an older item in the library.
      const created = await resolveExistingItem(identifiers);
      const title = readStringField(payloadData, ['title']);
      if (!created || (title && normalizedTitle(created.title ?? '') !== normalizedTitle(title))) {
        throw invalidParams('Cannot identify a unique newly saved item by its identifiers.');
      }
      itemKey = created.item_key;
    } catch (cause) {
      throw invalidParams('An item may already have been created after Connector save. Check the library before retrying.', {
        may_have_been_created: true, retry_safe: false, identifiers,
        reason: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  return { item_key: itemKey, ...(await createZoteroNote(itemKey, params)) };
}

function validateItemSize(data: Record<string, unknown>): void {
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(data));
  } catch {
    throw invalidParams('Item must be JSON-serializable');
  }
  if (bytes > 200_000) {
    throw invalidParams('Item exceeds the 200000-byte JSON limit. No creators were removed.', {
      bytes, creator_count: Array.isArray(data.creators) ? data.creators.length : undefined,
    });
  }
}

async function resolveZoteroAddSource(params: {
  source:
    | { type: 'item'; item: Record<string, unknown> }
    | { type: 'inspire'; recid: string }
    | { type: 'doi'; doi: string }
    | { type: 'arxiv'; arxiv_id: string };
}): Promise<{
  data: Record<string, unknown>;
  title?: string;
  identifiers: ZoteroStrongIdentifiers;
  earliest_date?: string;
  collaborations_without_authors?: string[];
}> {
  const { source } = params;
  if (source.type === 'item') {
    if (!isRecord(source.item)) throw invalidParams('item must be an object');
    const data = source.item;
    const title = readStringField(data, ['title']);
    return { data, title, identifiers: extractIdentifiersFromItemData(data) };
  }

  let paper: Paper;
  let requested: ZoteroStrongIdentifiers;
  if (source.type === 'doi') {
    const doi = normalizeZoteroDoi(normalizeZoteroExactIdentifier(source.doi, 'doi'));
    if (!doi) throw invalidParams('Unrecognized DOI format', { doi: source.doi });
    requested = { doi };
    try {
      paper = await inspireApi.getByDoi(doi);
    } catch (err) {
      if (!(err instanceof McpError && (err.code === 'NOT_FOUND' ||
          (err.code === 'UPSTREAM_ERROR' && isRecord(err.data) && err.data.status === 404)))) throw err;
      paper = await crossrefApi.getByDoi(doi);
    }
  } else if (source.type === 'arxiv') {
    const arxiv_id = normalizeZoteroArxivId(normalizeZoteroExactIdentifier(source.arxiv_id, 'arxiv_id'));
    if (!arxiv_id) throw invalidParams('Unrecognized arXiv ID format', { arxiv_id: source.arxiv_id });
    requested = { arxiv_id };
    paper = await inspireApi.getByArxiv(arxiv_id);
    // An unversioned response may identify the work. Do not lose the requested revision in the preview.
    if (/v\d+$/.test(arxiv_id) && paper.arxiv_id?.toLowerCase() === arxiv_id.replace(/v\d+$/, '').toLowerCase()) {
      paper = { ...paper, arxiv_id, arxiv_url: buildArxivUrl(arxiv_id) };
    }
  } else {
    const recid = normalizeZoteroInspireRecid(source.recid);
    if (!recid) throw invalidParams('recid must be a positive decimal integer', { recid: source.recid });
    requested = { inspire_recid: recid };
    paper = await inspireApi.getPaper(recid);
  }
  const data = buildZoteroItemFromPaper(paper);
  const identifiers = extractIdentifiersFromItemData(data);
  if (!matchItemIdentifiers({ ...identifiers, zotero_item_key: 'source' }, requested, 'exact')) {
    throw invalidParams('Source metadata does not match the requested identifier', { requested, identifiers });
  }
  return {
    data, title: paper.title, identifiers, earliest_date: paper.earliest_date,
    collaborations_without_authors: !paper.authors.length ? paper.collaborations : undefined,
  };
}

function parseTagSummary(value: unknown): { tag: string; type?: number; numItems?: number } | null {
  if (!isRecord(value)) {
    if (typeof value === 'string' && value.trim()) return { tag: value.trim() };
    return null;
  }
  const tag = typeof (value as any).tag === 'string' ? String((value as any).tag).trim() : '';
  if (!tag) return null;
  const type = typeof (value as any).type === 'number' && Number.isFinite((value as any).type) ? Math.trunc((value as any).type) : undefined;
  const numItems =
    typeof (value as any).numItems === 'number' && Number.isFinite((value as any).numItems) ? Math.trunc((value as any).numItems) : undefined;
  return { tag, ...(type !== undefined ? { type } : {}), ...(numItems !== undefined ? { numItems } : {}) };
}

export async function zoteroListTags(params: {
  scope?: { kind: 'library' } | { kind: 'collection'; collection_key: string } | { kind: 'item'; item_key: string };
  q?: string;
  qmode?: 'contains' | 'startsWith';
  limit?: number;
  start?: number;
}): Promise<{
  meta: { url: string; status: number; total_results?: number };
  scope: { kind: 'library' } | { kind: 'collection'; collection_key: string } | { kind: 'item'; item_key: string };
  tags: Array<{ tag: string; type?: number; numItems?: number }>;
  summary: { returned: number; total_results?: number };
}> {
  const scope = params.scope ?? { kind: 'library' };
  const limit = params.limit ?? 50;
  const start = params.start ?? 0;
  const q = typeof params.q === 'string' && params.q.trim() ? params.q.trim() : undefined;
  const qmode = params.qmode;

  const query = { limit, start, q, qmode };

  if (scope.kind === 'collection') {
    const collectionKey = normalizeZoteroKey(scope.collection_key, 'collection_key');
    const res = await zoteroGetJson<unknown[]>(`/users/0/collections/${encodeURIComponent(collectionKey)}/tags`, query);
    const tags = (Array.isArray(res.data) ? res.data : []).map(parseTagSummary).filter(Boolean) as Array<{
      tag: string;
      type?: number;
      numItems?: number;
    }>;
    return {
      meta: res.meta,
      scope: { kind: 'collection', collection_key: collectionKey },
      tags,
      summary: { returned: tags.length, total_results: res.meta.total_results },
    };
  }

  if (scope.kind === 'item') {
    const itemKey = normalizeZoteroKey(scope.item_key, 'item_key');
    const res = await zoteroGetJson<unknown[]>(`/users/0/items/${encodeURIComponent(itemKey)}/tags`, query);
    const tags = (Array.isArray(res.data) ? res.data : []).map(parseTagSummary).filter(Boolean) as Array<{
      tag: string;
      type?: number;
      numItems?: number;
    }>;
    return {
      meta: res.meta,
      scope: { kind: 'item', item_key: itemKey },
      tags,
      summary: { returned: tags.length, total_results: res.meta.total_results },
    };
  }

  const res = await zoteroGetJson<unknown[]>('/users/0/tags', query);
  const tags = (Array.isArray(res.data) ? res.data : []).map(parseTagSummary).filter(Boolean) as Array<{
    tag: string;
    type?: number;
    numItems?: number;
  }>;
  return {
    meta: res.meta,
    scope: { kind: 'library' },
    tags,
    summary: { returned: tags.length, total_results: res.meta.total_results },
  };
}

export async function zoteroExportItems(params: {
  scope:
    | { kind: 'item_keys'; item_keys: string[] }
    | { kind: 'collection'; collection_key: string; limit?: number; start?: number }
    | { kind: 'library_top'; limit?: number; start?: number };
  format: string;
  style?: string;
  locale?: string;
  linkwrap?: boolean;
  max_chars?: number;
}): Promise<{
  meta: { url: string; status: number; total_results?: number };
  content_type: string | null;
  scope: Record<string, unknown>;
  format: string;
  content: string;
  total_chars: number;
  truncated: boolean;
  sha256: string;
}> {
  const maxCharsRaw = params.max_chars ?? 200_000;
  const maxChars = Math.min(Math.max(Math.trunc(maxCharsRaw), 1_000), 2_000_000);

  const format = String(params.format || '').trim();
  if (!format) throw invalidParams('format cannot be empty');

  const style = typeof params.style === 'string' && params.style.trim() ? params.style.trim() : undefined;
  const locale = typeof params.locale === 'string' && params.locale.trim() ? params.locale.trim() : undefined;
  const linkwrap = params.linkwrap === true ? 1 : undefined;

  const baseQuery: Record<string, string | number | boolean | undefined> = {
    format,
    style,
    locale,
    linkwrap,
  };

  let pathname: string;
  let scopeOut: Record<string, unknown>;
  let query: Record<string, string | number | boolean | undefined>;

  if (params.scope.kind === 'item_keys') {
    const itemKeys = Array.isArray(params.scope.item_keys) ? params.scope.item_keys : [];
    const normalized = itemKeys.map(k => normalizeZoteroKey(String(k), 'item_keys'));
    if (normalized.length === 0) throw invalidParams('item_keys cannot be empty');
    if (normalized.length > 50) throw invalidParams('Too many item_keys (max 50)', { length: normalized.length, max: 50 });

    pathname = '/users/0/items';
    scopeOut = { kind: 'item_keys', item_keys: normalized };
    query = { ...baseQuery, itemKey: normalized.join(','), limit: normalized.length };
  } else if (params.scope.kind === 'collection') {
    const collectionKey = normalizeZoteroKey(params.scope.collection_key, 'collection_key');
    const limit = params.scope.limit ?? 50;
    const start = params.scope.start ?? 0;
    pathname = `/users/0/collections/${encodeURIComponent(collectionKey)}/items`;
    scopeOut = { kind: 'collection', collection_key: collectionKey, limit, start };
    query = { ...baseQuery, limit, start };
  } else {
    const limit = params.scope.limit ?? 50;
    const start = params.scope.start ?? 0;
    pathname = '/users/0/items/top';
    scopeOut = { kind: 'library_top', limit, start };
    query = { ...baseQuery, limit, start };
  }

  const res = await zoteroGetText(pathname, query);
  const totalChars = res.data.length;
  const truncated = totalChars > maxChars;
  const content = truncated ? res.data.slice(0, maxChars) : res.data;

  return {
    meta: res.meta,
    content_type: res.content_type,
    scope: scopeOut,
    format,
    content,
    total_chars: totalChars,
    truncated,
    sha256: sha256HexString(res.data),
  };
}

type AttachmentPreview = NonNullable<ZoteroAddConfirmPayloadV1['write']['attachment']>;

function previewAttachment(file_path: string, mode: 'import' | 'link'): AttachmentPreview {
  if (!path.isAbsolute(file_path) || !fs.statSync(file_path, { throwIfNoEntry: false })?.isFile()) {
    throw invalidParams('Choose an existing file and preview the attachment again.', { file_path });
  }
  const real_path = fs.realpathSync(file_path);
  const digest = sha256FileHex(real_path);
  if (!digest.bytes) throw invalidParams('Cannot attach an empty file', { file_path });
  return { file_path, real_path, ...digest, mode };
}

function checkAttachment(preview: AttachmentPreview): void {
  const file = previewAttachment(preview.file_path, preview.mode);
  if (file.real_path !== preview.real_path || file.sha256 !== preview.sha256) {
    throw invalidParams('Attachment changed. Preview the file again before confirming.');
  }
}

export async function zoteroAdd(params: {
  source:
    | { type: 'item'; item: Record<string, unknown> }
    | { type: 'inspire'; recid: string }
    | { type: 'doi'; doi: string }
    | { type: 'arxiv'; arxiv_id: string };
  collection_keys?: string[];
  allow_library_root?: boolean;
  tags?: string[];
  note?: string;
  file_path?: string;
  attach_mode?: 'import' | 'link';
  dedupe?: 'return_existing' | 'update_existing' | 'error_on_existing';
  open_in_zotero?: boolean;
}): Promise<
  | {
      status: 'existing';
      item_key: string;
      select_uri?: string;
      summary: {
        title?: string;
        identifiers: ZoteroStrongIdentifiers;
        collections_added: number;
        tags_added: number;
        note_added: boolean;
      } & Partial<AttachOutcome>;
    }
  | {
      status: 'needs_confirm';
      confirm_token: string;
      expires_at: string;
      plan: {
        will: 'created' | 'updated' | 'existing';
        attachment?: AttachmentPreview;
        item_key?: string;
        target?: ZoteroUpdateTarget;
        earliest_date?: string;
        selection?: ZoteroSelection;
        effective_collection_keys: string[];
        collections_added: number;
        tags: string[];
        tags_added: number;
        note_added: boolean;
        item_preview: Record<string, unknown>;
        identifiers: ZoteroStrongIdentifiers;
      };
      warnings: string[];
    }
> {
  const allowLibraryRoot = params.allow_library_root ?? false;
  const tags = normalizeTagStrings(params.tags);
  const dedupe = params.dedupe ?? 'return_existing';
  const open = params.open_in_zotero ?? true;
  const note = typeof params.note === 'string' ? params.note : undefined;
  const filePath = typeof params.file_path === 'string' && params.file_path.trim() ? params.file_path.trim() : undefined;
  const attachMode: 'import' | 'link' = params.attach_mode ?? 'import';

  const requestedCollectionKeys = normalizeCollectionKeys(params.collection_keys);
  const resolvedSelected =
    requestedCollectionKeys.length > 0 ? undefined : await resolveSelectedCollectionKey({ allow_library_root: allowLibraryRoot });
  const effectiveCollectionKeys =
    requestedCollectionKeys.length > 0 ? requestedCollectionKeys : resolvedSelected?.kind === 'collection' ? [resolvedSelected.collection_key] : [];

  const resolvedSource = await resolveZoteroAddSource({ source: params.source });
  const identifiers = resolvedSource.identifiers;

  validateItemSize({ ...resolvedSource.data, collections: effectiveCollectionKeys, tags: zoteroTagsPayload(tags) });
  const existing = await resolveExistingItem(identifiers);
  if (existing && dedupe === 'return_existing') {
    return {
      status: 'existing',
      item_key: existing.item_key,
      select_uri: open ? buildZoteroSelectUri(existing.item_key) : undefined,
      summary: {
        title: existing.title,
        identifiers: existing.identifiers,
        collections_added: 0,
        tags_added: 0,
        note_added: false,
        ...(filePath ? {
          file_attached: false,
          attach_mode: attachMode,
          attach_error: { code: 'EXISTING_ITEM', message: 'No file attached. Preview with dedupe=update_existing to attach to this item.' },
        } : {}),
      },
    };
  }
  if (existing && dedupe === 'error_on_existing') {
    throw invalidParams('Item already exists in Zotero', { item_key: existing.item_key, identifiers });
  }
  if (!existing && effectiveCollectionKeys.length === 0 && !allowLibraryRoot) {
    throw invalidParams(
      'No collection selected. Please select a collection in Zotero (left sidebar), provide collection_keys explicitly, or set allow_library_root=true to write to library root.'
    );
  }

  const update = existing ? await readUpdateTarget(existing) : undefined;
  const warnings: string[] = [];
  if (filePath) {
    if (attachMode === 'link') {
      warnings.push(
        'attach_mode=link references the file in place; file-management plugins (e.g. Attanger/ZotFile) may rename or move the source file. Use attach_mode=import to copy into Zotero storage and leave the source untouched.'
      );
    }
    const ping = await pingZoteroWriteEndpoint();
    if (!ping.available || (ping.capabilities && !ping.capabilities.includes('attach_file'))) {
      warnings.push(
        'Zotero attachment endpoint unavailable during preview. Confirmation will still attempt the requested attachment ' +
        'once the item is verified. Check file_attached and attach_error in the result. ' +
        (ping.error ?? 'The plugin did not advertise attach_file.')
      );
    }
  }

  if (resolvedSource.collaborations_without_authors?.length) {
    warnings.push('INSPIRE lists collaborations but no author byline. Check attribution before confirming. ' +
      'To specify creators, use source.type=item. Collaborations include ' + resolvedSource.collaborations_without_authors.join(', '));
  }
  if (params.source.type !== 'item' && resolvedSource.data.itemType === 'journalArticle' && !resolvedSource.data.date) {
    warnings.push('Journal publication year unavailable. The earliest date is shown separately.');
  }
  if (!existing && !STRONG_FIELDS.some(field => identifiers[field])) {
    warnings.push('Connector save cannot verify a new item by title alone. Without a returned key, check the library before retrying. No note or file will be added to an unverified item.');
  }
  if (!existing && effectiveCollectionKeys.length > 1) {
    warnings.push('Connector saveItems requires a single selected collection when Local API writes are unavailable.');
  }
  const attachment = filePath ? previewAttachment(filePath, attachMode) : undefined;
  const collectionsAdded = mergeCollections(update?.data.collections, effectiveCollectionKeys).added;
  const tagsAdded = mergeTags(update?.data.tags, tags).added;
  const changes = collectionsAdded || tagsAdded || note?.trim() || attachment;
  const payload: ZoteroAddConfirmPayloadV1 = {
    planned: existing && update
      ? { mode: 'update_existing', target: update.target, candidates_sha256: existing.candidates_sha256 }
      : { mode: 'create' },
    prepared_item: resolvedSource,
    write: {
      effective_collection_keys: effectiveCollectionKeys,
      allow_library_root: allowLibraryRoot,
      tags,
      note,
      attachment,
      open_in_zotero: open,
    },
    selection: resolvedSelected,
  };

  const token = createConfirmAction({ kind: 'zotero_add_v1', payload: { params: structuredClone(payload) } });
  return {
    status: 'needs_confirm',
    ...token,
    plan: {
      will: update ? (changes ? 'updated' : 'existing') : 'created',
      attachment,
      item_key: update?.target.item_key,
      target: update?.target,
      selection: payload.selection,
      effective_collection_keys: effectiveCollectionKeys,
      collections_added: collectionsAdded,
      tags,
      tags_added: tagsAdded,
      note_added: Boolean(note && note.trim()),
      item_preview: summarizeZoteroItemData(update?.data ?? resolvedSource.data),
      earliest_date: update ? undefined : resolvedSource.earliest_date,
      identifiers,
    },
    warnings,
  };
}

interface AttachOutcome {
  file_attached: boolean;
  attach_mode?: 'import' | 'link';
  attachment_key?: string;
  attach_error?: { code?: string; message: string };
}

/**
 * Attach `filePath` to `parentKey` via the write endpoint without throwing.
 * A failure (e.g. the zotero-inspire plugin not installed) is returned as a
 * structured `attach_error` so the item write itself still reports success —
 * replacing the previous "silent 0 attachments" failure mode with a loud,
 * machine-readable signal.
 */
async function attachFileSafely(
  parentKey: string,
  attachment: AttachmentPreview
): Promise<AttachOutcome> {
  const { file_path: filePath, mode } = attachment;
  try {
    checkAttachment(attachment);
    const r = await createZoteroAttachment({ parent_item_key: parentKey, file_path: filePath, mode });
    return { file_attached: true, attach_mode: mode, attachment_key: r.attachment_key };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof McpError ? err.code : undefined;
    return { file_attached: false, attach_mode: mode, attach_error: { code, message } };
  }
}

export async function zoteroAddConfirm(payload: ZoteroAddConfirmPayloadV1): Promise<{
  status: 'created' | 'existing' | 'updated';
  item_key: string;
  select_uri?: string;
  summary: {
    title?: string;
    earliest_date?: string;
    identifiers: ZoteroStrongIdentifiers;
    collections_added: number;
    tags_added: number;
    note_added: boolean;
    note_error?: { code: string; message: string; retry_safe: false };
  } & Partial<AttachOutcome>;
}> {
  const allowLibraryRoot = payload.write.allow_library_root;
  const tags = normalizeTagStrings(payload.write.tags);
  const open = payload.write.open_in_zotero;
  const note = typeof payload.write.note === 'string' ? payload.write.note : undefined;
  const attachment = payload.write.attachment;
  const effectiveCollectionKeys = normalizeCollectionKeys(payload.write.effective_collection_keys);
  const identifiers = payload.prepared_item.identifiers;

  const existing = await resolveExistingItem(identifiers);
  if (payload.selection) await verifySelection(payload.selection);
  if (attachment) checkAttachment(attachment);
  if (payload.planned.mode === 'update_existing') {
    const { target, candidates_sha256 } = payload.planned;
    if (!existing || existing.item_key !== target.item_key || candidates_sha256 !== existing.candidates_sha256 ||
        !sameIdentifiers(existing.identifiers, target.identifiers)) {
      throw invalidParams('Zotero candidates changed since preview. Preview again.', { target, current: existing?.item_key });
    }
    const updated = await updateExistingZoteroItem({
      target, selection: payload.selection, collection_keys: effectiveCollectionKeys, tags, note,
    });
    const attach = attachment ? await attachFileSafely(target.item_key, attachment) : undefined;
    return {
      status: updated.collections_added || updated.tags_added || updated.note_added || attach?.file_attached ? 'updated' : 'existing',
      item_key: target.item_key,
      select_uri: open ? buildZoteroSelectUri(target.item_key) : undefined,
      summary: { title: existing.title, identifiers: target.identifiers, ...updated, ...attach },
    };
  }
  if (existing) {
    throw invalidParams('A matching item appeared after the create preview. Preview again.', { item_key: existing.item_key });
  }

  if (effectiveCollectionKeys.length === 0 && !allowLibraryRoot) {
    throw invalidParams(
      'No collection selected. Please select a collection in Zotero (left sidebar), provide collection_keys explicitly, or set allow_library_root=true to write to library root.'
    );
  }

  const created = await createZoteroItem({
    selection: payload.selection, data: payload.prepared_item.data, collection_keys: effectiveCollectionKeys, tags, note,
  });

  const attach = attachment ? await attachFileSafely(created.item_key, attachment) : undefined;

  return {
    status: 'created',
    item_key: created.item_key,
    select_uri: open ? buildZoteroSelectUri(created.item_key) : undefined,
    summary: {
      title: payload.prepared_item.title,
      earliest_date: payload.prepared_item.earliest_date,
      identifiers,
      collections_added: effectiveCollectionKeys.length,
      tags_added: tags.length,
      note_added: created.note_added,
      note_error: created.note_error,
      ...attach,
    },
  };
}

const ZOTERO_KEY_RE = /^[A-Za-z0-9]{1,32}$/;

async function readDeleteTarget(key: string): Promise<ZoteroDeleteConfirmPayloadV1['items'][number]> {
  const res = await zoteroGetJsonAllow404<unknown>('/users/0/items/' + encodeURIComponent(key));
  if (!('data' in res)) return { item_key: key, missing: true };
  const item = res.data;
  if (!isRecord(item) || item.key !== key || !isRecord(item.data) ||
      typeof item.version !== 'number' || !Number.isSafeInteger(item.version) || item.version < 0 ||
      (item.data.version !== undefined && item.data.version !== item.version) ||
      (item.data.key !== undefined && item.data.key !== key) ||
      item.data.parentItem || typeof item.data.itemType !== 'string' || !item.data.itemType.trim()) {
    throw invalidParams('Cannot verify the Zotero item before deletion. Preview again.', { item_key: key });
  }
  return {
    item_key: key, version: item.version, item_type: item.data.itemType,
    title: typeof item.data.title === 'string' ? item.data.title : undefined,
  };
}

/**
 * Preview a Zotero delete (trash or erase) and return a confirm_token. Resolves
 * each key to its title/type so the caller can review exactly what will be
 * removed; missing keys are flagged and skipped on execute. Execution happens in
 * zoteroDeleteConfirm via the zotero-inspire write endpoint (the native Local API
 * cannot delete). `trash` is recoverable from the Zotero trash; `erase` is not.
 */
export async function zoteroDelete(params: {
  item_keys: string[];
  mode?: 'trash' | 'erase';
}): Promise<{
  status: 'needs_confirm';
  confirm_token: string;
  expires_at: string;
  plan: {
    will: 'trash' | 'erase';
    items: ZoteroDeleteConfirmPayloadV1['items'];
    count: number;
    missing_count: number;
  };
  warnings: string[];
}> {
  const mode = params.mode ?? 'trash';
  const keys = Array.from(new Set((params.item_keys ?? []).map(k => k.trim()).filter(Boolean)));
  if (keys.length === 0) {
    throw invalidParams('item_keys must contain at least one non-empty key');
  }
  for (const key of keys) {
    if (!ZOTERO_KEY_RE.test(key)) {
      throw invalidParams('Invalid Zotero item key', { item_key: key });
    }
  }

  const items: ZoteroDeleteConfirmPayloadV1['items'] = [];
  for (const key of keys) items.push(await readDeleteTarget(key));

  const payload: ZoteroDeleteConfirmPayloadV1 = { mode, items };
  const token = createConfirmAction({ kind: 'zotero_delete_v1', payload: { params: payload } });

  const missingCount = items.filter(i => i.missing).length;
  const warnings: string[] = [];
  if (mode === 'erase') {
    warnings.push(
      'mode=erase permanently deletes items and is NOT recoverable from the Zotero trash. Use mode=trash unless permanent deletion is intended.'
    );
  }
  if (missingCount > 0) {
    warnings.push(`${missingCount} of ${items.length} item_keys were not found and will be skipped on confirm.`);
  }

  return {
    status: 'needs_confirm',
    confirm_token: token.confirm_token,
    expires_at: token.expires_at,
    plan: { will: mode, items, count: items.length - missingCount, missing_count: missingCount },
    warnings,
  };
}

/**
 * Execute a previewed delete: trash or erase each item via the zotero-inspire
 * write endpoint. Per-item failures are collected (non-fatal) so a partial batch
 * still reports exactly which keys succeeded, were skipped, or failed.
 */
export async function zoteroDeleteConfirm(payload: ZoteroDeleteConfirmPayloadV1): Promise<{
  status: 'deleted' | 'partial' | 'failed' | 'skipped';
  mode: 'trash' | 'erase';
  results: Array<{ item_key: string; ok: boolean; skipped?: boolean; error?: string }>;
  summary: { requested: number; succeeded: number; skipped: number; failed: number };
}> {
  const op = payload.mode === 'erase' ? 'erase_item' : 'trash_item';
  const results: Array<{ item_key: string; ok: boolean; skipped?: boolean; error?: string }> = [];

  for (const item of payload.items) {
    if (item.missing) {
      results.push({ item_key: item.item_key, ok: false, skipped: true, error: 'item not found at preview time' });
      continue;
    }
    try {
      const current = await readDeleteTarget(item.item_key);
      if (current.missing || current.version !== item.version || current.title !== item.title ||
          current.item_type !== item.item_type) {
        throw invalidParams('Zotero delete target changed. Preview again.', { item_key: item.item_key });
      }
      await zoteroInspireWrite(op, { item_key: item.item_key });
      results.push({ item_key: item.item_key, ok: true });
    } catch (err) {
      results.push({ item_key: item.item_key, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const succeeded = results.filter(r => r.ok).length;
  const skipped = results.filter(r => r.skipped).length;
  const failed = results.filter(r => !r.ok && !r.skipped).length;

  return {
    status: succeeded === payload.items.length ? 'deleted' : succeeded ? 'partial' : failed ? 'failed' : 'skipped',
    mode: payload.mode,
    results,
    summary: { requested: payload.items.length, succeeded, skipped, failed },
  };
}

import { createHash } from 'crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { z } from 'zod';

import { invalidParams, PaperSummarySchema } from '@nullius/shared';
import { normalizeLiteratureRecid } from '../../api/literatureIdentity.js';
import { resolvePathWithinParent } from '../../data/pathGuard.js';

import * as api from '../../api/client.js';
import type { SearchResult } from '../../api/client.js';
import { BudgetTrackerV1, writeOutputDiagnosticsArtifact } from '../diagnostics.js';
import { cachedExternalApiJsonCall, invalidProviderAnswer, type ResponseReceipt } from '../cache/externalApiCache.js';
import {
  OutputBatch,
  outputArtifactRef,
  resolveOutputDir,
  type OutputArtifactRef,
} from '../outputDir.js';

type SearchExportFormatV1 = 'jsonl' | 'json';

interface SearchCoverage {
  unique_papers: number;
  duplicate_recids: string[];
  missing_recid_rows: number[];
  uncovered_count: number;
  coverage_complete: boolean;
}

interface SearchReplay {
  index_path: string;
  index_sha256: string;
}

export interface InspireSearchExportMetaV1 extends SearchCoverage {
  replay: SearchReplay;
  effective_query: string;
  unreturned_rows?: { first: number; last: number };
  version: 1;
  generated_at: string;
  output_dir: string;
  query: string;
  sort?: string;
  page_size: number;
  max_results: number;
  output_format: SearchExportFormatV1;
  total: number;
  exported: number;
  pages_fetched: number;
  has_more: boolean;
  next_url?: string;
  warnings: string[];
  artifacts: {
    export_path: string;
    meta_path: string;
    diagnostics_path: string;
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function makeArtifactNames(params: {
  key_hash: string;
  output_format: SearchExportFormatV1;
  artifact_name?: string;
  meta_artifact_name?: string;
}): { exportName: string; metaName: string; diagnosticsName: string } {
  const ext = params.output_format === 'jsonl' ? 'jsonl' : 'json';
  return {
    exportName: params.artifact_name ?? `inspire_search_export_${params.key_hash}.${ext}`,
    metaName: params.meta_artifact_name ?? `inspire_search_export_${params.key_hash}_meta.json`,
    diagnosticsName: `inspire_search_export_${params.key_hash}_diagnostics.json`,
  };
}

function preprocessQuery(query: string): string {
  return query.replace(/\ba:["']([^"']+)["']/gi, 'a:$1');
}

/**
 * A search page from the cache or INSPIRE, checked field by field before any
 * record is written; anything malformed aborts the export (fail-fast).
 */
function searchPage(response: unknown, operation: string): SearchResult {
  const malformed = (detail: string): never => {
    throw invalidProviderAnswer(`INSPIRE ${operation} returned a malformed search page (fail-fast): ${detail}`, { operation });
  };
  const page = response as Record<string, unknown> | null;
  if (!page || typeof page !== 'object' || Array.isArray(page)) malformed('not an object');
  const { total, papers, has_more: hasMore, next_url: nextUrl, warning } = page as Record<string, unknown>;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) malformed('total is not a non-negative integer');
  if (!Array.isArray(papers)) malformed('papers is not an array');
  // INSPIRE pages carry has_more exactly when they carry a next_url.
  if (typeof hasMore !== 'boolean') malformed('has_more is not a boolean');
  if (hasMore && (typeof nextUrl !== 'string' || nextUrl.length === 0)) malformed('has_more without a next_url');
  if (!hasMore && nextUrl !== undefined) malformed('next_url without has_more');
  if (warning !== undefined && typeof warning !== 'string') malformed('warning is not a string');
  (papers as unknown[]).forEach((paper, index) => {
    if (!PaperSummarySchema.safeParse(paper).success) malformed(`papers[${index}] is not a paper record`);
  });
  return response as SearchResult;
}

type ExternalApiCallIndexItemV1 = ResponseReceipt & {
  version: 1;
  namespace: string;
  operation: string;
  request_hash: string;
  cache_hit: boolean;
  cached_response_uri: string;
  request_path: string;
  response_path: string;
};

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const replayIndexSchema = z.object({
  version: z.literal(1),
  output_dir: z.string(),
  export_key: digestSchema,
  effective_query: z.string(),
  resolution_warning: z.string().optional(),
  calls: z.array(z.object({
    operation: z.enum(['search', 'searchByUrl']),
    response_path: z.string(),
    response_file_sha256: digestSchema,
  })).min(1).max(10000),
});

/** A replay is pinned to a prior output batch, never to a mutable cache key. */
function readReplay(root: string, replay: SearchReplay, exportKey: string) {
  const index = replay.index_path;
  const expected = `external_api_calls_inspire_search_export_${exportKey.slice(0, 16)}.json`;
  if (posix.basename(index) !== expected || posix.isAbsolute(index) || posix.normalize(index) !== index) {
    throw invalidParams('Replay must name the original project-relative search index for these parameters');
  }
  const file = resolvePathWithinParent(root, index, 'replay index');
  let parsed;
  try {
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== replay.index_sha256) throw new Error('digest mismatch');
    parsed = replayIndexSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw invalidParams('Cannot verify the pinned INSPIRE replay index', { index_path: index });
  }
  if (parsed.output_dir !== posix.dirname(index) || parsed.export_key !== exportKey
      || parsed.calls.some((call, i) => call.operation !== (i === 0 ? 'search' : 'searchByUrl')
        || posix.dirname(call.response_path) !== `${parsed.output_dir}/external_api`
        || !/^external_api_response_inspire_search(?:ByUrl)?_[a-f0-9]{64}\.json$/.test(posix.basename(call.response_path)))) {
    throw invalidParams('Replay index does not describe this INSPIRE export');
  }
  return parsed;
}

/**
 * Export an INSPIRE search, page by page, into the caller's output directory:
 * the records (jsonl/json), a meta record, a budget/warning record, and the
 * external API requests and responses the export was built from.
 */
export async function hepInspireSearchExport(params: {
  refresh?: boolean;
  replay?: SearchReplay;
  output_dir: string;
  query: string;
  sort?: string;
  size: number;
  max_results: number;
  output_format: SearchExportFormatV1;
  artifact_name?: string;
  meta_artifact_name?: string;
  budget_hints?: {
    size_provided?: boolean;
    max_results_provided?: boolean;
  };
}): Promise<{
  output_dir: string;
  artifacts: OutputArtifactRef[];
  export_path: string;
  meta_path: string;
  replay: SearchReplay;
  summary: SearchCoverage & {
    duplicate_recids_total: number;
    missing_recid_rows_total: number;
    total: number;
    exported: number;
    pages_fetched: number;
    has_more: boolean;
    warnings_total: number;
    warnings: string[];
  };
}> {
  if (params.refresh && params.replay) throw invalidParams('refresh and replay are mutually exclusive');
  const output = resolveOutputDir(params.output_dir);

  const artifacts: OutputArtifactRef[] = [];
  const warnings: string[] = [];
  const budget = new BudgetTrackerV1();

  const pageSize = budget.resolveInt({
    key: 'inspire.search_export.page_size',
    dimension: 'breadth',
    unit: 'items',
    arg_path: 'size',
    tool_value: params.size,
    tool_value_present: params.budget_hints?.size_provided ?? true,
    env_var: 'HEP_BUDGET_INSPIRE_SEARCH_PAGE_SIZE',
    default_value: 1000,
    min: 1,
    max: 1000,
  });

  const maxResults = budget.resolveInt({
    key: 'inspire.search_export.max_results',
    dimension: 'breadth',
    unit: 'items',
    arg_path: 'max_results',
    tool_value: params.max_results,
    tool_value_present: params.budget_hints?.max_results_provided ?? true,
    env_var: 'HEP_BUDGET_INSPIRE_SEARCH_MAX_RESULTS',
    default_value: 10_000,
    min: 1,
    max: 10_000,
  });

  const outputFormat: SearchExportFormatV1 = params.output_format;
  const query = preprocessQuery(params.query);

  const namingMaterial = JSON.stringify({
    query,
    sort: params.sort ?? null,
    page_size: pageSize,
    max_results: maxResults,
    output_format: outputFormat,
  });
  const exportKey = sha256Hex(namingMaterial);
  const exportKeyHash = exportKey.slice(0, 16);
  const replay = params.replay ? readReplay(output.projectRoot, params.replay, exportKey) : undefined;

  const { exportName, metaName, diagnosticsName } = makeArtifactNames({
    key_hash: exportKeyHash,
    output_format: outputFormat,
    artifact_name: params.artifact_name,
    meta_artifact_name: params.meta_artifact_name,
  });

  let exported = 0;
  const unique = new Set<string>();
  const duplicates = new Set<string>();
  const missing: number[] = [];
  let received = 0;
  let pagesFetched = 0;
  // INSPIRE's total may grow while an export pages through it; the largest
  // reported value is the one used throughout.
  let largestTotal = 0;
  let nextUrl: string | undefined;
  let truncatedMidPage = false;
  const externalApiCalls: ExternalApiCallIndexItemV1[] = [];
  const visitedUrls = new Set<string>();
  const paginationContradiction = (detail: string): never => {
    throw invalidProviderAnswer(`INSPIRE search pagination is inconsistent (fail-fast): ${detail}`, { query, pages_fetched: pagesFetched });
  };

  const externalApiCallsName = `external_api_calls_inspire_search_export_${exportKeyHash}.json`;
  const batch = new OutputBatch(output);
  batch.reserve({
    artifact_name: exportName,
    meta_artifact_name: metaName,
    diagnostics: diagnosticsName,
    external_api_calls: externalApiCallsName,
  });

  try {
    const exportFile = batch.openFile(exportName, outputFormat === 'jsonl' ? 'application/x-ndjson' : 'application/json');
    const out = exportFile;
    let wroteAny = false;

    const writeItem = (paper: unknown) => {
      if (outputFormat === 'jsonl') {
        out.write(`${JSON.stringify(paper)}\n`);
        return;
      }

      if (wroteAny) out.write(',\n');
      out.write(JSON.stringify(paper));
      wroteAny = true;
    };

    const prepared: api.PreparedSearch = replay
      ? { effective_query: replay.effective_query, resolution_warning: replay.resolution_warning, author_lookups: [] }
      : await api.prepareSearch(query, params.refresh);
    const fetchPage = async (
      operation: 'search' | 'searchByUrl',
      request: Record<string, unknown> & { url: string },
      fetch: () => Promise<unknown>,
    ) => {
      const pinned = replay?.calls[pagesFetched];
      if (replay && (!pinned || pinned.operation !== operation)) throw invalidParams('Replay lacks the requested page');
      const cached = await cachedExternalApiJsonCall({
        refresh: params.refresh,
        replay: pinned && { path: pinned.response_path, sha256: pinned.response_file_sha256 },
        batch,
        namespace: 'inspire',
        operation,
        request,
        fetch,
        validate: response => {
          const page = searchPage(response, operation);
          const rows = received + page.papers.length;
          const total = Math.max(largestTotal, page.total);
          if (rows > total) paginationContradiction(`INSPIRE returned ${rows} records but reported a total of ${total}`);
          if (page.papers.length === 0 && page.has_more) paginationContradiction('an empty page claims that more records follow');
          if (page.next_url) {
            if (visitedUrls.has(page.next_url)) paginationContradiction('a page points back to an earlier page');
            api.literaturePageUrl(page.next_url, { previous_url: request.url });
          }
          return page;
        },
      });
      const [requestRef, responseRef] = cached.artifacts;
      externalApiCalls.push({
        version: 1,
        namespace: 'inspire',
        operation,
        ...cached.receipt,
        request_hash: cached.request_hash,
        cache_hit: cached.cache_hit,
        cached_response_uri: cached.cached_response_uri,
        request_path: requestRef.path,
        response_path: responseRef.path,
      });
      pagesFetched += 1;
      const page = cached.response;
      largestTotal = Math.max(largestTotal, page.total);
      if (page.warning) {
        warnings.push(page.warning);
        budget.warn({
          severity: 'warning',
          code: page.warning.startsWith('Results exceed INSPIRE API limit') ? 'inspire_api_limit' : 'inspire_search_warning',
          message: page.warning,
        });
      }
      received += page.papers.length;
      return page;
    };

    if (outputFormat === 'json') {
      out.write('[\n');
    }

    const first = { sort: params.sort, size: pageSize, page: 1 };
    let pageRes = await fetchPage(
      'search',
      {
        query, ...first, sort: params.sort ?? null,
        effective_query: prepared.effective_query,
        resolution_warning: prepared.resolution_warning ?? null,
        url: api.searchUrl(prepared.effective_query, first),
      },
      () => api.search(query, { ...first, prepared, refresh: params.refresh }),
    );
    while (true) {
      const remaining = maxResults - exported;
      const page = pageRes.papers.slice(0, Math.max(0, remaining));
      for (const paper of page) {
        writeItem(paper);
        exported += 1;
        const recid = normalizeLiteratureRecid(paper.recid);
        if (!recid) missing.push(exported);
        else if (unique.has(recid)) duplicates.add(recid);
        else unique.add(recid);
      }
      if (pageRes.papers.length > page.length) {
        truncatedMidPage = true;
      }

      nextUrl = pageRes.next_url;

      if (exported >= maxResults) break;
      if (!pageRes.has_more) break;
      if (!nextUrl) break;

      const next = api.literaturePageUrl(nextUrl);
      const url = next.href;
      if (visitedUrls.has(url)) paginationContradiction('a page points back to an earlier page');
      visitedUrls.add(url);
      pageRes = await fetchPage('searchByUrl', {
        url, effective_query: next.searchParams.get('q'), initial_effective_query: prepared.effective_query,
        resolution_warning: prepared.resolution_warning ?? null,
      }, () => api.searchByUrl(url));
    }

    if (outputFormat === 'json') {
      out.write('\n]\n');
    }

    if (replay && replay.calls.length !== pagesFetched) throw invalidParams('Replay contains unconsumed pages');
    const exportRef = exportFile.finish();
    const total = largestTotal;
    // max_results ended the export while INSPIRE had more to give: it cut a
    // page, or stopped where INSPIRE's last page offered a next one (whatever
    // the reported total, which can lag behind the pages).
    const stoppedAtMaxResults = truncatedMidPage || (exported >= maxResults && pageRes.has_more);
    const hasMore = stoppedAtMaxResults || total > unique.size;
    const coverage: SearchCoverage = {
      unique_papers: unique.size, duplicate_recids: [...duplicates], missing_recid_rows: missing,
      uncovered_count: total - unique.size,
      coverage_complete: !hasMore && !prepared.resolution_warning,
    };
    if (duplicates.size || missing.length) {
      const message = `Only ${unique.size} distinct INSPIRE record numbers in ${exported} rows. Repeated numbers: ${duplicates.size}. Rows without numbers: ${missing.length}.`;
      warnings.push(message);
      budget.warn({ severity: 'warning', code: 'incomplete_record_coverage', message });
    }
    // A next-page URL continues the export only if this export ended on a
    // page boundary; after cutting inside a page it would skip the rest of
    // that page, so none is given.
    const resumeUrl = hasMore && !truncatedMidPage ? nextUrl : undefined;
    // One warning for the cause of the records not exported: max_results,
    // or INSPIRE's pages ending before the total it reported, which no rerun
    // can reach. It comes first, ahead of INSPIRE's own page warnings, so a
    // shortened warning list still carries it.
    if (stoppedAtMaxResults) {
      const msg = truncatedMidPage
        ? `INSPIRE search export stopped at max_results=${maxResults} inside a page (total=${total}, exported=${exported}), so no continuation URL is given; rerun with a larger max_results to get the rest of what INSPIRE's pages return.`
        : `INSPIRE search export stopped at max_results=${maxResults} (total=${total}, exported=${exported}); next_url continues it.`;
      warnings.unshift(msg);
      budget.recordHit({
        key: 'inspire.search_export.max_results',
        dimension: 'breadth',
        unit: 'items',
        limit: maxResults,
        observed: total,
        action: 'truncate',
        message: msg,
        data: { total, exported, truncated_mid_page: truncatedMidPage },
      });
    } else if (total > exported) {
      const msg = `INSPIRE reported total=${total}, but its pages ended after ${exported} records (its last page said no more follow); the remaining records were not returned by this export, and a later export may see a different set.`;
      warnings.unshift(msg);
      budget.warn({ severity: 'warning', code: 'provider_pages_ended_early', message: msg, data: { total, exported } });
    }

    artifacts.push(exportRef);

    const index = {
      version: 1,
      export_key: exportKey,
      effective_query: prepared.effective_query,
      resolution_warning: prepared.resolution_warning,
      author_lookups: prepared.author_lookups,
      replay_of: params.replay,
      generated_at: nowIso(),
      output_dir: output.relative,
      calls: externalApiCalls,
      stats: {
        calls_total: externalApiCalls.length,
        network_pages: externalApiCalls.filter(c => c.source === 'network').length,
        network_author_lookups: prepared.author_lookups.filter(a => a.source === 'network').length,
        cache_hits: externalApiCalls.filter(c => c.cache_hit).length,
        cache_misses: externalApiCalls.filter(c => !c.cache_hit).length,
      },
    };
    const externalApiCallsRef = batch.json(externalApiCallsName, index);
    const replayRef = { index_path: externalApiCallsRef.path, index_sha256: sha256Hex(JSON.stringify(index, null, 2)) };
    artifacts.push(externalApiCallsRef);

    const diag = writeOutputDiagnosticsArtifact({
      batch,
      operation: 'inspire_search_export',
      artifact_name: diagnosticsName,
      ...budget.snapshot(),
    });
    artifacts.push(diag.ref);

    const metaPayload: InspireSearchExportMetaV1 = {
      ...coverage,
      replay: replayRef,
      effective_query: prepared.effective_query,
      unreturned_rows: total > exported ? { first: exported + 1, last: total } : undefined,
      version: 1,
      generated_at: nowIso(),
      output_dir: output.relative,
      query,
      sort: params.sort,
      page_size: pageSize,
      max_results: maxResults,
      output_format: outputFormat,
      total,
      exported,
      pages_fetched: pagesFetched,
      has_more: hasMore,
      next_url: resumeUrl,
      warnings,
      artifacts: {
        export_path: exportRef.path,
        meta_path: outputArtifactRef(output, metaName, 'application/json').path,
        diagnostics_path: diag.ref.path,
      },
    };

    const metaRef = batch.json(metaName, metaPayload);
    artifacts.push(metaRef);

    await batch.publish();

    return {
      output_dir: output.relative,
      artifacts,
      export_path: exportRef.path,
      meta_path: metaRef.path,
      replay: replayRef,
      summary: {
        ...coverage,
        duplicate_recids_total: duplicates.size,
        missing_recid_rows_total: missing.length,
        duplicate_recids: coverage.duplicate_recids.slice(0, 20),
        missing_recid_rows: missing.slice(0, 20),
        total,
        exported,
        pages_fetched: pagesFetched,
        has_more: hasMore,
        warnings_total: warnings.length,
        warnings: warnings.slice(0, 20),
      },
    };
  } catch (err) {
    throw batch.discard(err);
  }
}

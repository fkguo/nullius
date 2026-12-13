import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { pathToFileURL } from 'url';
import { invalidParams, McpError, unsafeFs, upstreamError, writeBytesAtomicDurable } from '@nullius/shared';

import { ensureDir, getCacheDir, getDataDir } from '../../data/dataDir.js';
import { resolvePathWithinParent } from '../../data/pathGuard.js';
import { assertSafePathSegment } from '../paths.js';
import { EXTERNAL_API_SUBDIR, outputArtifactRef, type OutputArtifactRef, type OutputBatch } from '../outputDir.js';

type ResponseDigest = {
  representation: 'client_projection';
  fetched_at: string | null;
  request_url?: string;
  provider_json_sha256?: string;
  response_sha256: string;
};

export type ResponseReceipt = ResponseDigest & {
  source: 'network' | 'memory' | 'disk' | 'replay' | 'unknown';
  response_file_sha256: string;
};

type ExternalApiCacheEntryV1 = ResponseDigest & {
  version: 1;
  created_at: string;
  namespace: string;
  operation: string;
  request_hash: string;
  request: unknown;
  response: unknown;
};

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * A provider answer, as its client returns it, that cannot be used: not in
 * the expected form, or contradicting itself. It is a provider failure (UPSTREAM_ERROR), not the
 * caller's, but it aborts the whole call instead of being recorded against
 * one item, since data that cannot be read cannot be attributed. Callers that
 * report provider failures per item recognize it by the
 * `invalid_provider_answer` field of its data (`isInvalidProviderAnswer`).
 */
export function invalidProviderAnswer(message: string, data: Record<string, unknown>): McpError {
  return upstreamError(message, { ...data, invalid_provider_answer: true });
}

export function isInvalidProviderAnswer(error: unknown): boolean {
  return error instanceof McpError
    && error.code === 'UPSTREAM_ERROR'
    && isRecord(error.data)
    && error.data.invalid_provider_answer === true;
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number' || t === 'boolean') return JSON.stringify(value);
  if (t === 'bigint') return JSON.stringify(String(value));
  if (t === 'undefined') return 'undefined';
  if (t === 'function' || t === 'symbol') return JSON.stringify(String(value));

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
  }

  return JSON.stringify(String(value));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Promise-wrapped delegation to the shared durable primitive. The previous
// implementation did tmp + rename WITHOUT fsync (cache files vulnerable to
// power-loss truncation between write and the next OS flush). The sync
// writeBytesAtomicDurable adds file fsync + parent-dir fsync; we keep the
// async signature so callers don't need to be rewritten.
//
// Trade-off vs the prior `fs.promises.writeFile + fs.promises.rename`: the
// sync primitive blocks the event loop for the write + 2 fsyncs (cache
// payloads are bounded JSON blobs, so the window is small). A throw inside
// the async body rejects the returned Promise, so callers' existing
// try/await/catch continue to observe write failures identically.
async function atomicWriteFile(params: { file_path: string; bytes: Uint8Array }): Promise<void> {
  writeBytesAtomicDurable(params.file_path, Buffer.from(params.bytes));
}

function safeCacheSegment(raw: string, what: string): string {
  const trimmed = raw.trim();
  assertSafePathSegment(trimmed, what);
  return trimmed;
}

function externalApiCacheEntryPath(params: { namespace: string; operation: string; request_hash: string }): string {
  const namespace = safeCacheSegment(params.namespace, 'namespace');
  const operation = safeCacheSegment(params.operation, 'operation');
  const hash = params.request_hash;
  if (!/^[a-f0-9]{64}$/i.test(hash)) {
    throw invalidParams('Internal: request_hash must be a sha256 hex string', { request_hash: hash });
  }

  const cacheRoot = getCacheDir();
  const dir = externalApiCacheDir(cacheRoot, namespace, operation, hash);
  const file = resolvePathWithinParent(getDataDir(), path.join(dir, `${hash}.json`), 'external API cache');
  ensureDir(dir);
  return file;
}

function externalApiCacheDir(cacheRoot: string, namespace: string, operation: string, hash: string): string {
  return path.join(cacheRoot, 'external_api_v1', namespace, operation, hash.slice(0, 2).toLowerCase());
}

function defaultArtifactName(prefix: string, params: { namespace: string; operation: string; request_hash: string }): string {
  const namespace = safeCacheSegment(params.namespace, 'namespace');
  const operation = safeCacheSegment(params.operation, 'operation');
  return `${EXTERNAL_API_SUBDIR}/${prefix}_${namespace}_${operation}_${params.request_hash}.json`;
}

/**
 * The identity of one external API request: its hash and the output names
 * of its request and response records.
 */
export function describeExternalApiRequest(params: { namespace: string; operation: string; request: unknown }): {
  namespace: string;
  operation: string;
  request_hash: string;
  request_name: string;
  response_name: string;
} {
  const namespace = safeCacheSegment(params.namespace, 'namespace');
  const operation = safeCacheSegment(params.operation, 'operation');
  const requestHash = sha256Hex(stableStringify({
    version: 1,
    namespace,
    operation,
    request: params.request ?? null,
  }));
  return {
    namespace,
    operation,
    request_hash: requestHash,
    request_name: defaultArtifactName('external_api_request', { namespace, operation, request_hash: requestHash }),
    response_name: defaultArtifactName('external_api_response', { namespace, operation, request_hash: requestHash }),
  };
}

/** The system error code of a file-system failure, as its own field. */
function errnoOf(error: unknown): { errno?: string } {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? { errno: code } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface CachedCall<T> {
  batch: OutputBatch;
  namespace: string;
  operation: string;
  request: unknown;
  fetch: () => Promise<unknown>;
  validate: (response: unknown) => T;
  tool?: { name: string; args: Record<string, unknown> };
  refresh?: boolean;
  replay?: { path: string; sha256: string };
}

interface CachedResult<T> {
  request_hash: string;
  cache_hit: boolean;
  cached_response_uri: string;
  receipt: ResponseReceipt;
  artifacts: OutputArtifactRef[];
  response: T;
}

/**
 * Memoize a validated client projection, not the original HTTP response.
 * The provider JSON, the recorded projection and the output file have
 * separate digests. A pinned replay never consults or changes the live cache.
 */
export async function cachedExternalApiJsonCall<T>(params: CachedCall<T>): Promise<CachedResult<T>> {
  const described = describeExternalApiRequest(params);
  return params.batch.once(
    `external_api:${described.namespace}:${described.operation}:${described.request_hash}`,
    () => performCachedCall(params, described),
  );
}

async function performCachedCall<T>(
  params: CachedCall<T>,
  described: ReturnType<typeof describeExternalApiRequest>,
): Promise<CachedResult<T>> {
  const batch = params.batch;
  const output = batch.out;
  const { namespace, operation, request_hash: requestHash, request_name: requestArtifactName, response_name: responseArtifactName } = described;
  const request = params.request ?? null;
  const retryAfterRemoving = params.tool
    ? [{ tool: params.tool.name, args: params.tool.args, reason: 'Retry after removing the corrupted cache entry (manual) (fail-fast).' }]
    : [];

  batch.assertFree(requestArtifactName);
  batch.assertFree(responseArtifactName);

  const cachePath = (() => {
    try {
      if (params.replay) {
        if (params.refresh) throw invalidParams('refresh and replay are mutually exclusive');
        return resolvePathWithinParent(output.projectRoot, params.replay.path, 'replay response');
      }
      return externalApiCacheEntryPath({ namespace, operation, request_hash: requestHash });
    } catch (err) {
      // A refusal keeps its own code; a file-system failure is the environment's.
      if (err instanceof McpError) throw err;
      const cacheDir = (() => {
        try {
          return externalApiCacheDir(getCacheDir(), namespace, operation, requestHash);
        } catch {
          return undefined;
        }
      })();
      throw unsafeFs('Failed to resolve external API cache path (fail-fast)', {
        output_dir: output.relative,
        namespace,
        operation,
        request_hash: requestHash,
        ...(cacheDir === undefined ? {} : { cache_dir: cacheDir }),
        error: err instanceof Error ? err.message : String(err),
        ...errnoOf(err),
        next_actions: [
          ...(params.tool ? [{ tool: params.tool.name, args: params.tool.args, reason: 'Retry after fixing cache directory permissions/disk space (fail-fast).' }] : []),
        ],
      });
    }
  })();
  const cachedResponseUri = pathToFileURL(cachePath).toString();
  // The local cache is in a state this call cannot use: an environment
  // failure, not the caller's.
  const corrupted = (message: string, error?: unknown): McpError => unsafeFs(message, {
    output_dir: output.relative,
    namespace,
    operation,
    request_hash: requestHash,
    cached_response_uri: cachedResponseUri,
    cache_path: cachePath,
    ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error), ...errnoOf(error) }),
    next_actions: retryAfterRemoving,
  });

  batch.json(requestArtifactName, {
    version: 1,
    generated_at: nowIso(),
    namespace,
    operation,
    request_hash: requestHash,
    request,
  });
  const requestRef = outputArtifactRef(output, requestArtifactName, 'application/json');

  let source: ResponseReceipt['source'] = 'unknown';
  let digest: ResponseDigest;
  let raw: unknown;
  let response: T;

  if (params.replay || (!params.refresh && fs.existsSync(cachePath))) {
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(cachePath);
    } catch (err) {
      throw corrupted('Failed to read external API cache entry (fail-fast)', err);
    }
    if (params.replay && createHash('sha256').update(bytes).digest('hex') !== params.replay.sha256) {
      throw corrupted('Replay response file digest mismatch');
    }
    let cached: unknown;
    try {
      cached = JSON.parse(bytes.toString('utf8'));
    } catch (err) {
      throw corrupted('External API cache entry is not valid JSON (fail-fast)', err);
    }

    // Live cache entries also bind the stored request. For replay the index
    // pins the whole response file, which includes the request hash.
    if (
      !isRecord(cached)
      || cached.version !== 1
      || cached.request_hash !== requestHash
      || cached.namespace !== namespace
      || cached.operation !== operation
      || (!params.replay && (!Object.prototype.hasOwnProperty.call(cached, 'request')
        || stableStringify(cached.request) !== stableStringify(request)))
      || !Object.prototype.hasOwnProperty.call(cached, 'response')
    ) {
      throw corrupted('External API cache entry is not an entry for this request (fail-fast)');
    }

    raw = cached.response;
    try {
      response = params.validate(raw);
    } catch (err) {
      throw corrupted('Cached external API response is malformed (fail-fast)', err);
    }
    source = params.replay ? 'replay' : 'disk';
    digest = {
      representation: 'client_projection',
      response_sha256: sha256Hex(JSON.stringify(raw)),
      fetched_at: typeof cached.fetched_at === 'string' ? cached.fetched_at : null,
      request_url: typeof cached.request_url === 'string' ? cached.request_url : undefined,
      provider_json_sha256: typeof cached.provider_json_sha256 === 'string' ? cached.provider_json_sha256 : undefined,
    };
    if ((cached.response_sha256 !== undefined || params.replay || operation === 'search' || operation === 'searchByUrl')
        && cached.response_sha256 !== digest.response_sha256) {
      throw corrupted('Cached external API response digest mismatch');
    }
  } else {
    try {
      raw = await params.fetch();
    } catch (err) {
      // The provider boundary: whatever the remote call raised is a provider
      // failure. Callers may report these per item; any other error (a
      // refused output write, a corrupted cache entry, a programming fault)
      // keeps its own type and aborts the call.
      if (err instanceof McpError) throw err;
      throw upstreamError(`${namespace}.${operation} request failed: ${err instanceof Error ? err.message : String(err)}`, {
        namespace,
        operation,
        request_hash: requestHash,
      });
    }

    // Keep acquisition separate: using memory to serve the same projection
    // must not change the projection digest or its acquisition time.
    const origin = isRecord(raw) && isRecord(raw.acquisition) ? raw.acquisition : undefined;
    if (origin && isRecord(raw)) {
      const { acquisition, ...projection } = raw;
      raw = projection;
      if (origin.source === 'memory' || origin.source === 'network') source = origin.source;
    }
    response = params.validate(raw);
    digest = {
      representation: 'client_projection',
      response_sha256: sha256Hex(JSON.stringify(raw ?? null)),
      fetched_at: typeof origin?.fetched_at === 'string' ? origin.fetched_at : null,
      request_url: typeof origin?.url === 'string' ? origin.url : undefined,
      provider_json_sha256: typeof origin?.provider_json_sha256 === 'string' ? origin.provider_json_sha256 : undefined,
    };

    const entry: ExternalApiCacheEntryV1 = {
      version: 1,
      created_at: nowIso(),
      ...digest,
      namespace,
      operation,
      request_hash: requestHash,
      request,
      response: raw ?? null,
    };

    try {
      await atomicWriteFile({ file_path: cachePath, bytes: Buffer.from(JSON.stringify(entry, null, 2), 'utf-8') });
    } catch (err) {
      throw unsafeFs('External API cache write failed (fail-fast)', {
        output_dir: output.relative,
        namespace,
        operation,
        request_hash: requestHash,
        cached_response_uri: cachedResponseUri,
        cache_path: cachePath,
        error: err instanceof Error ? err.message : String(err),
        ...errnoOf(err),
        next_actions: [
          ...(params.tool ? [{ tool: params.tool.name, args: params.tool.args, reason: 'Retry after resolving cache directory IO failures (fail-fast).' }] : []),
        ],
      });
    }
  }

  const cacheHit = source === 'disk' || source === 'memory' || source === 'replay';
  const record = {
    ...digest,
    source,
    version: 1,
    generated_at: nowIso(),
    namespace,
    operation,
    request_hash: requestHash,
    request_path: requestRef.path,
    cache_hit: cacheHit,
    cached_response_uri: cachedResponseUri,
    response: raw ?? null,
  };
  const responseRef = batch.json(responseArtifactName, record);

  return {
    request_hash: requestHash,
    cache_hit: cacheHit,
    cached_response_uri: cachedResponseUri,
    receipt: { ...digest, source, response_file_sha256: sha256Hex(JSON.stringify(record, null, 2)) },
    artifacts: [requestRef, responseRef],
    response,
  };
}

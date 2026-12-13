// ─────────────────────────────────────────────────────────────────────────────
// Rate Limiter Constants
// ─────────────────────────────────────────────────────────────────────────────

import { AsyncLocalStorage } from 'node:async_hooks';
import { invalidParams, parseRetryAfterMs } from '@nullius/shared';
import { logger } from '../utils/logger.js';

interface RequestBudget {
  limit: number;
  sent: number;
  cache_hits: number;
  skipped: number;
}

// The same store follows the caller through the concurrency queue and retries.
// Unrelated requests have no store and incur no charges to any graph.
const requestBudget = new AsyncLocalStorage<RequestBudget>();

export function withInspireRequestBudget<T>(
  limit: number,
  run: (counts: Readonly<RequestBudget>) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw invalidParams('max_api_calls must be a positive safe integer', { max_api_calls: limit });
  }
  const budget = { limit, sent: 0, cache_hits: 0, skipped: 0 };
  return requestBudget.run(budget, () => run(budget));
}

export class InspireBudgetExhausted extends Error {
  constructor(readonly duringRetry = false) {
    super(duringRetry ? 'No remaining INSPIRE request budget for retry' : 'INSPIRE request budget exhausted');
  }
}

function skipSend(budget = requestBudget.getStore()): boolean {
  if (!budget || budget.sent < budget.limit) return false;
  budget.skipped++;
  return true;
}

export function recordInspireCacheHit(): void {
  const budget = requestBudget.getStore();
  if (budget) budget.cache_hits++;
}

/**
 * Parse a positive-integer env var. Falls back to `fallback` when the var
 * is unset, empty, non-numeric, non-finite, negative, zero, or non-integer.
 * Returns `Math.floor(parsed)` for fractional values that are otherwise
 * valid.
 *
 * Fourth copy of the same helper (arxiv-mcp + openalex-mcp + hepdata-mcp +
 * here). Lifting to `@nullius/shared` is its own cleanup task; kept
 * inline to keep each hotfix narrowly scoped to one package.
 *
 * Sanitizes against malicious / buggy env (e.g. "abc", "-1", "1e999",
 * "NaN") so a misconfigured environment cannot disable the rate-limiter
 * or set absurd timeouts.
 */
function parseEnvPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

// INSPIRE API rate limit: 15 requests per 5s window (per the official docs)
// On 429, must wait at least 5 seconds before retrying
// Reference: https://github.com/inspirehep/rest-api-doc
export const BACKOFF_BASE_DELAY_MS = 5000;  // 5 seconds (per INSPIRE API docs)
export const BACKOFF_MAX_DELAY_MS = 30000;
export const MAX_RETRY_ATTEMPTS = parseEnvPositiveInt('INSPIRE_MAX_RETRIES', 3);
// REQUEST_TIMEOUT_MS default raised 30s -> 90s. Same rationale as the
// arxiv-mcp / openalex-mcp / hepdata-mcp sibling hotfixes (#14 + #15):
// downloads + retry-after waits can routinely exceed 30s, and a tight
// budget collides with HTTP 429 retry-after. Env: INSPIRE_REQUEST_TIMEOUT_MS.
export const REQUEST_TIMEOUT_MS = parseEnvPositiveInt('INSPIRE_REQUEST_TIMEOUT_MS', 90_000);

// Proactive rate limiting (R-002). Both knobs env-configurable so
// operators can be more conservative if INSPIRE tightens its limits.
const INSPIRE_RATE_LIMIT = parseEnvPositiveInt('INSPIRE_RATE_LIMIT', 15);        // Max requests per window
const INSPIRE_RATE_WINDOW_MS = parseEnvPositiveInt('INSPIRE_RATE_WINDOW_MS', 5000);  // 5 second window

// Internal export for direct unit testing — see tests/api/rateLimiter.test.ts.
// Not part of the public surface.
export const __testing__ = {
  parseEnvPositiveInt,
};

// Network errors that should trigger retry
const RETRYABLE_ERROR_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'];

// Circuit breaker constants
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_RESET_TIMEOUT_MS = 60000; // 60 seconds

function isTestEnv(): boolean {
  return Boolean(
    process.env.VITEST
      || process.env.VITEST_WORKER_ID
      || process.env.VITEST_POOL_ID
      || process.env.NODE_ENV === 'test'
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Circuit Breaker (P2-1)
// ─────────────────────────────────────────────────────────────────────────────

type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private failureCount = 0;
  private lastFailureTime = 0;

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'OPEN') {
      if (Date.now() - this.lastFailureTime > CIRCUIT_RESET_TIMEOUT_MS) {
        this.state = 'HALF_OPEN';
        logger.debug('circuit_breaker', 'State: HALF_OPEN (testing)');
      } else {
        throw new Error('CircuitBreakerOpen: INSPIRE API temporarily unavailable');
      }
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (error) {
      // A local allowance says nothing about the upstream circuit.
      if (!(error instanceof InspireBudgetExhausted)) this.onFailure();
      throw error;
    }
  }

  private onSuccess(): void {
    if (this.state === 'HALF_OPEN') {
      logger.debug('circuit_breaker', 'State: CLOSED (recovered)');
    }
    this.failureCount = 0;
    this.state = 'CLOSED';
  }

  private onFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= CIRCUIT_FAILURE_THRESHOLD) {
      this.state = 'OPEN';
      logger.warn(`Circuit breaker: OPEN`, { failure_count: this.failureCount });
    }
  }

  getState(): CircuitState {
    return this.state;
  }

  getFailureCount(): number {
    return this.failureCount;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sliding Window Rate Limiter (R-002)
// ─────────────────────────────────────────────────────────────────────────────

class SlidingWindowLimiter {
  private timestamps: number[] = [];
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  async acquire(): Promise<void> {
    if (isTestEnv()) return;
    const now = Date.now();
    // Remove timestamps outside the window
    this.timestamps = this.timestamps.filter(t => now - t < this.windowMs);

    if (this.timestamps.length >= this.maxRequests) {
      // Wait until the oldest request exits the window
      const oldestTimestamp = this.timestamps[0];
      const waitTime = this.windowMs - (now - oldestTimestamp) + 10; // +10ms buffer
      if (waitTime > 0) {
        await this.sleep(waitTime);
      }
      // Clean up again after waiting
      this.timestamps = this.timestamps.filter(t => Date.now() - t < this.windowMs);
    }

    this.timestamps.push(Date.now());
  }

  private sleep(ms: number): Promise<void> {
    if (isTestEnv()) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rate Limiter Class
// ─────────────────────────────────────────────────────────────────────────────

export class InspireRateLimiter {
  private static instance: InspireRateLimiter | null = null;
  private activeRetries = 0;
  private slidingWindow: SlidingWindowLimiter;
  private circuitBreaker: CircuitBreaker;

  private constructor() {
    this.slidingWindow = new SlidingWindowLimiter(INSPIRE_RATE_LIMIT, INSPIRE_RATE_WINDOW_MS);
    this.circuitBreaker = new CircuitBreaker();
  }

  static getInstance(): InspireRateLimiter {
    if (!InspireRateLimiter.instance) {
      InspireRateLimiter.instance = new InspireRateLimiter();
    }
    return InspireRateLimiter.instance;
  }

  private calculateBackoffDelay(retryCount: number): number {
    const delay = BACKOFF_BASE_DELAY_MS * Math.pow(2, retryCount);
    const jitter = delay * 0.25 * (Math.random() * 2 - 1);
    return Math.min(delay + jitter, BACKOFF_MAX_DELAY_MS);
  }

  async fetch(
    url: string,
    options?: RequestInit & { signal?: AbortSignal }
  ): Promise<Response> {
    // Skip waiting when this graph has no remaining allowance. A concurrent
    // branch can still use the last slot while we are waiting.
    if (skipSend()) throw new InspireBudgetExhausted();
    // Circuit breaker check (P2-1)
    return this.circuitBreaker.execute(async () => {
      // Proactive rate limiting (R-002)
      await this.slidingWindow.acquire();

      let timeout: ReturnType<typeof setTimeout> | undefined;
      let signal: AbortSignal;

      if (options?.signal) {
        signal = options.signal;
      } else {
        const timeoutController = new AbortController();
        timeout = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);
        signal = timeoutController.signal;
      }

      const fetchOptions = { ...options, signal };

      try {
        return await this.executeWithRetry(url, fetchOptions, 0);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    });
  }

  private async executeWithRetry(
    url: string,
    options: RequestInit | undefined,
    retryCount: number
  ): Promise<Response> {
    try {
      // No await between reservation and dispatch. Disable hidden redirect
      // requests for bounded traversals, which also pins the queried identity.
      const budget = requestBudget.getStore();
      if (skipSend(budget)) throw new InspireBudgetExhausted(retryCount > 0);
      if (budget) budget.sent++;
      const response = await fetch(url, budget ? { ...options, redirect: 'manual' } : options);

      if (response.status === 429) {
        if (retryCount >= MAX_RETRY_ATTEMPTS) {
          logger.error(`Rate limit: Max retries exceeded`, { url, retry_count: retryCount });
          return response;
        }

        if (skipSend()) return response;
        this.activeRetries++;

        const retryAfter = response.headers.get('Retry-After');
        const delay = parseRetryAfterMs(retryAfter) ?? this.calculateBackoffDelay(retryCount);

        logger.debug('rate_limiter', `429 received, retrying`, { retry_count: retryCount + 1, delay_ms: Math.round(delay) });

        await this.sleep(delay);
        this.activeRetries--;

        return this.executeWithRetry(url, options, retryCount + 1);
      }

      return response;
    } catch (err) {
      // Don't retry abort errors
      if (err && typeof err === 'object' && (err as Error).name === 'AbortError') {
        throw err;
      }

      // Check if this is a retryable network error
      const errorCode = (err as NodeJS.ErrnoException)?.code;
      if (errorCode && RETRYABLE_ERROR_CODES.includes(errorCode)) {
        if (retryCount >= MAX_RETRY_ATTEMPTS) {
          logger.error(`Network error: Max retries exceeded`, { url, error_code: errorCode, retry_count: retryCount });
          throw err;
        }

        if (skipSend()) throw err;
        const delay = this.calculateBackoffDelay(retryCount);
        logger.debug('rate_limiter', `Network error, retrying`, { error_code: errorCode, retry_count: retryCount + 1, delay_ms: Math.round(delay) });

        await this.sleep(delay);
        return this.executeWithRetry(url, options, retryCount + 1);
      }

      throw err;
    }
  }

  private sleep(ms: number): Promise<void> {
    if (isTestEnv()) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Convenience Function
// ─────────────────────────────────────────────────────────────────────────────

export function inspireFetch(
  url: string,
  options?: RequestInit & { signal?: AbortSignal }
): Promise<Response> {
  return InspireRateLimiter.getInstance().fetch(url, options);
}

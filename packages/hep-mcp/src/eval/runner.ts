import { deserialize, Serializer } from 'node:v8';
import { z } from 'zod';
import type { EvalCase, EvalSet } from './schema.js';
import {
  aggregateMeasures,
  caseMeasures,
  prepareEval,
  type EvalIdentity,
  type EvalProtocol,
  type EvalStatus,
} from './protocol.js';
import {
  clampPartialProgress,
  computeAggregateOutcome,
  nonnegativeResource,
  normalizeTokenUsage,
  type EvalAggregateOutcome,
  type EvalOutcome,
  type EvalResourceOverhead,
  type EvalTokenUsage,
} from './outcome.js';

export type EvalResult<TOutput = unknown> = {
  caseId: string;
  sourceInput: unknown;
  input: unknown;
  expected: unknown;
  actual: TOutput | null;
  status: EvalStatus;
  metrics: Record<string, number>;
  outcome: EvalOutcome;
  resource_overhead: EvalResourceOverhead;
  tags: string[];
  passed: boolean;
  durationMs: number;
  error?: string;
};
export type EvalReport<TOutput = unknown> = ReturnType<typeof aggregateMeasures> & {
  evalSetName: string;
  evalSetVersion: number;
  module: string;
  identity: EvalIdentity;
  timestamp: string;
  aggregateOutcome: EvalAggregateOutcome;
  caseResults: Array<EvalResult<TOutput>>;
  summary: {
    total: number;
    complete: boolean;
    passed: number;
    failed: number;
    statusCounts: Record<EvalResult['status'], number>;
    passRate: number;
    taskSuccessRate: number;
    partialProgressMean: number;
    resourceOverhead: {
      durationMsAvg: number;
      tokenUsageAvg: EvalTokenUsage | null;
      costUsdAvg: number | null;
    };
  };
};
const resource = z.number().nullish();
const JudgmentSchema = z.strictObject({
  passed: z.boolean(),
  refused: z.boolean().optional(),
  metrics: z.record(z.string(), z.number()).optional(),
  outcome: z.strictObject({
    task_success: z.boolean().optional(),
    partial_progress: z.number().min(0).max(1).optional(),
  }).optional(),
  resource_overhead: z.strictObject({
    token_usage: z.strictObject({ input_tokens: resource, output_tokens: resource, total_tokens: resource }).nullish(),
    cost_usd: resource,
  }).optional(),
}).refine(j => !j.refused || (!j.passed && !j.outcome?.task_success), 'No credit for a refusal');

export type EvalConfig<TInput, TOutput> = {
  protocol: EvalProtocol;
  inputSchema: z.ZodType<TInput>;
  run: (input: TInput) => Promise<TOutput> | TOutput;
  judge: (expected: unknown, actual: TOutput, evalCase: EvalCase) => z.input<typeof JudgmentSchema>;
};

class EvalTimeout extends Error {}

async function runWithTimeout<T>(run: () => Promise<T> | T, timeoutMs?: number): Promise<T> {
  if (timeoutMs === undefined) return run();
  const timeout = new EvalTimeout(`Eval case timed out after ${timeoutMs}ms`);
  let handle: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  try {
    const deadline = new Promise<never>((_, reject) => {
      handle = setTimeout(() => reject(timeout), timeoutMs);
    });
    const actual = await Promise.race([run(), deadline]);
    if (performance.now() - started >= timeoutMs) throw timeout;
    return actual;
  } catch (cause) {
    // A synchronous callback may have blocked the deadline timer before throwing.
    if (performance.now() - started >= timeoutMs) throw timeout;
    throw cause;
  } finally {
    clearTimeout(handle);
  }
}

type CandidateResult<T> =
  | { status: 'returned'; actual: T }
  | { status: 'missing' | 'error' | 'timeout' | 'not_run'; actual: null; error: string };

async function invokeCandidate<T>(run: () => Promise<T> | T, timeoutMs?: number): Promise<CandidateResult<T>> {
  try {
    const output = await runWithTimeout(run, timeoutMs);
    if (output === undefined) return { status: 'missing', actual: null, error: 'No output' };
    // One read of getters. The base serializer copies ordinary buffers and rejects
    // shared memory, including nested views that structuredClone would keep shared.
    const writer = new Serializer();
    writer.writeHeader();
    writer.writeValue(output);
    return { status: 'returned', actual: deserialize(writer.releaseBuffer()) as T };
  } catch (cause) {
    return {
      status: cause instanceof EvalTimeout ? 'timeout' : 'error',
      actual: null,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export class EvalJudgeError extends Error {
  constructor(
    readonly caseId: string,
    readonly actual: unknown,
    readonly completed: EvalResult[],
    cause: unknown,
  ) {
    super(`Judge failed on case ${caseId}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

// Development fixtures only. In-process callbacks cannot be isolated from local files or closures.
export async function runEvalSet<TInput, TOutput>(
  set: EvalSet,
  { run, judge, inputSchema, protocol, ...unsupported }: EvalConfig<TInput, TOutput>,
): Promise<EvalReport<TOutput>> {
  const unknown = Object.keys(unsupported);
  if (unknown.length) throw new Error(`Unknown evaluation options: ${unknown.join(', ')}`);
  const { evalSet, inputs, identity } = prepareEval(set, protocol, inputSchema, judge);
  const caseResults: Array<EvalResult<TOutput>> = [];
  const statusCounts = { correct: 0, incorrect: 0, error: 0, refused: 0, timeout: 0, missing: 0, not_run: 0 };
  for (const [index, evalCase] of evalSet.cases.entries()) {
    const started = performance.now();
    // A timed-out callback may still be writing shared state. Never dispatch a later task here.
    const result: CandidateResult<TOutput> = statusCounts.timeout
      ? { status: 'not_run', actual: null, error: 'Stopped after timeout' }
      : await invokeCandidate(() => run(structuredClone(inputs[index]) as TInput), identity.timeoutMs);
    const durationMs = result.status === 'not_run' ? 0 : performance.now() - started;

    let judged: z.output<typeof JudgmentSchema> | undefined;
    let status: EvalStatus;
    let metrics: Record<string, number>;
    try {
      if (result.status === 'returned') {
        judged = JudgmentSchema.parse(judge(evalCase.expected, structuredClone(result.actual), evalCase));
        status = judged.refused ? 'refused' : judged.passed ? 'correct' : 'incorrect';
      } else {
        status = result.status;
      }
      metrics = caseMeasures(status, judged?.metrics ?? {}, identity.metrics);
    } catch (cause) {
      throw new EvalJudgeError(evalCase.id, result.actual, caseResults, cause);
    }
    statusCounts[status] += 1;
    const passed = status === 'correct';
    const outcome: EvalOutcome = {
      task_success: status !== 'refused' && (judged?.outcome?.task_success ?? passed),
      partial_progress: status === 'refused' ? 0 : clampPartialProgress(judged?.outcome?.partial_progress, Number(passed)),
    };
    caseResults.push({
      caseId: evalCase.id,
      sourceInput: evalCase.input,
      input: inputs[index],
      expected: evalCase.expected,
      actual: result.actual,
      status,
      metrics,
      outcome,
      resource_overhead: {
        duration_ms: durationMs,
        token_usage: normalizeTokenUsage(judged?.resource_overhead?.token_usage),
        cost_usd: nonnegativeResource(judged?.resource_overhead?.cost_usd),
      },
      tags: evalCase.tags,
      passed,
      durationMs,
      error: result.status === 'returned' ? undefined : result.error,
    });
  }

  const passed = statusCounts.correct;
  const aggregateOutcome = computeAggregateOutcome(caseResults);
  return {
    evalSetName: evalSet.name,
    evalSetVersion: evalSet.version,
    module: evalSet.module,
    identity,
    timestamp: new Date().toISOString(),
    ...aggregateMeasures(caseResults, identity.metrics),
    aggregateOutcome,
    caseResults,
    summary: {
      total: caseResults.length,
      complete: statusCounts.not_run === 0,
      passed,
      failed: caseResults.length - passed - statusCounts.not_run,
      statusCounts,
      passRate: passed / caseResults.length,
      taskSuccessRate: aggregateOutcome.task_success_rate,
      partialProgressMean: aggregateOutcome.partial_progress_mean,
      resourceOverhead: {
        durationMsAvg: aggregateOutcome.resource_overhead.duration_ms_mean,
        tokenUsageAvg: aggregateOutcome.resource_overhead.token_usage_mean,
        costUsdAvg: aggregateOutcome.resource_overhead.cost_usd_mean,
      },
    },
  };
}

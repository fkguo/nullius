import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  compareWithBaseline,
  EvalJudgeError,
  loadBaseline,
  mrrAtK,
  ndcgAtK,
  recallAtK,
  runEvalSet,
  saveBaseline,
  type EvalCase,
  type EvalConfig,
  type EvalProtocol,
  type EvalReport,
  type EvalSet,
} from '../../src/eval/index.js';
import { BASELINES_DIR, readEvalSetFixture } from './evalSnapshots.js';

type DemoInput = { query: string; retrieved_ids: string[] };
type DemoExpected = { expected_evidence_ids: string[] };

function firstRank(evalCase: EvalCase, actual: string[]): number | null {
  const expected = evalCase.expected as DemoExpected;
  if (!Array.isArray(expected.expected_evidence_ids) || expected.expected_evidence_ids.length === 0) {
    return null;
  }
  let best: number | null = null;
  for (const candidateId of expected.expected_evidence_ids) {
    const idx = actual.indexOf(candidateId);
    if (idx >= 0) {
      const rank = idx + 1;
      best = best === null ? rank : Math.min(best, rank);
    }
  }
  return best;
}

async function runDemoEval(evalSet: EvalSet) {
  const relevant = evalSet.cases
    .filter(c => (c.expected as DemoExpected).expected_evidence_ids.length > 0)
    .map(c => c.id);
  return runEvalSet<DemoInput, string[]>(evalSet, {
    protocol: {
      scope: 'development',
      judgeRevision: firstRank.toString(),
      environment: 'fixture retrieval',
      budget: 'one ranked list per query',
      metrics: {
        recall_at_10: { direction: 'higher', unit: 'fraction', caseIds: relevant },
        mrr_at_10: { direction: 'higher', unit: 'reciprocal rank', caseIds: relevant },
      },
    },
    inputSchema: z.object({ query: z.string(), retrieved_ids: z.array(z.string()) }),
    run: async input => input.retrieved_ids,
    judge: (_expected, actual, evalCase) => {
      const expected = evalCase.expected as DemoExpected;
      const rank = firstRank(evalCase, actual);
      const expectedEmpty =
        Array.isArray(expected.expected_evidence_ids) && expected.expected_evidence_ids.length === 0;
      const passed = expectedEmpty ? actual.length === 0 : rank !== null && rank <= 10;
      const partialProgress = expectedEmpty
        ? (actual.length === 0 ? 1 : 0)
        : (rank === null ? 0 : Math.max(0, Math.min(1, 1 / rank)));
      const tokenUsage = {
        input_tokens: String((evalCase.input as DemoInput).query ?? '').trim().split(/\s+/).filter(Boolean).length,
        output_tokens: actual.length,
        total_tokens: String((evalCase.input as DemoInput).query ?? '').trim().split(/\s+/).filter(Boolean).length
          + actual.length,
      };
      return {
        passed,
        metrics: {
          recall_at_10: rank !== null && rank <= 10 ? 1 : 0,
          mrr_at_10: rank !== null && rank <= 10 ? 1 / rank : 0,
        },
        outcome: {
          task_success: passed,
          partial_progress: partialProgress,
        },
        resource_overhead: {
          token_usage: tokenUsage,
          cost_usd: null,
        },
      };
    },
  });
}

describe('eval framework: demo retrieval eval set', () => {
  const evalSet = readEvalSetFixture('demo_retrieval_eval.json');

  it('loads and validates demo eval set against EvalSetSchema', () => {
    expect(evalSet.name).toBe('demo_retrieval');
    expect(evalSet.module).toBe('SEM-00');
    expect(evalSet.cases.length).toBeGreaterThanOrEqual(10);
  });

  it('runs demo eval set through runner and produces EvalReport', async () => {
    const report = await runDemoEval(evalSet);
    expect(report.evalSetName).toBe(evalSet.name);
    expect(report.module).toBe(evalSet.module);
    expect(report.evalSetVersion).toBe(evalSet.version);
    expect(report.summary.total).toBe(evalSet.cases.length);
    expect(report.caseResults).toHaveLength(evalSet.cases.length);
    expect(report.summary.taskSuccessRate).toBeCloseTo(report.summary.passRate, 6);
    expect(report.summary.partialProgressMean).toBeGreaterThanOrEqual(0);
    expect(report.summary.partialProgressMean).toBeLessThanOrEqual(1);
    expect(report.summary.resourceOverhead.durationMsAvg).toBeGreaterThanOrEqual(0);
    expect(report.summary.resourceOverhead.tokenUsageAvg?.total_tokens ?? 0).toBeGreaterThan(0);
  });

  it('computes nDCG@k for ranked binary relevance lists', () => {
    expect(ndcgAtK([1, 0, 0], 10)).toBeCloseTo(1, 6);
    expect(ndcgAtK([0, 1, 0], 10)).toBeCloseTo(1 / Math.log2(3), 6);
  });

  it('computes aggregate metrics (recall@10, MRR@10)', async () => {
    const report = await runDemoEval(evalSet);
    const ranks = evalSet.cases
      .filter(c => (c.expected as DemoExpected).expected_evidence_ids.length > 0)
      .map(c => firstRank(c, (c.input as DemoInput).retrieved_ids));
    expect(report.conditionalMetrics.recall_at_10).toMatchObject({ applicable: 8, observed: 8 });
    expect(report.aggregateMetrics.recall_at_10).toEqual(recallAtK(ranks, 10));
    expect(report.aggregateMetrics.mrr_at_10).toEqual(mrrAtK(ranks, 10));
    expect(report.aggregateMetrics.recall_at_10).toBeCloseTo(0.75, 6);
    expect(report.aggregateMetrics.mrr_at_10).toBeCloseTo(0.4947916667, 6);
    expect(report.aggregateOutcome.task_success_rate).toBeCloseTo(report.summary.taskSuccessRate, 6);
    expect(report.aggregateOutcome.partial_progress_mean).toBeCloseTo(report.summary.partialProgressMean, 6);
    expect(report.aggregateOutcome.resource_overhead.duration_ms_mean).toBeGreaterThanOrEqual(0);
  });

  it('saves and loads baseline', async () => {
    const report = await runDemoEval(evalSet);
    const baselineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hep-eval-baseline-'));
    try {
      saveBaseline(report, baselineDir);
      const baseline = loadBaseline(evalSet.name, baselineDir);
      expect(baseline).toBeTruthy();
      expect(baseline?.evalSetName).toBe(evalSet.name);
      expect(baseline?.evalSetVersion).toBe(evalSet.version);
      expect(baseline?.metrics.recall_at_10).toBeCloseTo(0.75, 6);
      expect(baseline?.aggregateOutcome?.task_success_rate ?? 0).toBeGreaterThan(0);
    } finally {
      fs.rmSync(baselineDir, { recursive: true, force: true });
    }
  });

  it('compares with baseline and detects delta', async () => {
    const report = await runDemoEval(evalSet);
    const baselineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hep-eval-baseline-'));
    try {
      saveBaseline(report, baselineDir);
      const baseline = loadBaseline(evalSet.name, baselineDir);
      const same = compareWithBaseline(report, baseline);
      expect(same.isFirstRun).toBe(false);
      expect(same.deltas.recall_at_10?.delta ?? NaN).toBeCloseTo(0, 9);
      expect(same.deltas.mrr_at_10?.delta ?? NaN).toBeCloseTo(0, 9);
      expect(same.deltas.mrr_at_10).toMatchObject({ change: 'unchanged', improved: false });
      expect(same.aggregateOutcomeDeltas?.task_success_rate.delta ?? NaN).toBeCloseTo(0, 9);
      expect(same.aggregateOutcomeDeltas?.partial_progress_mean.delta ?? NaN).toBeCloseTo(0, 9);
      expect(same.aggregateOutcomeDeltas?.duration_ms_mean.delta ?? NaN).toBeCloseTo(0, 9);

      const regressedReport = {
        ...report,
        aggregateMetrics: {
          ...report.aggregateMetrics,
          recall_at_10: report.aggregateMetrics.recall_at_10! - 0.125,
        },
        aggregateOutcome: {
          ...report.aggregateOutcome,
          resource_overhead: {
            ...report.aggregateOutcome.resource_overhead,
            duration_ms_mean: report.aggregateOutcome.resource_overhead.duration_ms_mean + 10,
          },
        },
      };
      const regression = compareWithBaseline(regressedReport, baseline);
      expect(regression.deltas.recall_at_10?.delta ?? 0).toBeLessThan(0);
      expect(regression.deltas.recall_at_10?.improved).toBe(false);
      expect(regression.aggregateOutcomeDeltas?.duration_ms_mean.delta ?? 0).toBeGreaterThan(0);
      expect(regression.aggregateOutcomeDeltas?.duration_ms_mean.improved).toBe(false);

      const faster = compareWithBaseline(report, {
        ...baseline!, aggregateOutcome: regressedReport.aggregateOutcome,
      });
      expect(faster.aggregateOutcomeDeltas?.duration_ms_mean.delta ?? 0).toBeLessThan(0);
      expect(faster.aggregateOutcomeDeltas?.duration_ms_mean.improved).toBe(true);

      const firstRun = compareWithBaseline(report, null);
      expect(firstRun.isFirstRun).toBe(true);
    } finally {
      fs.rmSync(baselineDir, { recursive: true, force: true });
    }
  });
});

function pair(): EvalSet {
  return {
    name: 'arithmetic', version: 1, module: 'demo', description: 'Two development tasks',
    cases: [1, 2].map(n => ({
      id: String(n), input: { payload: { n } }, expected: { answer: n + 1 }, tags: [],
    })),
  };
}

type Input = { payload: { n: number } };
type Output = number | 'decline' | undefined;
type Config = EvalConfig<Input, Output>;
const protocol: EvalProtocol = {
  scope: 'development',
  judgeRevision: 'exact increment',
  environment: 'local synthetic',
  budget: 'one call',
  metrics: { distance: { direction: 'lower', unit: 'steps' } },
};

const correct: Config['run'] = input => input.payload.n + 1;
const fixtureConfig: Config = {
  protocol,
  inputSchema: z.object({ payload: z.object({ n: z.number() }) }),
  run: correct,
  judge: (expected, actual) => {
    const target = (expected as { answer: number }).answer;
    if (typeof actual !== 'number') return { passed: false, refused: true };
    return {
      passed: target === actual,
      metrics: { distance: Math.abs(target - actual) },
      resource_overhead: { token_usage: { total_tokens: 8 }, cost_usd: 0.5 },
    };
  },
};

function reference(report: EvalReport) {
  return {
    ...report,
    metrics: report.aggregateMetrics,
  };
}

describe('development evaluation protocol', () => {
  it('passes one detached allowlisted input without exposing the judge, answers or file hints', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hep-eval-label-'));
    try {
      const hint = path.join(dir, '.synthetic');
      fs.writeFileSync(hint, '2');
      const set = pair();
      set.cases[0].metadata = { hint, review: 'answer = 2', nextResult: 3 };
      set.cases[0].input = { payload: { n: 1, hint, review: 2 }, expected: { answer: 2 } };
      const original = structuredClone(set);
      const clean = await runEvalSet(set, fixtureConfig);
      const seen: unknown[] = [];
      const dirty = await runEvalSet(set, {
        ...fixtureConfig,
        run: function (this: unknown, input: Input) {
          seen.push([this, arguments.length, structuredClone(input)]);
          input.payload.n = -1;
          const leaked = arguments[1] as EvalCase | undefined;
          if (leaked?.metadata?.hint) return Number(fs.readFileSync(String(leaked.metadata.hint)));
          if (leaked) (leaked.expected as { answer: number }).answer = -1;
          return -1;
        },
      });
      expect(seen).toEqual([1, 2].map(n => [undefined, 1, { payload: { n } }]));
      expect(dirty.aggregateMetrics.accuracy).toBe(0);
      expect(dirty.summary.statusCounts.incorrect).toBe(2);
      expect(clean.aggregateMetrics.accuracy).toBe(1);
      expect(dirty.identity.casesSha256).toEqual(clean.identity.casesSha256);
      expect(dirty.caseResults.map(r => r.expected)).toEqual(original.cases.map(c => c.expected));
      expect(set).toEqual(original);
      expect(Object.isFrozen(dirty.caseResults[0].expected)).toBe(true);
      const leak = await runEvalSet(set, {
        ...fixtureConfig,
        run: function () { return arguments[1]?.expected.answer ?? -1; },
      });
      expect(leak.aggregateMetrics.accuracy).toBe(0);
      // A caller already holding a file path can read it. Reject blind use before invocation.
      const readKnownPath = vi.fn(() => Number(fs.readFileSync(hint)));
      await expect(runEvalSet(set, {
        ...fixtureConfig,
        run: readKnownPath,
        protocol: { ...protocol, scope: 'blind' as 'development' },
      })).rejects.toThrow(/development/);
      expect(readKnownPath).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fixes the complete task list and judge snapshot before the first call', async () => {
    const set = pair();
    const report = await runEvalSet(set, {
      ...fixtureConfig,
      run: input => {
        if (input.payload.n === 1) {
          set.cases[1].expected = { answer: -1 };
          set.cases.length = 1;
        }
        return input.payload.n === 2 ? -1 : 2;
      },
    });
    expect(report.caseResults.map(r => r.expected)).toEqual([{ answer: 2 }, { answer: 3 }]);
    expect(report.aggregateMetrics.accuracy).toBe(0.5);
    expect(report.summary.statusCounts.incorrect).toBe(1);
    const repeated = pair();
    repeated.cases[1].id = repeated.cases[0].id;
    const run = vi.fn(correct);
    await expect(runEvalSet(repeated, { ...fixtureConfig, run })).rejects.toThrow(/Duplicate/);
    await expect(runEvalSet(pair(), {
      ...fixtureConfig, run,
      protocol: { ...protocol, metrics: { score: { unit: 'points', direction: 'higher', caseIds: ['3'] } } },
    })).rejects.toThrow(/caseIds/);
    const undeclared = { ...fixtureConfig, run, aggregate: () => ({ accuracy: 1 }) };
    await expect(runEvalSet(pair(), undeclared)).rejects.toThrow('Unknown evaluation options: aggregate');
    expect(run).not.toHaveBeenCalled();
  });

  it('records the exact value seen by the judge even with a changing getter', async () => {
    let reads = 0;
    const report = await runEvalSet(pair(), {
      protocol, inputSchema: fixtureConfig.inputSchema,
      run: () => ({ get answer() { return ++reads; } }),
      judge: (expected, actual) => ({ passed: (expected as { answer: number }).answer === actual.answer }),
    });
    expect(reads).toBe(2);
    expect(report.caseResults.map(r => r.actual)).toEqual([{ answer: 1 }, { answer: 2 }]);
    expect(report.summary.statusCounts.incorrect).toBe(2);
  });

  it('reports complete denominators and directional changes under exceptions', async () => {
    const clean = await runEvalSet(pair(), fixtureConfig);
    const error = await runEvalSet(pair(), {
      ...fixtureConfig,
      run: input => {
        if (input.payload.n === 2) throw new Error('Eval case timed out after a simulated error');
        return correct(input);
      },
    });
    expect(error.summary).toMatchObject({
      total: 2, passed: 1, failed: 1, passRate: 0.5, taskSuccessRate: 0.5,
      statusCounts: { correct: 1, error: 1, timeout: 0 },
      resourceOverhead: { tokenUsageAvg: null, costUsdAvg: null },
    });
    expect(error.aggregateMetrics).toMatchObject({ accuracy: 0.5, runtime_error: 0.5, distance: null });
    expect(error.conditionalMetrics.accuracy).toEqual({ applicable: 2, observed: 1, missing: 1, mean: 1 });
    const worse = compareWithBaseline(error, reference(clean));
    expect(worse.deltas.accuracy).toMatchObject({ change: 'regressed', delta: -0.5, improved: false });
    expect(worse.deltas.runtime_error).toMatchObject({ change: 'regressed', delta: 0.5, improved: false });
    expect(worse.deltas.distance).toMatchObject({ change: 'unavailable', delta: null, improved: null });
    expect(worse.aggregateOutcomeDeltas?.cost_usd_mean.change).toBe('unavailable');
    expect(worse.aggregateOutcomeDeltas?.token_usage_mean.total_tokens.change).toBe('unavailable');
    const better = compareWithBaseline(clean, reference(error));
    expect(better.deltas.runtime_error).toMatchObject({ change: 'improved', delta: -0.5, improved: true });
    expect(better.deltas.distance).toMatchObject({ baseline: null, improved: null });
    const same = compareWithBaseline(clean, reference(clean));
    expect(same.deltas.runtime_error).toMatchObject({ change: 'unchanged', improved: false });
    expect(same.deltas.accuracy).toMatchObject({ change: 'unchanged', improved: false });
  });

  it('separates wrong answers, refusals, missing output and timeouts from missing measurements', async () => {
    for (const [status, output] of [
      ['incorrect', -1], ['refused', 'decline'], ['missing', undefined],
    ] as const) {
      const result = await runEvalSet(pair(), { ...fixtureConfig, run: () => output });
      expect(result.summary.statusCounts[status]).toBe(2);
      expect(result.aggregateMetrics.accuracy).toBe(0);
      expect(result.summary.taskSuccessRate).toBe(0);
      expect(result.conditionalMetrics.accuracy.mean).toBe(status === 'incorrect' ? 0 : null);
      if (status === 'refused') expect(result.aggregateMetrics.refusal).toBe(1);
    }
    const one = pair();
    one.cases.length = 1;
    const timed = await runEvalSet(one, {
      ...fixtureConfig, protocol: { ...protocol, timeoutMs: 5 }, run: () => new Promise<never>(() => {}),
    });
    expect(timed.summary.statusCounts.timeout).toBe(1);
    expect(timed.aggregateMetrics).toMatchObject({ timeout: 1, runtime_error: 0, accuracy: 0 });
    expect(timed.conditionalMetrics.accuracy.observed).toBe(0);
    const partial = await runEvalSet(pair(), {
      ...fixtureConfig,
      judge: (_expected, actual) => ({ passed: true, metrics: actual === 2 ? { distance: 3 } : undefined }),
    });
    expect(partial.aggregateMetrics.distance).toBeNull();
    expect(partial.conditionalMetrics.distance).toEqual({ applicable: 2, observed: 1, missing: 1, mean: 3 });
    const absent = await runEvalSet(pair(), { ...fixtureConfig, judge: () => ({ passed: true }) });
    expect(absent.conditionalMetrics.distance).toEqual({ applicable: 2, observed: 0, missing: 2, mean: null });
    expect(compareWithBaseline(absent, reference(absent)).deltas.distance)
      .toMatchObject({ change: 'unavailable', improved: null });
    await expect(runEvalSet(pair(), {
      ...fixtureConfig, judge: () => ({ passed: false, metrics: { runtime_error: 0 } }),
    })).rejects.toThrow(/reserved/);
  });

  it('distinguishes key order and signed zeros in source and projected values', async () => {
    const score = (input: unknown, inputSchema: z.ZodType = z.json()) => runEvalSet({
      ...pair(), cases: [{ id: 'first', input, expected: true, tags: [] }],
    }, {
      protocol, inputSchema,
      run: value => typeof value === 'number' ? Object.is(value, 0) : Object.keys(value as object)[0] === 'a',
      judge: (expected, actual) => ({ passed: expected === actual }),
    });
    const ab = { a: 0, b: 0 };
    const ba = { b: 0, a: 0 };
    const direct = await score(ab);
    const ordered = await score(ba);
    const reordered = await score(ab, z.object({ b: z.number(), a: z.number() }));
    const negative = await score(-0);
    const positive = await score(0);
    for (const [a, b] of [[ordered, direct], [reordered, direct], [negative, positive]]) {
      expect(a.aggregateMetrics.accuracy).toBe(0);
      expect(b.aggregateMetrics.accuracy).toBe(1);
      expect(() => compareWithBaseline(b, reference(a))).toThrow('casesSha256');
    }
    expect(negative.identity.casesSha256).not.toBe((await score('-0')).identity.casesSha256);
    expect(compareWithBaseline(await score(ba), reference(ordered)).deltas.accuracy.change).toBe('unchanged');
    const transformed = await score({ b: 3, a: 1 }, z.object({ a: z.number().transform(n => n + 1) }));
    expect(transformed.caseResults[0]).toMatchObject({ sourceInput: { b: 3, a: 1 } });
    expect(transformed.caseResults[0].input).toEqual({ a: 2 });
  });

  it('retains candidate outputs when the judge fails and validates the independent task criterion', async () => {
    let ready = false;
    const judge: Config['judge'] = (_, actual) => {
      if (!ready && actual === 3) throw new Error('unavailable');
      return { passed: true };
    };
    const broken = runEvalSet(pair(), { ...fixtureConfig, judge });
    await expect(broken).rejects.toBeInstanceOf(EvalJudgeError);
    await expect(broken).rejects.toMatchObject({
      caseId: '2', actual: 3, completed: [{ caseId: '1', actual: 2, status: 'correct' }],
      cause: { message: 'unavailable' },
    });
    ready = true;
    const recovered = await runEvalSet(pair(), { ...fixtureConfig, judge });
    expect(recovered.summary.passed).toBe(2);
    const distinct = await runEvalSet(pair(), {
      ...fixtureConfig,
      protocol: { ...protocol, judgeRevision: 'exact answer and separate completion criterion' },
      judge: () => ({ passed: false, outcome: { task_success: true } }),
    });
    expect(distinct.aggregateMetrics.accuracy).toBe(0);
    expect(distinct.summary.taskSuccessRate).toBe(1);
    for (const invalid of [
      { passed: false, outcome: { task_success: 'false' } },
      { passed: true, refused: true }, { passed: 'yes' }, { passed: false, outcome: [] },
    ]) {
      await expect(runEvalSet(pair(), {
        ...fixtureConfig, judge: () => invalid as ReturnType<Config['judge']>,
      })).rejects.toBeInstanceOf(EvalJudgeError);
    }
    const run = vi.fn(correct);
    await expect(runEvalSet(pair(), {
      ...fixtureConfig, run,
      protocol: { ...protocol, metrics: {
        loss: { unit: 'fraction', direction: 'lower' },
        ' loss': { unit: 'fraction', direction: 'higher' },
      } },
    })).rejects.toThrow(/whitespace/);
    expect(run).not.toHaveBeenCalled();
  });

  it('never compares negative costs or invalid token counts as improvements', async () => {
    const score = (n: number) => runEvalSet(pair(), {
      ...fixtureConfig, run: () => n,
      judge: (_, actual) => ({
        passed: true,
        resource_overhead: { cost_usd: Number(actual), token_usage: { total_tokens: Number(actual) } },
      }),
    });
    const base = reference(await score(1));
    const invalid = compareWithBaseline(await score(-1), base).aggregateOutcomeDeltas!;
    expect(invalid.cost_usd_mean).toMatchObject({ current: null, improved: null, change: 'unavailable' });
    expect(invalid.token_usage_mean.total_tokens).toMatchObject({ current: null, improved: null });
    const fractional = compareWithBaseline(await score(0.5), base).aggregateOutcomeDeltas!;
    expect(fractional.token_usage_mean.total_tokens.change).toBe('unavailable');
    expect(fractional.cost_usd_mean.change).toBe('improved');
    expect(compareWithBaseline(await score(0), base).aggregateOutcomeDeltas?.token_usage_mean.total_tokens.change)
      .toBe('improved');
    const invalidBase = { ...base, aggregateOutcome: {
      ...base.aggregateOutcome, resource_overhead: { ...base.aggregateOutcome.resource_overhead, cost_usd_mean: -1 },
    } };
    expect(compareWithBaseline(await score(1), invalidBase).aggregateOutcomeDeltas?.cost_usd_mean.change)
      .toBe('unavailable');
  });

  it('copies normal buffers and rejects nested shared memory before judgment', async () => {
    for (const buffer of [new ArrayBuffer(1), new SharedArrayBuffer(1)]) {
      const view = new Uint8Array(buffer);
      view[0] = 1;
      const judge = vi.fn(() => ({ passed: true }));
      const result = await runEvalSet(pair(), {
        protocol, inputSchema: fixtureConfig.inputSchema, run: () => ({ view }), judge,
      });
      view[0] = 0;
      if (buffer instanceof SharedArrayBuffer) {
        expect(judge).not.toHaveBeenCalled();
        expect(result.caseResults[0]).toMatchObject({ status: 'error', actual: null });
        expect(result.caseResults[0].error).toMatch(/SharedArrayBuffer/);
      } else {
        expect(judge).toHaveBeenCalledTimes(2);
        expect(result.caseResults[0].actual?.view[0]).toBe(1);
      }
    }
  });

  it('stops dispatch after a timeout and excludes incomplete comparisons in both directions', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const run = vi.fn(async (input: Input) => {
      if (input.payload.n === 1) await wait;
      else release();
      return 2;
    });
    const options = { ...fixtureConfig, protocol: { ...protocol, timeoutMs: 20 } };
    const stopped = await runEvalSet(pair(), { ...options, run });
    release();
    expect(run).toHaveBeenCalledTimes(1);
    expect(stopped.caseResults.map(r => r.status)).toEqual(['timeout', 'not_run']);
    expect(stopped.summary).toMatchObject({ total: 2, complete: false, failed: 1, passed: 0 });
    const complete = await runEvalSet(pair(), options);
    expect(() => compareWithBaseline(stopped, reference(complete))).toThrow('Incomplete evaluation');
    expect(() => compareWithBaseline(complete, reference(stopped))).toThrow('Incomplete evaluation');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hep-eval-stopped-'));
    try {
      expect(() => saveBaseline(stopped, dir)).toThrow('Incomplete evaluation');
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the same deadline for late returns and late exceptions', async () => {
    let now = 0;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      for (const lateThrow of [true, false]) {
        const report = await runEvalSet(pair(), {
          ...fixtureConfig, protocol: { ...protocol, timeoutMs: 5 },
          run: () => {
            now += 10;
            if (lateThrow) throw new Error('late');
            return 2;
          },
        });
        expect(report.caseResults[0].status).toBe('timeout');
      }
    } finally {
      timer.mockRestore();
    }
  });

  it('rejects every incompatible comparison and never refreshes existing baselines', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hep-eval-protocol-'));
    try {
      const set = pair();
      const report = await runEvalSet(set, fixtureConfig);
      saveBaseline(report, dir);
      const original = fs.readFileSync(path.join(dir, 'arithmetic.baseline.json'));
      const saved = loadBaseline(set.name, dir);
      const changedCases = pair();
      changedCases.cases[1].expected = { answer: 9 };
      const changedInput = pair();
      changedInput.cases[0].input = { payload: { n: 10 } };
      for (const [field, changedSet, override] of [
        ['module', { ...set, module: 'other' }, {}],
        ['evalSetVersion', { ...set, version: 2 }, {}],
        ['casesSha256', changedCases, {}],
        ['casesSha256', changedInput, {}],
        ['judgeSha256', set, { judge: () => ({ passed: true }) }],
        ['judgeRevision', set, { protocol: { ...protocol, judgeRevision: 'different rubric' } }],
        ['environment', set, { protocol: { ...protocol, environment: 'remote' } }],
        ['budget', set, { protocol: { ...protocol, budget: 'two attempts' } }],
        ['timeoutMs', set, { protocol: { ...protocol, timeoutMs: 100 } }],
        ['metrics', set, { protocol: { ...protocol, metrics: { distance: { direction: 'higher', unit: 'steps' } } } }],
        ['metrics', set, { protocol: { ...protocol, metrics: { distance: { direction: 'lower', unit: 'ticks' } } } }],
      ] as const) {
        const changed = await runEvalSet(changedSet, { ...fixtureConfig, ...override });
        expect(() => compareWithBaseline(changed, saved)).toThrow(field);
      }
      for (const field of ['runtime', 'scoring']) {
        const mismatched = { ...saved!, identity: { ...report.identity, [field]: 'changed' } };
        expect(() => compareWithBaseline(report, mismatched)).toThrow(field);
      }
      const renamed = await runEvalSet({ ...set, name: 'changed title' }, fixtureConfig);
      expect(compareWithBaseline(renamed, saved).deltas.accuracy.change).toBe('unchanged');
      const wrong = await runEvalSet(set, { ...fixtureConfig, run: () => -1 });
      expect(compareWithBaseline(wrong, saved).deltas.distance.change).toBe('regressed');
      expect(() => saveBaseline(wrong, dir)).toThrow(/EEXIST/);
      expect(fs.readdirSync(dir)).toEqual(['arithmetic.baseline.json']);
      expect(fs.readFileSync(path.join(dir, 'arithmetic.baseline.json'))).toEqual(original);
      const historical = loadBaseline('retrieval_demo', BASELINES_DIR);
      expect(historical?.metrics.recall_at_10).toBe(0.75);
      expect(() => compareWithBaseline(report, historical)).toThrow('missing evaluation identity');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('links live regression commands separately from the retired proof without an update command', () => {
  const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const note = read('./RESEARCH_QUALITY_PROOF.md');
  expect(note).toContain('3d0aec07');
  expect(note).toContain('810d5fb6');
  const commands = note.split('```sh')[1].split('```')[0];
  expect(commands).not.toContain('evalResearchQualityProofHarness');
  for (const test of ['evalFramework', 'evalDataset', 'evalSem11KeyEquationImportance']) {
    expect(commands).toContain(`tests/eval/${test}.test.ts`);
    expect(fs.existsSync(new URL(`./${test}.test.ts`, import.meta.url))).toBe(true);
  }
  const { scripts } = JSON.parse(read('../../package.json'));
  expect(scripts['test:eval']).toContain('vitest run tests/eval');
  expect(scripts['test:eval:update']).toBeUndefined();
});

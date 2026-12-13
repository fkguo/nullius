import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fsyncParentDirectoryDurable, writeJsonAtomicDurable } from '@nullius/shared';

import type { EvalReport } from './runner.js';
import type { EvalIdentity, MetricDefinition } from './protocol.js';
import { nonnegativeResource, type EvalAggregateOutcome } from './outcome.js';

export type BaselineRecord = {
  evalSetName: string;
  module: string;
  timestamp: string;
  metrics: EvalReport['aggregateMetrics'];
  aggregateOutcome?: EvalAggregateOutcome;
  evalSetVersion: number;
  // Historical records without the protocol are readable, but ineligible for comparison.
  identity?: EvalIdentity;
};

function baselinePath(evalSetName: string, baselineDir: string): string {
  const stem = evalSetName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return path.join(baselineDir, `${stem}.baseline.json`);
}

function requireComplete(metrics: EvalReport['aggregateMetrics']) {
  if (metrics.not_run !== 0) throw new Error('Incomplete evaluation: some tasks were never started');
}

export function saveBaseline(report: EvalReport, baselineDir: string): void {
  requireComplete(report.aggregateMetrics);
  const record: BaselineRecord = {
    evalSetName: report.evalSetName,
    module: report.module,
    timestamp: report.timestamp,
    metrics: report.aggregateMetrics,
    aggregateOutcome: report.aggregateOutcome,
    evalSetVersion: report.evalSetVersion,
    identity: report.identity,
  };
  // Publish a complete file only if the destination is unused, including under concurrent saves.
  const file = baselinePath(report.evalSetName, baselineDir);
  const staged = `${file}.${randomUUID()}`;
  writeJsonAtomicDurable(staged, record);
  try {
    fs.linkSync(staged, file);
  } finally {
    fs.unlinkSync(staged);
    fsyncParentDirectoryDurable(file);
  }
}

export function loadBaseline(evalSetName: string, baselineDir: string): BaselineRecord | null {
  const filePath = baselinePath(evalSetName, baselineDir);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as BaselineRecord;
}

function requireMatch(report: EvalReport, baseline: BaselineRecord) {
  const differences: string[] = [];
  if (baseline.module !== report.module) differences.push('module');
  if (baseline.evalSetVersion !== report.evalSetVersion) differences.push('evalSetVersion');
  if (!baseline.identity || !report.identity) {
    differences.push('missing evaluation identity');
  } else {
    const fields = new Set([...Object.keys(report.identity), ...Object.keys(baseline.identity)]);
    for (const key of fields) {
      const field = key as keyof EvalIdentity;
      if (!isDeepStrictEqual(baseline.identity[field], report.identity[field])) differences.push(key);
    }
  }
  if (differences.length) throw new Error(`Incompatible baseline: ${differences.join(', ')}`);
}

type Direction = MetricDefinition['direction'];
type Change = 'improved' | 'regressed' | 'unchanged' | 'unavailable' | 'descriptive';

function compareMeasure(
  previous: number | null | undefined,
  observed: number | null | undefined,
  direction: Direction,
) {
  const baseline = Number.isFinite(previous) ? Number(previous) : null;
  const current = Number.isFinite(observed) ? Number(observed) : null;
  const delta = baseline === null || current === null ? null : current - baseline;
  let change: Change;
  if (delta === null) change = 'unavailable';
  else if (delta === 0) change = 'unchanged';
  else if (direction === 'descriptive') change = 'descriptive';
  else change = (direction === 'higher' ? delta > 0 : delta < 0) ? 'improved' : 'regressed';
  const improved = change === 'unavailable' || change === 'descriptive' ? null : change === 'improved';
  return { baseline, current, delta, improved, change };
}

export function compareWithBaseline(report: EvalReport, baseline: BaselineRecord | null) {
  requireComplete(report.aggregateMetrics);
  const deltas: Record<string, ReturnType<typeof compareMeasure>> = {};
  if (baseline === null) return { deltas, aggregateOutcomeDeltas: null, isFirstRun: true };
  requireMatch(report, baseline);
  requireComplete(baseline.metrics);
  for (const [name, rule] of Object.entries(report.identity.metrics)) {
    deltas[name] = compareMeasure(baseline.metrics[name], report.aggregateMetrics[name], rule.direction);
  }
  const previous = baseline.aggregateOutcome;
  const current = report.aggregateOutcome;
  const before = previous?.resource_overhead;
  const after = current.resource_overhead;
  const resource = (prior: unknown, value: unknown) =>
    compareMeasure(nonnegativeResource(prior), nonnegativeResource(value), 'lower');
  const tokens = (key: 'input_tokens' | 'output_tokens' | 'total_tokens') =>
    resource(before?.token_usage_mean?.[key], after.token_usage_mean?.[key]);
  return {
    deltas,
    aggregateOutcomeDeltas: {
      task_success_rate: compareMeasure(previous?.task_success_rate, current.task_success_rate, 'higher'),
      partial_progress_mean: compareMeasure(previous?.partial_progress_mean, current.partial_progress_mean, 'higher'),
      duration_ms_mean: resource(before?.duration_ms_mean, after.duration_ms_mean),
      cost_usd_mean: resource(before?.cost_usd_mean, after.cost_usd_mean),
      token_usage_mean: {
        input_tokens: tokens('input_tokens'),
        output_tokens: tokens('output_tokens'),
        total_tokens: tokens('total_tokens'),
      },
    },
    isFirstRun: false,
  };
}

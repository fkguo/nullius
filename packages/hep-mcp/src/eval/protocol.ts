import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EvalSetSchema, type EvalSet } from './schema.js';

// Trimming record keys could silently replace an earlier metric and reverse its direction.
const text = z.string().min(1).refine(value => value.trim() === value, 'Unexpected outer whitespace');
const MetricSchema = z.strictObject({
  direction: z.enum(['higher', 'lower', 'descriptive']),
  unit: text,
  caseIds: z.array(text).min(1).optional(),
});

const ProtocolSchema = z.strictObject({
  scope: z.literal('development'),
  judgeRevision: text,
  environment: text,
  budget: text,
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  metrics: z.record(text, MetricSchema).default({}),
});
export type EvalProtocol = z.input<typeof ProtocolSchema>;
export type MetricDefinition = z.infer<typeof MetricSchema>;

const rate = (direction: 'higher' | 'lower'): MetricDefinition => ({ direction, unit: 'fraction' });
const builtins = {
  accuracy: rate('higher'),
  runtime_error: rate('lower'),
  timeout: rate('lower'),
  refusal: rate('lower'),
  missing: rate('lower'),
  not_run: rate('lower'),
};

export type EvalIdentity = z.output<typeof ProtocolSchema> & {
  runtime: string;
  casesSha256: string;
  judgeSha256: string;
  scoring: string;
};

function digest(value: unknown): string {
  // Preserve observable key order and signed zero. Escape every string value to keep
  // the negative-zero marker distinct from a literal string in the JSON fixture.
  const encoded = JSON.stringify(value, (_key, item) => {
    if (typeof item === 'string') return `:${item}`;
    return Object.is(item, -0) ? '-0' : item;
  });
  return createHash('sha256').update(encoded).digest('hex');
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

// Register every task, projected input and applicable measure before invoking the first candidate.
export function prepareEval<T>(
  set: EvalSet,
  protocol: EvalProtocol,
  inputSchema: z.ZodType<T>,
  judge: (...args: never[]) => unknown,
) {
  const parsed = ProtocolSchema.parse(protocol);
  // Only plain fixture data can enter the judge's immutable snapshot.
  const evalSet = freeze(EvalSetSchema.parse(z.json().parse(set)));
  const ids = new Set(evalSet.cases.map(c => c.id));
  if (ids.size !== evalSet.cases.length) throw new Error('Duplicate evaluation case id');
  for (const [name, metric] of Object.entries(parsed.metrics)) {
    if (name in builtins) throw new Error(`Reserved evaluation metric: ${name}`);
    const subset = metric.caseIds;
    if (subset && (new Set(subset).size !== subset.length || subset.some(id => !ids.has(id)))) {
      throw new Error(`Invalid caseIds for metric: ${name}`);
    }
  }
  const inputs = freeze(evalSet.cases.map(c => z.json().parse(inputSchema.parse(c.input))));
  const identity: EvalIdentity = freeze({
    ...parsed,
    metrics: { ...builtins, ...parsed.metrics },
    runtime: `${process.version} ${process.platform} ${process.arch}`,
    casesSha256: digest({ cases: evalSet.cases, inputs }),
    // The explicit revision also covers rubric dependencies and captured parameter values.
    judgeSha256: digest([parsed.judgeRevision, Function.prototype.toString.call(judge)]),
    scoring: 'binary credit per registered task, complete dispatch and valid judgments required, ' +
      'complete observations per declared metric, nonnegative resources, input and output copy time included',
  });
  return { evalSet, inputs, identity };
}

export type EvalStatus = 'correct' | 'incorrect' | 'error' | 'refused' | 'timeout' | 'missing' | 'not_run';

type Observation = {
  caseId: string;
  status: EvalStatus;
  metrics: Record<string, number>;
};

export function aggregateMeasures(results: Observation[], definitions: EvalIdentity['metrics']) {
  const aggregateMetrics: Record<string, number | null> = {};
  const conditionalMetrics: Record<string, {
    applicable: number;
    observed: number;
    missing: number;
    mean: number | null;
  }> = {};
  for (const [name, { caseIds }] of Object.entries(definitions)) {
    const applicable = caseIds ? results.filter(r => caseIds.includes(r.caseId)) : results;
    const values = applicable.map(r => r.metrics[name]).filter(Number.isFinite);
    const observed = name === 'accuracy'
      ? applicable.filter(r => r.status === 'correct' || r.status === 'incorrect').length
      : values.length;
    const total = values.reduce((sum, value) => sum + value, 0);
    conditionalMetrics[name] = {
      applicable: applicable.length,
      observed,
      missing: applicable.length - observed,
      mean: observed ? total / observed : null,
    };
    // A failure earns no credit on binary accuracy. Unknown custom measurements stay unknown.
    aggregateMetrics[name] = values.length === applicable.length ? total / applicable.length : null;
  }
  return { aggregateMetrics, conditionalMetrics };
}

export function caseMeasures(
  status: EvalStatus,
  supplied: Record<string, number>,
  definitions: EvalIdentity['metrics'],
): Record<string, number> {
  const metrics: Record<string, number> = {
    accuracy: Number(status === 'correct'),
    runtime_error: Number(status === 'error'),
    timeout: Number(status === 'timeout'),
    refusal: Number(status === 'refused'),
    missing: Number(status === 'missing'),
    not_run: Number(status === 'not_run'),
  };
  for (const [name, value] of Object.entries(supplied)) {
    if (!Object.hasOwn(definitions, name) || name in builtins) {
      throw new Error(`Undeclared or reserved evaluation metric: ${name}`);
    }
    if (Number.isFinite(value)) metrics[name] = value;
  }
  return metrics;
}

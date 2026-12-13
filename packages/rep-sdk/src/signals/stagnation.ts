import type { ResearchSignal } from '../model/research-signal.js';
import { METHOD_PLATEAU_THRESHOLD, type RunEvidence } from './cycle-evidence.js';
import {
  DEFAULT_DEDUP_WINDOWS_MS,
  addDurationMs,
  createSignalFromCandidate,
  readString,
  type ExtractSignalsOptions,
} from './types.js';

// A passed check and a new publication in the same cycle are observations only.
// The event format does not bind a verification report to an outcome asset.
export function synthesizeStagnation(
  { cycles: observations, withdrawn }: RunEvidence,
  options: ExtractSignalsOptions = {},
): ResearchSignal[] {
  const threshold = options.stagnationThreshold ?? 5;
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw new RangeError('stagnationThreshold must be a positive integer.');
  }
  const firstPublication = new Map<string, string>();
  let cycles = 0;
  let publications = 0;
  let repeats = 0;
  const sources = new Set<string>();
  let strategy: string | undefined;

  for (const cycle of observations) {
    strategy = cycle.strategy ?? options.currentStrategy;
    let fresh = false;
    for (const event of cycle.events) {
      if (event.event_type !== 'outcome_published') continue;
      publications++;
      const id = readString(event.payload, 'outcome_id');
      if (!id) continue;
      const prior = firstPublication.get(id);
      if (prior) {
        repeats++;
        sources.add(prior);
      } else {
        if (!withdrawn.has(id) && event.payload.strategy_ref === strategy) fresh = true;
        firstPublication.set(id, event.event_id);
      }
    }
    // Evaluate each cycle at its own boundary. A later change of method
    // must not restore cycles that had already reached the alert threshold.
    const reachedAlert = [...cycle.failedMethods.values()].some(({ streak }) => streak >= METHOD_PLATEAU_THRESHOLD);
    if (cycle.events[0].event_type !== 'strategy_selected' || reachedAlert || (fresh && cycle.passedCheck)) {
      cycles = publications = repeats = 0;
      sources.clear();
      continue;
    }
    cycles++;
    for (const event of cycle.events) sources.add(event.event_id);
  }

  if (cycles < threshold) return [];
  const inputs = observations.flatMap((cycle) => cycle.events);
  const contributors = inputs.filter((event) => sources.has(event.event_id)).map((event) => event.event_id);
  const last = inputs[inputs.length - 1];
  return [createSignalFromCandidate({
    signal_type: 'stagnation',
    // Confidence concerns the count in the supplied records, not research progress.
    confidence: 1,
    priority: 'low',
    fingerprint_key: `${strategy ?? 'unknown'}:${options.currentGoal ?? 'unscoped'}`,
    expires_at: addDurationMs(last.timestamp, DEFAULT_DEDUP_WINDOWS_MS.stagnation),
    payload: {
      consecutive_empty_cycles: cycles,
      threshold,
      publication_count: publications,
      repeat_publication_count: repeats,
      ...(strategy ? { current_strategy: strategy } : {}),
      recommended_action: 'request_guidance',
    },
  }, last.timestamp, contributors, inputs[0].run_id)];
}

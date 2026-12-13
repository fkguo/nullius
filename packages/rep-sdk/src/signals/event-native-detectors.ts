import type { ResearchSignal } from '../model/research-signal.js';
import { METHOD_PLATEAU_THRESHOLD, type RunEvidence } from './cycle-evidence.js';
import {
  DEFAULT_DEDUP_WINDOWS_MS,
  addDurationMs,
  createSignalFromCandidate,
  readString,
} from './types.js';

// Only an uninterrupted sequence of failures for the same selected
// strategy and observed method can support a current method alert.
function* methodAlerts(cycles: RunEvidence['cycles']): Iterable<ResearchSignal> {
  const last = cycles.at(-1);
  if (!last?.strategy) return;
  for (const [method, { streak }] of last.failedMethods) {
    if (streak < METHOD_PLATEAU_THRESHOLD) continue;
    const sources: string[] = [];
    for (let i = cycles.length - streak; i < cycles.length; i++) {
      const cycle = cycles[i];
      const failure = cycle.failedMethods.get(method)!;
      for (const id of failure.sources) sources.push(id);
      if (failure.streak < METHOD_PLATEAU_THRESHOLD) continue;

      const end = cycle.events[cycle.events.length - 1];
      yield createSignalFromCandidate({
        signal_type: 'method_plateau',
        confidence: 0.8,
        priority: 'high',
        fingerprint_key: JSON.stringify([last.strategy, method]),
        payload: { current_method: method, cycles_without_improvement: failure.streak, suggested_alternatives: [] },
      }, end.timestamp, sources, end.run_id);
    }
  }
}

export function* detectEventNativeSignals({ cycles, withdrawn }: RunEvidence): Iterable<ResearchSignal> {
  yield* methodAlerts(cycles);
  const publications = new Map<string, Map<string, string>>();
  for (const { events } of cycles) {
    for (const event of events) {
      if (event.event_type !== 'outcome_published') continue;
      const strategy = readString(event.payload, 'strategy_ref');
      const outcome = readString(event.payload, 'outcome_id');
      if (!strategy || !outcome || withdrawn.has(outcome)) continue;

      const published = publications.get(strategy) ?? new Map<string, string>();
      if (published.has(outcome)) continue;
      if (published.size > 0) {
        yield createSignalFromCandidate({
          signal_type: 'cross_check_opportunity',
          confidence: 0.65,
          priority: 'low',
          fingerprint_key: `strategy:${strategy}`,
          expires_at: addDurationMs(event.timestamp, DEFAULT_DEDUP_WINDOWS_MS.cross_check_opportunity),
          payload: {
            new_outcome_ref: outcome,
            existing_outcome_refs: [...published.keys()].sort(),
            cross_check_type: 'shared_strategy_ref',
          },
        }, event.timestamp, [...published.values(), event.event_id], event.run_id);
      }
      published.set(outcome, event.event_id);
      publications.set(strategy, published);
    }
  }
}

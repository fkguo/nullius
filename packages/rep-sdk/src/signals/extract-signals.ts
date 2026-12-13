import { collectRunEvidence } from './cycle-evidence.js';
import { assertSingleRun } from './run-input.js';
import type { ResearchEvent } from '../model/research-event.js';
import type { ResearchSignal } from '../model/research-signal.js';
import { dedupSignals } from './dedup.js';
import { detectEventNativeSignals } from './event-native-detectors.js';
import { synthesizeStagnation } from './stagnation.js';
import type { ExtractSignalsOptions } from './types.js';

export function extractSignals(
  events: readonly ResearchEvent[],
  options: ExtractSignalsOptions = {},
): ResearchSignal[] {
  assertSingleRun('event', events);
  const evidence = collectRunEvidence(events);
  const eventNativeSignals = detectEventNativeSignals(evidence);
  const stagnationSignals = synthesizeStagnation(evidence, options);
  return [...dedupSignals(eventNativeSignals, options.dedupWindowsMs), ...stagnationSignals];
}

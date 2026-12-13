import { assertSingleRun } from './run-input.js';
import type { StrategyPreset } from '../model/research-strategy.js';
import {
  PRIORITY_WEIGHTS,
  SELECTOR_SIGNAL_STRATEGY_MAP,
  type SelectStrategyInput,
  type StrategySelectionResult,
} from './types.js';

const PRESET_ORDER: readonly StrategyPreset[] = ['explore', 'deepen', 'verify', 'consolidate'];

export function selectStrategy(input: SelectStrategyInput): StrategySelectionResult {
  assertSingleRun('signal', input.signals);
  const now = Date.now();
  const active = input.signals.filter((signal) =>
    !signal.suppressed && signal.confidence > 0 && Date.parse(signal.detected_at) <= now
    && (signal.expires_at === undefined || Date.parse(signal.expires_at) > now),
  );
  const decisiveSignals = new Map<StrategyPreset, string[]>(PRESET_ORDER.map((preset) => [preset, []]));
  const all_scores = Object.fromEntries(
    PRESET_ORDER.map((preset) => [preset, { signal_match_score: 0, final_score: 0 }]),
  ) as StrategySelectionResult['all_scores'];
  const maxPossible = active.length * PRIORITY_WEIGHTS.critical;

  for (const signal of active) {
    const preset = SELECTOR_SIGNAL_STRATEGY_MAP[signal.signal_type];
    if (!preset) {
      continue;
    }
    all_scores[preset].signal_match_score += signal.confidence * PRIORITY_WEIGHTS[signal.priority];
    decisiveSignals.get(preset)?.push(signal.signal_id);
  }

  for (const preset of PRESET_ORDER) {
    const normalized = maxPossible > 0 ? all_scores[preset].signal_match_score / maxPossible : 0;
    all_scores[preset] = { signal_match_score: normalized, final_score: normalized };
  }

  const selectedStrategy = PRESET_ORDER.reduce((best, current) =>
    all_scores[current].final_score > all_scores[best].final_score ? current : best,
  );
  const selectedSignals = decisiveSignals.get(selectedStrategy) ?? [];
  const matchedTypes = [...new Set(
    active
      .filter((signal) => SELECTOR_SIGNAL_STRATEGY_MAP[signal.signal_type] === selectedStrategy)
      .map((signal) => signal.signal_type),
  )];
  const reasoning =
    active.length === 0
      ? 'Selected strategy: "explore" (score: 0.000). No active signals were provided, so the selector fell back to the default preset ordering.'
      : `Selected strategy: "${selectedStrategy}" (score: ${all_scores[selectedStrategy].final_score.toFixed(3)}). Driven by ${selectedSignals.length} signal(s): ${matchedTypes.join(', ') || 'none'}.`;

  return {
    selected_strategy: selectedStrategy,
    score: all_scores[selectedStrategy].final_score,
    all_scores,
    reasoning: matchedTypes.includes('stagnation')
      ? reasoning + ' Missing cycle evidence does not establish lack of scientific progress. Review the records.'
      : reasoning,
    decisive_signals: selectedSignals,
  };
}

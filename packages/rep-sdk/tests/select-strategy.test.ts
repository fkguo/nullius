import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectStrategy } from '../src/signals/index.js';
import type { ResearchSignal, ResearchSignalType } from '../src/model/research-signal.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-25T03:00:00Z'));
});
afterEach(() => { vi.useRealTimers(); });

describe('selectStrategy', () => {
  it('rejects mixed high-priority, unassigned, duplicate and malformed signals before scoring', () => {
    const first = researchSignal('method_plateau', 'high', 0.8, '00000001');
    const second = { ...researchSignal('cross_check_opportunity', 'critical', 1, '00000002'), run_id: 'B' };
    for (const signals of [[first, second], [second, first]]) {
      expect(() => selectStrategy({ signals })).toThrow(/Mixed run_id/);
    }
    expect(() => selectStrategy({ signals: [{ ...first, run_id: undefined }] })).toThrow(/run_id/);
    expect(() => selectStrategy({ signals: [first, first] })).toThrow(/Duplicate signal_id/);
    expect(() => selectStrategy({ signals: [{ ...first, confidence: 2 }] })).toThrow(/confidence/);
    expect(selectStrategy({ signals: [first] }).selected_strategy).toBe('explore');
    expect(selectStrategy({ signals: [second] }).selected_strategy).toBe('verify');
  });

  it('uses only currently active signals in scores, explanations and decisive IDs', () => {
    const alert = researchSignal('cross_check_opportunity', 'critical', 1, '00000001');
    const other = researchSignal('method_plateau', 'low', 0.1, '00000002');
    const baseline = selectStrategy({ signals: [other] });
    for (const inactive of [
      { ...alert, expires_at: '2026-03-25T02:59:59Z' },
      { ...alert, expires_at: '2026-03-25T03:00:00Z' },
      { ...alert, detected_at: '2026-03-25T03:00:01Z' },
      { ...alert, suppressed: true },
      { ...alert, confidence: 0 },
    ]) {
      expect(selectStrategy({ signals: [inactive] })).toEqual(selectStrategy({ signals: [] }));
      expect(selectStrategy({ signals: [other, inactive] })).toEqual(baseline);
    }
    const active = { ...alert, expires_at: '2026-03-25T03:00:01Z' };
    expect(selectStrategy({ signals: [other, active] })).toMatchObject({
      selected_strategy: 'verify', decisive_signals: [alert.signal_id],
    });
    for (const source_event_ids of [[' '], ['00000001', '00000001']]) {
      expect(() => selectStrategy({ signals: [{ ...alert, source_event_ids }] })).toThrow(/source_event_ids/);
    }
  });

  it('prefers explore for plateau and stagnation-driven signals', () => {
    const result = selectStrategy({
      signals: [
        researchSignal('method_plateau', 'critical', 0.9, '00000000'),
        researchSignal('stagnation', 'high', 0.8, '00000001'),
      ],
    });

    expect(result.selected_strategy).toBe('explore');
    expect(result.decisive_signals).toEqual(['00000000', '00000001']);
    expect(result.score).toBeGreaterThan(result.all_scores.verify.final_score);
    expect(result.reasoning).toContain('method_plateau');
    expect(result.reasoning).toContain('stagnation');
  });

  it('prefers verify for cross-check opportunities and falls back to explore on ties', () => {
    const verifyResult = selectStrategy({
      signals: [researchSignal('cross_check_opportunity', 'high', 0.75, '00000002')],
    });
    const fallbackResult = selectStrategy({ signals: [] });

    expect(verifyResult.selected_strategy).toBe('verify');
    expect(verifyResult.decisive_signals).toEqual(['00000002']);
    expect(fallbackResult.selected_strategy).toBe('explore');
    expect(Object.values(fallbackResult.all_scores)).toEqual([
      { signal_match_score: 0, final_score: 0 },
      { signal_match_score: 0, final_score: 0 },
      { signal_match_score: 0, final_score: 0 },
      { signal_match_score: 0, final_score: 0 },
    ]);
  });

  it('keeps deferred signal types from activating deepen or consolidate in this slice', () => {
    const result = selectStrategy({
      signals: [researchSignal('parameter_sensitivity', 'critical', 1, '00000003')],
    });

    expect(result.selected_strategy).toBe('explore');
    expect(result.decisive_signals).toEqual([]);
    expect(result.all_scores.deepen).toEqual({ signal_match_score: 0, final_score: 0 });
    expect(result.all_scores.consolidate).toEqual({ signal_match_score: 0, final_score: 0 });
  });
});

function researchSignal(
  signalType: ResearchSignalType,
  priority: ResearchSignal['priority'],
  confidence: number,
  signalId: string,
): ResearchSignal {
  return {
    schema_version: 1,
    run_id: 'A',
    signal_id: signalId,
    signal_type: signalType,
    source_event_ids: [signalId],
    fingerprint: `fingerprint-for-${signalId}`,
    confidence,
    priority,
    detected_at: '2026-03-25T00:00:00.000Z',
    payload: payloadFor(signalType),
  } as ResearchSignal;
}

function payloadFor(signalType: ResearchSignalType): ResearchSignal['payload'] {
  switch (signalType) {
    case 'method_plateau':
      return { current_method: 'strategy-a', cycles_without_improvement: 4 };
    case 'stagnation':
      return { consecutive_empty_cycles: 5, threshold: 5, current_strategy: 'strategy-a' };
    case 'cross_check_opportunity':
      return { new_outcome_ref: 'outcome-2', existing_outcome_refs: ['outcome-1'] };
    case 'parameter_sensitivity':
      return { parameter_name: 'example', sensitivity_measure: 1 };
    default:
      throw new Error('unexpected fixture');
  }
}

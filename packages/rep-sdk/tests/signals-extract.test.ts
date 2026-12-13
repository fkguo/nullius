import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractSignals, selectStrategy } from '../src/signals/index.js';
import type { ResearchEvent } from '../src/model/research-event.js';
import { sha256Hex } from '../src/protocol/index.js';

function event(
  i: number,
  event_type: ResearchEvent['event_type'],
  payload: ResearchEvent['payload'],
  run_id = 'A',
): ResearchEvent {
  return {
    schema_version: 1,
    event_id: String(i).padStart(8, '0'),
    timestamp: new Date(Date.UTC(2026, 2, 25, 0, i)).toISOString(),
    run_id,
    event_type,
    payload,
  };
}

const selection = (i: number, run = 'A') =>
  event(i, 'strategy_selected', { strategy_id: 'strategy-' + run, reason: 'selected' }, run);

const failure = (i: number, computation_id = 'comp-alpha') => event(i, 'computation_failed', {
  computation_id,
  error: { code: 'timeout', message: 'timed out' },
});

function failedCycle(i: number, method = 'sum', computation_id = 'job-' + i) {
  return [
    selection(i),
    event(i + 1, 'computation_started', { strategy_ref: 'strategy-A', computation_id, method }),
    failure(i + 2, computation_id),
  ];
}

const publication = (i: number, id: string) =>
  event(i, 'outcome_published', { strategy_ref: 'strategy-A', outcome_id: id });

const diagnostic = (i: number) =>
  event(i, 'diagnostic_emitted', { diagnostic_type: 'taxonomy_miss', message: 'ignored' });

const recursive = (i: number) =>
  event(i, 'signal_detected', { signal_id: '22fa2477', signal_type: 'method_plateau', confidence: 0.8 });

function completedCycle(i: number): ResearchEvent[] {
  const computation_id = 'comp-' + i;
  const verification_id = 'check-' + i;
  const id = sha256Hex('result-' + i);
  return [
    selection(i),
    event(i + 1, 'computation_started', { strategy_ref: 'strategy-A', computation_id, method: 'sum' }),
    event(i + 2, 'computation_completed', { computation_id, artifact_ref: { uri: 'rep://A/' + i, sha256: id } }),
    event(i + 3, 'verification_started', { verification_id, original_computation_id: computation_id, method: 'exact' }),
    event(i + 4, 'verification_passed', { verification_id, deviation_report_ref: 'rep://A/report-' + i }),
    publication(i + 5, id),
  ];
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-25T03:00:00Z'));
});
afterEach(() => { vi.useRealTimers(); });

describe('extractSignals', () => {
  it('rejects malformed events, missing ownership and reused event IDs before counting', () => {
    const invalid = { ...selection(1), event_id: 'e0', payload: { strategy_id: 'demo' } };
    expect(() => extractSignals([invalid])).toThrow(/event_id/);
    expect(() => extractSignals([{ ...invalid, event_id: '00000001' }])).toThrow(/reason/);
    expect(() => extractSignals([selection(1, ' ')])).toThrow(/run_id/);
    expect(() => extractSignals([selection(1), selection(1)])).toThrow(/Duplicate event_id/);
  });

  it.each(['AAAABB', 'BBAAAA', 'ABABAB', 'AABABA'])('requires callers to group %s by run', (order) => {
    const events = Array.from(order, (run, i) => selection(i, run));
    expect(() => extractSignals(events)).toThrow(/Mixed run_id/);
    for (const run of ['A', 'B']) {
      const group = events.filter((item) => item.run_id === run);
      const isolated = Array.from({ length: group.length }, (_, i) => selection(i, run));
      expect(extractSignals(group)).toEqual(extractSignals(isolated));
      expect(extractSignals(group)).toEqual([]);
    }
  });

  it('produces the same alerts after caller grouping as on isolated single-run logs', () => {
    const a = [1, 10, 20].flatMap((i) => failedCycle(i));
    const b = [publication(5, 'first'), publication(15, 'second')].map((item) => ({ ...item, run_id: 'B' }));
    const mixed = [...a.slice(0, 3), b[0], ...a.slice(3, 6), b[1], ...a.slice(6)];
    expect(() => extractSignals(mixed)).toThrow(/Mixed run_id/);
    for (const single of [a, b]) {
      const isolated = extractSignals(single);
      const grouped = extractSignals(mixed.filter((item) => item.run_id === single[0].run_id));
      expect(grouped).toEqual(isolated.map((item) => ({ ...item, signal_id: expect.any(String) })));
      expect(grouped[0].source_event_ids).toEqual(single.map((item) => item.event_id));
      expect(selectStrategy({ signals: grouped }).selected_strategy)
        .toBe(selectStrategy({ signals: isolated }).selected_strategy);
    }
  });

  it('retains contributors even before thresholds and ignores recursive events and republications', () => {
    const events = [
      ...[0, 10, 20, 30].flatMap((i) => failedCycle(i)), recursive(45), diagnostic(46),
      publication(60, 'outcome-1'), publication(120, 'outcome-2'), publication(130, 'outcome-1'),
    ];

    const signals = extractSignals(events);
    expect(signals).toMatchObject([
      {
        run_id: 'A',
        signal_type: 'method_plateau',
        source_event_ids: events.slice(0, 12).map((item) => item.event_id),
        payload: { current_method: 'sum', cycles_without_improvement: 4 },
      },
      {
        run_id: 'A',
        signal_type: 'cross_check_opportunity',
        source_event_ids: events.slice(14, 16).map((item) => item.event_id),
        payload: {
          new_outcome_ref: 'outcome-2',
          existing_outcome_refs: ['outcome-1'],
          cross_check_type: 'shared_strategy_ref',
        },
      },
    ]);
  });

  it('splits identical fingerprints outside the dedup window', () => {
    const signals = extractSignals([10, 20, 30, 40, 830, 840].flatMap((i) => failedCycle(i)));
    expect(signals).toMatchObject([
      { signal_type: 'method_plateau', payload: { cycles_without_improvement: 4 } },
      { signal_type: 'method_plateau', payload: { cycles_without_improvement: 6 } },
    ]);
  });

  it('counts failed selection cycles for one observed method, never retries, rejections or unlinked jobs', () => {
    const retry = (i: number) => failedCycle(i, 'iterative', 'job').slice(1);
    const attempts = [selection(0), ...retry(1), ...retry(4), ...retry(7)];
    const rejected = (i: number) => event(i, 'strategy_rejected', { strategy_id: 'strategy-A', reason: 'budget' });
    const independentJobs = [0, 10, 20].flatMap((i) => failedCycle(i, 'iterative'));
    const cases = [
      attempts,
      [selection(0), rejected(1), rejected(2), rejected(3)],
      [selection(0), rejected(1), selection(2), rejected(3), ...completedCycle(4), selection(10), rejected(11)],
      [failure(0), failure(1), failure(2)],
      [...failedCycle(0), ...failedCycle(10, 'other'), ...failedCycle(20)],
      [...failedCycle(0), ...failedCycle(10), ...completedCycle(20), ...failedCycle(30)],
      [...independentJobs, ...completedCycle(30)],
      [...failedCycle(0), ...failedCycle(10), ...failedCycle(20), ...completedCycle(30).slice(1)],
    ];
    for (const events of cases) {
      expect(extractSignals(events).some((item) => item.signal_type === 'method_plateau')).toBe(false);
    }
    for (const events of [independentJobs, [...attempts, ...independentJobs.slice(3)]]) {
      expect(extractSignals(events)).toMatchObject([{
        signal_type: 'method_plateau',
        priority: 'high',
        source_event_ids: events.map((item) => item.event_id),
        payload: { current_method: 'iterative', cycles_without_improvement: 3 },
      }]);
    }
  });

  it('treats overlapping starts as uncertain for every involved method, without hiding unrelated failures', () => {
    const failed = [0, 10, 20].flatMap((i) => failedCycle(i));
    const start = (i: number, method: string) =>
      event(i, 'computation_started', { computation_id: 'extra', method, strategy_ref: 'strategy-A' });
    for (const [first, second] of [['sum', 'sum'], ['sum', 'other'], ['other', 'sum']]) {
      const ambiguous = [...failed, start(23, first), start(24, second)];
      expect(extractSignals(ambiguous)).toEqual([]);
      expect(extractSignals([...ambiguous, failure(25, 'extra')])).toEqual([]);
    }
    expect(extractSignals([...failed, start(23, 'other'), start(24, 'other')])).toMatchObject([{
      signal_type: 'method_plateau', payload: { current_method: 'sum', cycles_without_improvement: 3 },
    }]);
    const retry = [start(23, 'sum'), failure(24, 'extra'), start(25, 'sum'), failure(26, 'extra')];
    expect(extractSignals([...failed, ...retry])).toMatchObject([{
      signal_type: 'method_plateau', payload: { current_method: 'sum', cycles_without_improvement: 3 },
    }]);
  });

  it('resets the recorded-cycle count at a prior method alert without reissuing that alert', () => {
    const failed = [0, 10, 20].flatMap((i) => failedCycle(i));
    const empty = Array.from({ length: 5 }, (_, i) => selection(30 + i));
    const measure = (events: ResearchEvent[]) => extractSignals(events, { stagnationThreshold: 1 });
    expect(measure(failed)).toMatchObject([{ signal_type: 'method_plateau' }]);
    expect(measure([...failed, empty[0]])).toMatchObject([{
      signal_type: 'stagnation', source_event_ids: [empty[0].event_id], payload: { consecutive_empty_cycles: 1 },
    }]);
    expect(extractSignals([...failed, ...empty.slice(0, 2)])).toEqual([]);
    expect(extractSignals([...failed, ...empty])).toMatchObject([{
      signal_type: 'stagnation', source_event_ids: empty.map((item) => item.event_id),
      payload: { consecutive_empty_cycles: 5 },
    }]);
    expect(measure([...failed, ...failedCycle(30, 'another')])).toMatchObject([{
      signal_type: 'stagnation', payload: { consecutive_empty_cycles: 1 },
    }]);
    expect(measure([...failed.slice(0, 6), empty[0]])).toMatchObject([{
      signal_type: 'stagnation', payload: { consecutive_empty_cycles: 3 },
    }]);
  });

  it('does not count incomplete, blank or ambiguous verification links as passed checks', () => {
    const measure = (events: ResearchEvent[]) => extractSignals(events, { stagnationThreshold: 1 });
    expect(measure(completedCycle(0))).toEqual([]);
    const blank = completedCycle(0);
    blank[1].payload.computation_id = blank[2].payload.computation_id = blank[3].payload.original_computation_id = ' ';
    const unbound = completedCycle(0);
    unbound[2].payload.artifact_ref = {};
    const missingReport = completedCycle(0);
    missingReport[4].payload.deviation_report_ref = ' ';
    const duplicate = completedCycle(0);
    duplicate.splice(4, 0, event(6, 'verification_started', {
      verification_id: 'check-0', original_computation_id: 'other', method: 'independent',
    }));
    const invalidated = completedCycle(0);
    invalidated.push(event(6, 'verification_failed', {
      verification_id: 'check-0', deviation_report_ref: 'rep://A/failed', reason: 'mismatch',
    }));
    for (const events of [blank, unbound, missingReport, duplicate, invalidated]) {
      expect(measure(events)).toMatchObject([{
        signal_type: 'stagnation', payload: { consecutive_empty_cycles: 1, recommended_action: 'request_guidance' },
      }]);
    }
  });

  it('rejects conflicting sequence numbers and excludes revoked or superseded publications from cross-checks', () => {
    const first = publication(0, 'first');
    const second = publication(2, 'second');
    for (const sequence_number of [1, 2]) {
      expect(() => extractSignals([{ ...first, sequence_number: 2 }, { ...second, sequence_number }]))
        .toThrow(/sequence_number/);
    }
    expect(extractSignals([first, second])).toMatchObject([{ signal_type: 'cross_check_opportunity' }]);
    for (const withdrawn of [
      event(1, 'outcome_revoked', { outcome_id: 'first', reason: 'invalid' }),
      event(1, 'outcome_superseded', { outcome_id: 'first', superseded_by: 'second' }),
    ]) {
      expect(extractSignals([first, withdrawn, second])).toEqual([]);
      expect(extractSignals([first, second, withdrawn])).toEqual([]);
      expect(extractSignals([first, withdrawn, second, publication(3, 'third')])).toMatchObject([{
        signal_type: 'cross_check_opportunity',
        source_event_ids: [second.event_id, '00000003'],
        payload: { new_outcome_ref: 'third', existing_outcome_refs: ['second'] },
      }]);
    }
  });

  it('counts only explicit strategy cycles, without using recursive events as evidence', () => {
    const events = [selection(1), diagnostic(2), selection(3), recursive(4), selection(5), diagnostic(6)];
    const signals = extractSignals(events, { currentGoal: 'test', stagnationThreshold: 3 });
    expect(signals).toMatchObject([{
      signal_type: 'stagnation',
      priority: 'low',
      source_event_ids: ['00000001', '00000003', '00000005'],
      payload: {
        consecutive_empty_cycles: 3,
        threshold: 3,
        current_strategy: 'strategy-A',
        recommended_action: 'request_guidance',
      },
    }]);
  });

  it('keeps the single-run trigger and selection at six cycles without inferring a failed direction', () => {
    const events = Array.from({ length: 6 }, (_, i) => selection(i));
    const signals = extractSignals(events);
    expect(signals).toMatchObject([{
      signal_type: 'stagnation',
      run_id: 'A',
      source_event_ids: events.map((item) => item.event_id),
      payload: { consecutive_empty_cycles: 6, recommended_action: 'request_guidance' },
    }]);
    expect(selectStrategy({ signals })).toMatchObject({
      selected_strategy: 'explore',
      decisive_signals: [signals[0].signal_id],
    });
  });

  it('distinguishes ten cycles of missing records, repeat publications, passed checks and failures', () => {
    const offsets = Array.from({ length: 10 }, (_, i) => i * 10);
    const empty = extractSignals(offsets.map((i) => selection(i)));
    const repeated = extractSignals(offsets.flatMap((i) => [selection(i), publication(i + 1, 'same')]));
    const checked = extractSignals(offsets.flatMap(completedCycle));
    const failed = extractSignals(offsets.flatMap((i) =>
      [selection(i), event(i + 1, 'computation_started', {
        strategy_ref: 'strategy-A', computation_id: 'comp-alpha', method: 'sum',
      }), failure(i + 2)],
    ));

    for (const [signals, total, repeats] of [[empty, 0, 0], [repeated, 10, 9]] as const) {
      expect(signals).toMatchObject([{
        signal_type: 'stagnation',
        priority: 'low',
        payload: {
          consecutive_empty_cycles: 10,
          recommended_action: 'request_guidance',
          publication_count: total,
          repeat_publication_count: repeats,
        },
      }]);
      expect(selectStrategy({ signals })).toMatchObject({
        selected_strategy: 'explore',
        reasoning: expect.stringContaining('does not establish lack of scientific progress'),
      });
    }
    expect(checked).toMatchObject([{ signal_type: 'cross_check_opportunity', priority: 'low' }]);
    expect(selectStrategy({ signals: checked }).selected_strategy).toBe('verify');
    expect(failed).toMatchObject([{
      signal_type: 'method_plateau', priority: 'high', payload: { cycles_without_improvement: 10 },
    }]);
    expect(selectStrategy({ signals: failed }).selected_strategy).toBe('explore');
  });

  it('requires a new publication and matching computation and verification IDs to reset the count', () => {
    const cycles = Array.from({ length: 10 }, (_, i) => completedCycle(i * 10));
    for (const cycle of cycles) cycle[5].payload.outcome_id = 'same';
    expect(extractSignals(cycles.flat())).toMatchObject([{
      signal_type: 'stagnation',
      source_event_ids: expect.arrayContaining([cycles[0][5].event_id]),
      payload: { consecutive_empty_cycles: 9, repeat_publication_count: 9 },
    }]);
    for (const cycle of cycles) cycle[4].payload.verification_id = 'unrelated';
    expect(extractSignals(cycles.flat())).toMatchObject([{
      signal_type: 'stagnation',
      payload: { consecutive_empty_cycles: 10, repeat_publication_count: 9 },
    }]);
    expect(extractSignals([...cycles.flat(), ...completedCycle(110)]))
      .toMatchObject([{ signal_type: 'cross_check_opportunity' }]);
  });
});

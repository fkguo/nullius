import { describe, expect, it, vi } from 'vitest';
import {
  parseRetryAfterMs,
  SerialIntervalGate,
  SerialTaskQueue,
  sleepWithAbort,
} from '../utils/rateLimit.js';

describe('parseRetryAfterMs', () => {
  it('parses numeric seconds', () => {
    expect(parseRetryAfterMs('6')).toBe(6000);
  });

  it('parses HTTP-date values', () => {
    const now = Date.parse('2026-03-24T03:00:00Z');
    expect(parseRetryAfterMs('Tue, 24 Mar 2026 03:00:05 GMT', now)).toBe(5000);
  });

  it('returns zero for past HTTP-date values', () => {
    const now = Date.parse('2026-03-24T03:00:10Z');
    expect(parseRetryAfterMs('Tue, 24 Mar 2026 03:00:05 GMT', now)).toBe(0);
  });

  it('returns undefined for invalid values', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
  });
});

describe('sleepWithAbort', () => {
  it('rejects with caller-provided error when aborted', async () => {
    const controller = new AbortController();
    const promise = sleepWithAbort(1000, controller.signal, () => new Error('aborted'));
    controller.abort();
    await expect(promise).rejects.toThrow('aborted');
  });
});

describe('SerialTaskQueue', () => {
  it('serializes concurrent tasks', async () => {
    const queue = new SerialTaskQueue();
    const events: string[] = [];

    const first = queue.run(async () => {
      events.push('first:start');
      await new Promise<void>(resolve => setTimeout(resolve, 10));
      events.push('first:end');
    });

    const second = queue.run(async () => {
      events.push('second:start');
      events.push('second:end');
    });

    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  // The turn arrives in a later microtask than the predecessor's release; an
  // abort in between must still stop the task from running.
  it('does not run a task whose caller was aborted just as its turn arrived', async () => {
    const queue = new SerialTaskQueue();
    const controller = new AbortController();
    const first = queue.run(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    });
    let ran = false;
    const second = queue.run(async () => {
      ran = true;
    }, controller.signal, () => new Error('deadline passed'));
    first.then(() => controller.abort());

    await first;
    await expect(second).rejects.toThrow('deadline passed');
    expect(ran).toBe(false);

    // The queue still serves later callers.
    await expect(queue.run(async () => 'served')).resolves.toBe('served');
  });
});

describe('SerialIntervalGate', () => {
  it('enforces interval between acquires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-24T03:00:00Z'));

    const gate = new SerialIntervalGate(100);
    await gate.acquire();

    let finished = false;
    const second = gate.acquire().then(() => {
      finished = true;
    });

    await vi.advanceTimersByTimeAsync(99);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(finished).toBe(true);

    vi.useRealTimers();
  });

  // A caller that runs under its own deadline must be able to give up while
  // queued, and the abandoned wait must not stall the callers behind it.
  it('abandons a queued wait when the signal aborts and keeps serving later callers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-24T03:00:00Z'));

    const gate = new SerialIntervalGate(1000);
    await gate.acquire();

    const controller = new AbortController();
    const abandoned = gate.acquire(controller.signal, () => new Error('deadline passed'));
    let laterDone = false;
    const later = gate.acquire().then(() => {
      laterDone = true;
    });
    controller.abort();
    await expect(abandoned).rejects.toThrow('deadline passed');
    expect(laterDone).toBe(false);

    // One interval after the first acquire the next caller gets its slot.
    await vi.advanceTimersByTimeAsync(1000);
    await later;
    expect(laterDone).toBe(true);

    vi.useRealTimers();
  });

  // The queue must stay serial across an abort in its middle: the caller
  // behind the one that gave up waits for the caller in front of it.
  it('keeps a later caller waiting for the one ahead when a queued caller gives up', async () => {
    const intervalMs = 150;
    const gate = new SerialIntervalGate(intervalMs);
    await gate.acquire();

    const startedAt = Date.now();
    const ahead = gate.acquire().then(() => Date.now() - startedAt);
    const impatient = new AbortController();
    const abandoned = gate.acquire(impatient.signal, () => new Error('deadline passed'));
    const behind = gate.acquire().then(() => Date.now() - startedAt);
    impatient.abort();
    await expect(abandoned).rejects.toThrow('deadline passed');

    const aheadAt = await ahead;
    const behindAt = await behind;
    // `ahead` takes the next slot one interval later; `behind` takes the one after that.
    expect(aheadAt).toBeGreaterThanOrEqual(intervalMs - 20);
    expect(behindAt).toBeGreaterThanOrEqual(2 * intervalMs - 30);
  });

  it('rejects at once when the signal is already aborted', async () => {
    const gate = new SerialIntervalGate(200);
    await gate.acquire();
    const controller = new AbortController();
    controller.abort();

    const startedAt = Date.now();
    await expect(gate.acquire(controller.signal, () => new Error('deadline passed'))).rejects.toThrow('deadline passed');
    // No interval was waited for.
    expect(Date.now() - startedAt).toBeLessThan(150);
  });

  // A caller queued behind a long-running task must not have to wait for that
  // task to finish before giving up, and must not hold up whoever comes next.
  it('abandons the queue while still waiting its turn, without stalling later callers', async () => {
    const gate = new SerialIntervalGate(50);
    await gate.acquire();

    // Hold the queue with a caller whose own signal stays live.
    const holder = new AbortController();
    const holding = gate.acquire(holder.signal, () => new Error('holder aborted'));

    const impatient = new AbortController();
    const abandoned = gate.acquire(impatient.signal, () => new Error('deadline passed'));
    impatient.abort();
    await expect(abandoned).rejects.toThrow('deadline passed');

    holder.abort();
    await expect(holding).rejects.toThrow('holder aborted');

    const startedAt = Date.now();
    await gate.acquire();
    expect(Date.now() - startedAt).toBeLessThan(400);
  });

  it('does not take a slot for a caller aborted while it waited its turn', async () => {
    const gate = new SerialIntervalGate(200);
    await gate.acquire();
    // Let the interval pass, so the next caller would not need to sleep once in its turn.
    await new Promise<void>(resolve => setTimeout(resolve, 230));

    const controller = new AbortController();
    const queued = gate.acquire(controller.signal, () => new Error('deadline passed'));
    controller.abort();
    await expect(queued).rejects.toThrow('deadline passed');

    // Had the abandoned caller taken a slot, this one would now wait a whole interval.
    const startedAt = Date.now();
    await gate.acquire();
    expect(Date.now() - startedAt).toBeLessThan(180);
  });
});

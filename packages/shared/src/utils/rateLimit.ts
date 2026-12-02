export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (headerValue == null) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed === '') return undefined;

  const parsedSeconds = Number(trimmed);
  if (Number.isFinite(parsedSeconds) && parsedSeconds >= 0) {
    return parsedSeconds * 1000;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(parsedDateMs - nowMs, 0);
  }

  return undefined;
}

export async function sleepWithAbort(
  delayMs: number,
  signal: AbortSignal,
  onAbort: () => Error,
): Promise<void> {
  if (signal.aborted) {
    throw onAbort();
  }

  await new Promise<void>((resolve, reject) => {
    const onAbortSignal = () => {
      clearTimeout(timer);
      reject(onAbort());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbortSignal);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbortSignal, { once: true });
  });
}

export class SerialTaskQueue {
  private slot = Promise.resolve();

  /**
   * Run `fn` once every earlier task has finished. With a signal, a caller
   * still waiting its turn gives up when the signal aborts; the slot it had
   * reserved is released so that later callers are not held up.
   */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal, onAbort?: () => Error): Promise<T> {
    let releaseSlot!: () => void;
    const previousSlot = this.slot;
    this.slot = new Promise<void>(resolve => {
      releaseSlot = resolve;
    });
    let ran = false;
    try {
      if (!signal) {
        await previousSlot;
      } else {
        if (signal.aborted) throw onAbort ? onAbort() : new Error('aborted');
        await new Promise<void>((resolve, reject) => {
          const onAbortSignal = () => {
            reject(onAbort ? onAbort() : new Error('aborted'));
          };
          signal.addEventListener('abort', onAbortSignal, { once: true });
          previousSlot.then(() => {
            signal.removeEventListener('abort', onAbortSignal);
            resolve();
          });
        });
        // The signal may have fired in the moment before this caller's turn arrived.
        if (signal.aborted) throw onAbort ? onAbort() : new Error('aborted');
      }
      ran = true;
      return await fn();
    } finally {
      // A caller that gave up before its turn must not hand its place on at
      // once: its successor would then run alongside its predecessor. The
      // place passes on only once the predecessor is done.
      if (ran) releaseSlot();
      else previousSlot.then(releaseSlot);
    }
  }
}

export class SerialIntervalGate {
  private readonly queue = new SerialTaskQueue();
  private lastAcquireMs = 0;

  constructor(
    private readonly minIntervalMs: number,
    private readonly shouldBypass: () => boolean = () => false,
  ) {}

  /**
   * Wait for the next slot, at least `minIntervalMs` after the previous one.
   * With a signal, the wait is abandoned when the signal aborts, whether the
   * caller is still queued behind others or spacing out in its turn, and the
   * slot is not taken; `onAbort` supplies the error.
   */
  async acquire(signal?: AbortSignal, onAbort?: () => Error): Promise<void> {
    const checkAborted = () => {
      if (signal?.aborted) throw onAbort ? onAbort() : new Error('aborted');
    };
    checkAborted();
    if (this.shouldBypass() || this.minIntervalMs <= 0) return;

    await this.queue.run(async () => {
      // The signal may have fired while this caller waited for its turn.
      checkAborted();
      const elapsed = Date.now() - this.lastAcquireMs;
      if (elapsed < this.minIntervalMs) {
        const delayMs = this.minIntervalMs - elapsed;
        if (signal) await sleepWithAbort(delayMs, signal, onAbort ?? (() => new Error('aborted')));
        else await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      }
      this.lastAcquireMs = Date.now();
    }, signal, onAbort);
  }
}

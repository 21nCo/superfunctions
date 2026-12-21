import type { Logger } from './observability/logger.js';

/**
 * Host runtime hooks. FileFn runs some work after a response is produced:
 * processing when no queue is configured, and event and domain metric writes
 * to observability sinks. A host whose runtime ends work with the response
 * wires `defer` to its lifetime extension, for example `ctx.waitUntil` on Cloudflare Workers.
 */
export interface FileFnRuntime {
  /**
   * Receives each piece of background work as an already-started promise that
   * never rejects. FileFn calls it as a method (`runtime.defer(work)`), so a
   * hook may use `this`. It is called synchronously while the triggering
   * request is handled, and also from deferred work itself: processing emits
   * events whose fan-out is deferred after the response, while the earlier
   * deferred work is still pending (Workers' `ctx.waitUntil` accepts that).
   * Without it, work runs detached (on Node it is scheduled with
   * `setImmediate`, as before this hook existed).
   */
  defer?(work: Promise<unknown>): void;
}

/** Options of {@link BackgroundScheduler.drain}. */
export interface DeferredDrainOptions {
  /**
   * Stops waiting when aborted; the work keeps running, stays tracked by the
   * scheduler and is reported by a later drain.
   */
  signal?: AbortSignal;
}

/** Settlement a drain observed for one scheduler's deferred work. */
export interface DeferredDrainResult {
  /**
   * `settled` when nothing was left running, `interrupted` when the drain
   * stopped (its signal aborted) while work was still running.
   */
  status: 'settled' | 'interrupted';
  /** Work that finished since the previous drain returned. */
  completed: number;
  /** Work that rejected since the previous drain returned; each was logged. */
  failed: number;
  /** Work still running when the drain returned. */
  pending: number;
}

/** Hands background work to the runtime's `defer` hook. */
export interface BackgroundScheduler {
  /** Starts `task` on a later event-loop turn, never inline, and defers it. */
  schedule(task: () => Promise<unknown>): void;
  /** Defers an already-running promise; its rejection is logged, not thrown. */
  track(pending: Promise<unknown>): void;
  /** Number of pieces of work handed to this scheduler that have not settled. */
  pending?(): number;
  /**
   * Waits until every piece of work handed to this scheduler has settled,
   * including work handed in by that work while waiting. Only this
   * scheduler's work counts: another scheduler's work is never awaited or
   * reported. Never rejects.
   */
  drain?(options?: DeferredDrainOptions): Promise<DeferredDrainResult>;
}

function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Creates the scheduler for one FileFn instance. It tracks the work it hands
 * out, so `drain` observes exactly that instance's work: a host that creates
 * FileFn per request (as on Workers) drains only that request's work.
 */
export function createBackgroundScheduler(
  runtime?: FileFnRuntime,
  logger?: Logger,
): BackgroundScheduler & Required<Pick<BackgroundScheduler, 'pending' | 'drain'>> {
  const running = new Set<Promise<void>>();
  let completed = 0;
  let failed = 0;

  /** Logs a background failure; never throws, so it cannot reject work or break a request. */
  function report(message: string, error: unknown): void {
    try {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      logger?.error(message, { error: detail });
    } catch {
      // A failing logger must not turn a logged failure into a new one.
    }
  }

  function hand(work: Promise<unknown>): void {
    const settled: Promise<void> = work.then(
      () => {
        completed += 1;
      },
      (error: unknown) => {
        failed += 1;
        report('background work failed', error);
      },
    ).then(() => {
      running.delete(settled);
    });
    running.add(settled);
    if (typeof runtime?.defer !== 'function') return;
    try {
      // Called on `runtime` so a method-style hook keeps its receiver.
      runtime.defer(settled);
    } catch (error) {
      // The work is already running; a failing hook only loses lifetime extension.
      report('runtime.defer hook failed', error);
    }
  }

  async function waitForRunning(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return;
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    signal?.addEventListener('abort', stop, { once: true });
    try {
      // Work may hand in more work while it runs; wait for that too.
      while (running.size > 0 && !signal?.aborted) {
        await Promise.race([Promise.all(running), stopped]);
      }
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  return {
    schedule(task) {
      hand(nextTurn().then(task));
    },
    track(pending) {
      hand(pending);
    },
    pending() {
      return running.size;
    },
    async drain(options = {}) {
      await waitForRunning(options.signal);
      // Report each settlement once: a later drain reports only what settles after this one.
      const result: DeferredDrainResult = {
        status: running.size === 0 ? 'settled' : 'interrupted',
        completed,
        failed,
        pending: running.size,
      };
      completed = 0;
      failed = 0;
      return result;
    },
  };
}

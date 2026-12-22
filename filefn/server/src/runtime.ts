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
 * Derives a private AbortSignal via `AbortSignal.any` when available so an
 * earlier listener on the caller's signal calling `stopImmediatePropagation()`
 * cannot suppress our drain abort notification.
 */
function observeAbortSignal(signal: AbortSignal): AbortSignal {
  if (typeof AbortSignal === 'function') {
    const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    if (typeof anySignal === 'function') {
      try {
        return anySignal.call(AbortSignal, [signal]);
      } catch {
        // Fall back to the caller's signal for custom duck-typed AbortSignals.
      }
    }
  }
  return signal;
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
  let pendingCount = 0;
  let completed = 0;
  let failed = 0;
  const idleWaiters = new Set<() => void>();

  /** Logs a background failure; never throws, so it cannot reject work or break a request. */
  function report(message: string, error: unknown): void {
    try {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      logger?.error(message, { error: detail });
    } catch {
      // A failing logger must not turn a logged failure into a new one.
    }
  }

  function notifyIdle(): void {
    if (pendingCount !== 0 || idleWaiters.size === 0) return;
    const waiters = [...idleWaiters];
    idleWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  function hand(work: Promise<unknown>): void {
    pendingCount += 1;
    const settled: Promise<void> = Promise.resolve(work).then(
      () => {
        pendingCount -= 1;
        completed += 1;
        notifyIdle();
      },
      (error: unknown) => {
        pendingCount -= 1;
        failed += 1;
        report('background work failed', error);
        notifyIdle();
      },
    );
    if (typeof runtime?.defer !== 'function') return;
    try {
      // Called on `runtime` so a method-style hook keeps its receiver.
      runtime.defer(settled);
    } catch (error) {
      // The work is already running; a failing hook only loses lifetime extension.
      report('runtime.defer hook failed', error);
    }
  }

  function takeSnapshot(): DeferredDrainResult {
    // Report each settlement once: a later drain reports only what settles after this one.
    const result: DeferredDrainResult = {
      status: pendingCount === 0 ? 'settled' : 'interrupted',
      completed,
      failed,
      pending: pendingCount,
    };
    completed = 0;
    failed = 0;
    return result;
  }

  return {
    schedule(task) {
      hand(nextTurn().then(task));
    },
    track(pending) {
      hand(pending);
    },
    pending() {
      return pendingCount;
    },
    async drain(options = {}) {
      const { signal } = options;
      // Snapshot synchronously when nothing is pending or the signal is already
      // aborted so later work cannot turn an idle drain into interrupted.
      if (pendingCount === 0 || signal?.aborted) {
        return takeSnapshot();
      }

      let snapshot: DeferredDrainResult | undefined;
      let wakeCurrent: (() => void) | undefined;
      const watchSignal = signal ? observeAbortSignal(signal) : undefined;
      let abortListenerAttached = false;

      // Keep the abort listener active across the wait loop until drain exits so
      // an abort occurring right after idle captures a settled snapshot even if
      // more work is queued before drain resumes.
      const onAbort = () => {
        if (snapshot !== undefined) return;
        snapshot = takeSnapshot();
        const wake = wakeCurrent;
        wakeCurrent = undefined;
        wake?.();
      };

      if (watchSignal) {
        try {
          watchSignal.addEventListener('abort', onAbort, { once: true });
          abortListenerAttached = true;
        } catch {
          // Ignore broken custom signal listener registration so drain never rejects.
        }
        if (watchSignal.aborted || signal?.aborted) {
          onAbort();
        }
      }

      try {
        // Work may hand in more work while it runs; keep waiting until nothing is
        // left or the caller's signal aborts.
        while (snapshot === undefined && pendingCount > 0 && !signal?.aborted && !watchSignal?.aborted) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              idleWaiters.delete(wake);
              if (wakeCurrent === wake) {
                wakeCurrent = undefined;
              }
              resolve();
            };
            wakeCurrent = wake;
            idleWaiters.add(wake);
          });
        }
        return snapshot ?? takeSnapshot();
      } finally {
        if (wakeCurrent) {
          idleWaiters.delete(wakeCurrent);
          wakeCurrent = undefined;
        }
        if (watchSignal && abortListenerAttached) {
          try {
            watchSignal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore broken custom signal cleanup so work settlement never rejects.
          }
        }
      }
    },
  };
}

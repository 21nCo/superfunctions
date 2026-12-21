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

/** Scheduler totals at one instant; a drain reports the part not yet reported. */
interface DrainSnapshot {
  /** All work that finished since the scheduler was created. */
  completed: number;
  /** All work that rejected since the scheduler was created. */
  failed: number;
  pending: number;
}

/**
 * Calls `onAbort` when `signal` aborts and returns the cleanup. Besides a
 * listener on the signal itself, it listens on a dependent signal
 * (`AbortSignal.any`) where available: the runtime aborts dependents directly,
 * so an earlier host listener calling `stopImmediatePropagation()` cannot keep
 * a drain waiting. Broken custom signals are tolerated so a drain never rejects.
 */
function watchAbort(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (!signal) return () => {};
  const targets: AbortSignal[] = [signal];
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') {
    try {
      targets.push(any.call(AbortSignal, [signal]));
    } catch {
      // Not a native signal: its own listener is all there is.
    }
  }
  const watching = targets.filter((target) => {
    try {
      target.addEventListener('abort', onAbort, { once: true });
      return true;
    } catch {
      return false;
    }
  });
  return () => {
    for (const target of watching) {
      try {
        target.removeEventListener('abort', onAbort);
      } catch {
        // Ignore broken custom signal cleanup so work settlement never rejects.
      }
    }
  };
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
  // Running totals, and how much of them drains have already reported, so
  // concurrent drains sharing one snapshot still report each settlement once.
  let completed = 0;
  let failed = 0;
  let reportedCompleted = 0;
  let reportedFailed = 0;
  /** Active drains waiting for this scheduler; each gets the snapshot taken when it went idle. */
  const idleWaiters = new Set<(idle: DrainSnapshot) => void>();

  function snapshot(): DrainSnapshot {
    return { completed, failed, pending: pendingCount };
  }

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
    const idle = snapshot();
    for (const wake of waiters) {
      wake(idle);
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
      // Each drain reports one consistent snapshot, taken at the boundary that
      // ended it: when the scheduler went idle or when the signal aborted.
      // Work handed in after that boundary belongs to a later drain.
      let aborted: DrainSnapshot | undefined;
      let interrupt: (() => void) | undefined;
      const onAbort = () => {
        aborted ??= snapshot();
        interrupt?.();
      };
      const watched = watchAbort(signal, onAbort);
      let result: DrainSnapshot;
      try {
        let idle: DrainSnapshot | undefined;
        for (;;) {
          if (aborted) {
            result = aborted;
            break;
          }
          if (pendingCount === 0) {
            result = snapshot();
            break;
          }
          if (signal?.aborted) {
            // Aborted without the listener reporting it (already aborted, or an
            // unobservable custom signal): the last idle boundary, if any, wins.
            result = idle ?? snapshot();
            break;
          }
          // Work handed in after an idle wake keeps this drain waiting.
          idle = await new Promise<DrainSnapshot | undefined>((resolve) => {
            const wake = (atIdle?: DrainSnapshot) => {
              idleWaiters.delete(wake);
              interrupt = undefined;
              resolve(atIdle);
            };
            interrupt = () => wake();
            idleWaiters.add(wake);
          });
        }
      } finally {
        watched();
      }
      // Report each settlement once: a later drain reports what settled after this snapshot.
      const drained: DeferredDrainResult = {
        status: result.pending === 0 ? 'settled' : 'interrupted',
        completed: Math.max(0, result.completed - reportedCompleted),
        failed: Math.max(0, result.failed - reportedFailed),
        pending: result.pending,
      };
      reportedCompleted = Math.max(reportedCompleted, result.completed);
      reportedFailed = Math.max(reportedFailed, result.failed);
      return drained;
    },
  };
}

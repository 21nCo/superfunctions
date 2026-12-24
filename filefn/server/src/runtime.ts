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

/**
 * Settlement of one scheduler's deferred work, as of the instant that ended
 * the drain: finding nothing left running, or its signal's abort. Work that
 * settles after that instant, even before the drain's promise resolves, is
 * reported by a later drain.
 *
 * Counts cover promises handed to the scheduler, not what the work achieved.
 * Queue-less processing handles its own failures, so a failed run counts as
 * `completed`: a processor failure shows as `ok: false` on the
 * `filefn.processing` metric, and a run that threw as `processing.failed`.
 */
export interface DeferredDrainResult {
  /**
   * `settled` when nothing was running at that instant, `interrupted` when
   * the signal aborted while work was still running.
   */
  status: 'settled' | 'interrupted';
  /** Work that fulfilled by that instant and no earlier drain reported. */
  completed: number;
  /** Work that rejected by that instant and no earlier drain reported; each is logged. */
  failed: number;
  /** Work still running at that instant. */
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

/** One drain that is waiting for its scheduler to go idle or its signal to abort. */
interface WaitingDrain {
  /** Totals when the signal aborted; set at most once. */
  aborted?: DrainSnapshot;
  /** Resumes the drain, which then rechecks its state. */
  wake?: () => void;
  /** Records the abort boundary if the signal has aborted, and resumes the drain. */
  observeAbort(): void;
}

/** How often a waiting drain rechecks a signal whose abort event never arrived. */
const ABORT_RECHECK_MS = 50;

/** Whether `signal` is aborted; a broken custom signal counts as not aborted. */
function isAborted(signal: AbortSignal | undefined): boolean {
  try {
    return signal?.aborted === true;
  } catch {
    return false;
  }
}

/**
 * Calls `check` on the signal's abort event and on a timer, and returns the
 * cleanup. The timer is needed because an earlier host listener calling
 * `stopImmediatePropagation()` hides the event; on Workers it hides it from
 * `AbortSignal.any` dependents too. `check` must read `signal.aborted` itself.
 */
function watchAbort(signal: AbortSignal | undefined, check: () => void): () => void {
  if (!signal) return () => {};
  const timer = setInterval(check, ABORT_RECHECK_MS);
  // On Node, waiting for an abort must not keep the process alive.
  (timer as { unref?: () => void }).unref?.();
  try {
    signal.addEventListener('abort', check);
  } catch {
    // A broken custom signal is still covered by the timer.
  }
  return () => {
    clearInterval(timer);
    try {
      signal.removeEventListener('abort', check);
    } catch {
      // Ignore broken custom signal cleanup so a drain never rejects.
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
  const waitingDrains = new Set<WaitingDrain>();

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

  /**
   * Runs before every change to the totals, so a drain whose signal has already
   * aborted keeps the totals as they were at the abort, even when its abort
   * event has not been delivered yet.
   */
  function observeAborts(): void {
    for (const drain of waitingDrains) {
      drain.observeAbort();
    }
  }

  function settle(outcome: 'completed' | 'failed'): void {
    observeAborts();
    pendingCount -= 1;
    if (outcome === 'completed') completed += 1;
    else failed += 1;
    if (pendingCount !== 0) return;
    for (const drain of waitingDrains) {
      drain.wake?.();
    }
  }

  function hand(work: Promise<unknown>): void {
    observeAborts();
    pendingCount += 1;
    const settled: Promise<void> = Promise.resolve(work).then(
      () => settle('completed'),
      (error: unknown) => {
        settle('failed');
        report('background work failed', error);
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
      // Each drain reports the totals at the boundary that ended it: the signal's
      // abort, or finding the scheduler idle. Later work belongs to a later drain.
      const waiting: WaitingDrain = {
        observeAbort() {
          if (waiting.aborted || !isAborted(signal)) return;
          waiting.aborted = snapshot();
          waiting.wake?.();
        },
      };
      waiting.observeAbort();
      let stopWatching: (() => void) | undefined;
      if (!waiting.aborted && pendingCount > 0) {
        waitingDrains.add(waiting);
        stopWatching = watchAbort(signal, waiting.observeAbort);
        // Work handed in after an idle wake keeps this drain waiting.
        do {
          await new Promise<void>((resolve) => {
            waiting.wake = resolve;
            // An abort raised while the listener was being added had no wake to call.
            if (waiting.aborted) resolve();
          });
          waiting.observeAbort();
        } while (!waiting.aborted && pendingCount > 0);
        waitingDrains.delete(waiting);
      }
      const result = waiting.aborted ?? snapshot();
      // Report each settlement once: a later drain reports what settled after this snapshot.
      const drained: DeferredDrainResult = {
        status: result.pending === 0 ? 'settled' : 'interrupted',
        completed: Math.max(0, result.completed - reportedCompleted),
        failed: Math.max(0, result.failed - reportedFailed),
        pending: result.pending,
      };
      reportedCompleted = Math.max(reportedCompleted, result.completed);
      reportedFailed = Math.max(reportedFailed, result.failed);
      // Last, because a host-wrapped `removeEventListener` may hand in more work,
      // which belongs to a later drain.
      stopWatching?.();
      return drained;
    },
  };
}

/**
 * DATA-54: bookkeeping for the live-database commit-event suites, so no
 * fixture step deletes, drops or closes a pool while database work a test
 * started may still run, and every wait is bounded below the hook awaiting it.
 *
 * Two independent signals say whether work is still running: the promises
 * the suite tracks (every write, drain and concurrent batch goes through
 * `track` or `all`), and the connections its Kysely pools have checked out
 * (`countConnections` wraps each pool's dialect), which also catches a
 * statement or transaction whose promise nobody tracked.
 */
import type { DatabaseConnection, Dialect, Driver } from "kysely";

/** Per-session SQL limits the suites set (seconds); below the settle window. */
export const SQL_LIMIT_SECONDS = 20;
/** How long `settle` waits for running work; above the SQL limits. */
export const SETTLE_MS = 30_000;
/** Timeout of the hooks that settle, drop or close; above the settle window. */
export const HOOK_MS = 60_000;
/** Default bound on one handoff inside a test. */
export const HANDOFF_MS = 15_000;
/** Budget of a whole teardown (settle, cleanup SQL, pool close); below its hook. */
export const TEARDOWN_MS = HOOK_MS - 5_000;
/** Bound on one cleanup statement; just above the sessions' SQL limits. */
export const TEARDOWN_STEP_MS = SQL_LIMIT_SECONDS * 1_000 + 2_000;
/** Time a teardown always keeps for closing its pools. */
export const TEARDOWN_CLOSE_MS = 5_000;

export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** What `within` rejects with when its bound passes first. */
export class WaitTimeout extends Error {}

/** `promise`, or a rejection naming `label` once `ms` pass first. */
export async function within<T>(promise: Promise<T>, label: string, ms = HANDOFF_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new WaitTimeout(`timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `promise` is still pending after `ms`. */
export async function stillPending(promise: Promise<unknown>, ms = 300): Promise<boolean> {
  const marker = Symbol("pending");
  const winner = await Promise.race([
    promise.then(() => null, () => null),
    new Promise((done) => setTimeout(() => done(marker), ms)),
  ]);
  return winner === marker;
}

export interface TeardownStep {
  label: string;
  /** One cleanup statement; `undefined` when there is nothing to run. */
  run: () => Promise<unknown> | undefined;
}

export interface TeardownOptions {
  /** Names the teardown in the error it throws. */
  label: string;
  /** Cleanup statements, issued one at a time while the budget allows. */
  steps: TeardownStep[];
  /** Closes the suite's pools. */
  close: () => Promise<unknown>;
  budgetMs?: number;
  settleMs?: number;
  stepMs?: number;
  closeMs?: number;
}

export interface LiveWork {
  /** A release the test fires, and `settle` fires too if the test ended first. */
  gate(): { promise: Promise<void>; resolve: () => void };
  /** `work`, awaited by `settle` before the next test, reset, drop or pool close. */
  track<T>(work: Promise<T>): Promise<T>;
  /**
   * Every one of `works`, tracked, once all have settled; rejects with the
   * first failure. Unlike Promise.all, an early rejection never returns
   * while a sibling is still running.
   */
  all<T>(works: Array<Promise<T>>): Promise<T[]>;
  /** `dialect`, counting the connections its pool has checked out. */
  countConnections(dialect: Dialect): Dialect;
  /** What is still running, or "" when nothing is. */
  running(): string;
  /**
   * Fires every gate and waits, at most `ms`, until no tracked work runs and
   * no counted connection is checked out. Throws on a timeout; the work stays
   * tracked, so `assertNoLeak` keeps refusing.
   */
  settle(ms?: number): Promise<void>;
  /** Throws, naming `step`, while any work is still running. */
  assertNoLeak(step: string): void;
  /**
   * The suite's afterAll, finished within `budgetMs` (below the hook): settles,
   * then, unless work is still running, issues each cleanup statement only
   * while at least `stepMs` plus `closeMs` remain, bounds each by `stepMs`,
   * stops issuing SQL after one times out, and always closes the pools
   * (bounded) before the budget ends. Throws an AggregateError naming every
   * failure and every skipped statement. While work a test started is still
   * running it issues no SQL and leaves the pools open, so nothing is
   * dropped, deleted or closed under that work, and throws the leak.
   */
  teardown(options: TeardownOptions): Promise<void>;
}

export function liveWork(): LiveWork {
  const releases: Array<() => void> = [];
  // Each entry removes itself only when its work settles.
  const pending = new Set<Promise<unknown>>();
  let checkedOut = 0;

  const track = <T>(work: Promise<T>): Promise<T> => {
    const entry: Promise<unknown> = work.then(
      () => void pending.delete(entry),
      () => void pending.delete(entry),
    );
    pending.add(entry);
    return work;
  };

  const running = (): string => {
    const parts: string[] = [];
    if (pending.size > 0) parts.push(`${pending.size} tracked write(s) or drain(s)`);
    if (checkedOut > 0) parts.push(`${checkedOut} checked-out connection(s)`);
    return parts.join(" and ");
  };

  const settle = async (ms = SETTLE_MS): Promise<void> => {
    for (const release of releases.splice(0)) release();
    const deadline = Date.now() + ms;
    while (running()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`${running()} still running after ${ms} ms`);
      // A timer turn each time, so connection releases (I/O) can run.
      const tick = new Promise((done) => setTimeout(done, Math.min(left, 25)));
      await (pending.size > 0 ? Promise.race([Promise.allSettled([...pending]), tick]) : tick);
    }
  };

  const assertNoLeak = (step: string): void => {
    const still = running();
    if (still) throw new Error(`${still} still running; ${step} is skipped so it never runs under them`);
  };

  return {
    gate() {
      const parked = deferred();
      releases.push(() => parked.resolve());
      return parked;
    },
    track,
    async all<T>(works: Array<Promise<T>>): Promise<T[]> {
      const outcomes = await Promise.allSettled(works.map((work) => track(work)));
      const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      if (failed) throw failed.reason;
      return outcomes.map((outcome) => (outcome as PromiseFulfilledResult<T>).value);
    },
    countConnections(dialect: Dialect): Dialect {
      const countDriver = (driver: Driver): Driver =>
        new Proxy(driver, {
          get(target, key) {
            // Counted from the moment a checkout is requested until its
            // release has finished, so a statement waiting for a connection,
            // or a connection still being released, is never invisible.
            if (key === "acquireConnection") {
              return async () => {
                checkedOut++;
                try {
                  return await target.acquireConnection();
                } catch (error) {
                  checkedOut--;
                  throw error;
                }
              };
            }
            if (key === "releaseConnection") {
              return async (connection: DatabaseConnection) => {
                try {
                  await target.releaseConnection(connection);
                } finally {
                  checkedOut--;
                }
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      return new Proxy(dialect, {
        get(target, key) {
          if (key === "createDriver") return () => countDriver(target.createDriver());
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    running,
    settle,
    assertNoLeak,
    async teardown({
      label,
      steps,
      close,
      budgetMs = TEARDOWN_MS,
      settleMs = SETTLE_MS,
      stepMs = TEARDOWN_STEP_MS,
      closeMs = TEARDOWN_CLOSE_MS,
    }: TeardownOptions) {
      const deadline = Date.now() + budgetMs;
      const left = () => deadline - Date.now();
      await settle(Math.max(0, Math.min(settleMs, left() - closeMs))).catch(() => undefined);
      assertNoLeak(`${label}: its cleanup statements and pool close`);
      const failures: unknown[] = [];
      // Statements not issued: too little budget left, or an earlier one hung.
      const skipped: string[] = [];
      try {
        for (const [index, step] of steps.entries()) {
          if (left() < stepMs + closeMs) {
            skipped.push(...steps.slice(index).map((rest) => rest.label));
            break;
          }
          try {
            await within(Promise.resolve().then(() => step.run()), step.label, stepMs);
          } catch (error) {
            failures.push(error);
            if (error instanceof WaitTimeout) {
              // Its connection may still be busy; issue no further SQL.
              skipped.push(...steps.slice(index + 1).map((rest) => rest.label));
              break;
            }
          }
        }
      } finally {
        try {
          await within(close(), `${label}: closing its pools`, Math.max(1, left()));
        } catch (error) {
          failures.push(error);
        }
      }
      if (skipped.length > 0) {
        failures.push(new Error(`${label}: skipped cleanup within its ${budgetMs} ms budget: ${skipped.join("; ")}`));
      }
      if (failures.length > 0) throw new AggregateError(failures, `${label} failed`);
    },
  };
}

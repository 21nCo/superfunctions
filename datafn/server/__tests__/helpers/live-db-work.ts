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
 *
 * The suites register their pools and the server session id of every fixture
 * connection, so a teardown that finds work still running (or a cleanup
 * statement that hangs) ends those sessions from a connection outside the
 * pools and still accounts for every pool close.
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
/** Time a teardown always keeps for ending fixture sessions after a leak or hang. */
export const TEARDOWN_TERMINATE_MS = 5_000;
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

/**
 * Ends each of `sessions` with `end`, one at a time: a failure for one id
 * never stops the attempt for the next. `isGone` marks an error that means
 * the session had already ended (not a failure). Once `signal` aborts (the
 * caller's bound passed) no further id is attempted. Throws one
 * AggregateError naming every id that failed.
 */
export async function endEach(
  sessions: readonly number[],
  end: (session: number) => Promise<unknown>,
  options: { isGone?: (error: unknown) => boolean; signal?: AbortSignal } = {},
): Promise<void> {
  const failures: unknown[] = [];
  for (const session of sessions) {
    if (options.signal?.aborted) {
      failures.push(new Error(`session ${session} not ended: the bound passed`));
      continue;
    }
    try {
      await end(session);
    } catch (error) {
      if (!options.isGone?.(error)) failures.push(new Error(`session ${session}: ${String(error)}`, { cause: error }));
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `could not end fixture session(s): ${failures.map(String).join("; ")}`);
}

/** A short-lived admin connection a terminator ends sessions from. */
export interface AdminSession {
  end(): Promise<unknown>;
  destroy(): void;
}

/**
 * Runs `use` on `session`, then ends it. Until `end()` settles the session
 * stays abortable: once `signal` aborts (the caller's bound passed), during
 * `use` or during `end()`, the session is destroyed and no longer waited
 * for. Throws `use`'s failure and an `end()` failure, both when both fail.
 */
export async function withAdminSession<S extends AdminSession>(
  session: S,
  signal: AbortSignal,
  use: (session: S) => Promise<unknown>,
): Promise<void> {
  let destroyed = false;
  const drop = () => {
    if (destroyed) return;
    destroyed = true;
    session.destroy();
  };
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    if (signal.aborted) resolve(ABORTED);
    signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });
  signal.addEventListener("abort", drop, { once: true });
  const failures: unknown[] = [];
  try {
    try {
      await use(session);
    } catch (error) {
      failures.push(error);
    }
    if (signal.aborted) {
      drop();
    } else {
      const ended = session.end().then(() => null, (error: unknown) => ({ error }));
      const outcome = await Promise.race([ended, aborted]);
      if (outcome === ABORTED) {
        drop();
        failures.push(new Error("admin session not ended before the bound passed; destroyed"));
      } else if (outcome) {
        failures.push(new Error(`admin session failed to end: ${String(outcome.error)}`, { cause: outcome.error }));
      }
    }
  } finally {
    signal.removeEventListener("abort", drop);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `admin session: ${failures.map(String).join("; ")}`);
}

const ABORTED = Symbol("aborted");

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

/** A connection pool the suite opened (a Kysely instance). */
export interface LivePool {
  destroy(): Promise<unknown>;
}

export interface TeardownOptions {
  /** Names the teardown in the error it throws. */
  label: string;
  /** Cleanup statements, issued one at a time while the budget allows. */
  steps: TeardownStep[];
  /**
   * Ends those of `sessions` (server session ids) still open, from a
   * short-lived connection outside the suite's pools. `signal` aborts when
   * its bound passes: the terminator then destroys that connection rather
   * than waiting for it to end.
   */
  terminate: (sessions: readonly number[], signal: AbortSignal) => Promise<unknown>;
  budgetMs?: number;
  settleMs?: number;
  stepMs?: number;
  terminateMs?: number;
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
  /** Records the server session id of a fixture connection, for `teardown`. */
  session(id: number): void;
  /** Registers a pool; `teardown` closes every pool still registered. */
  addPool(pool: LivePool): void;
  /** Closes `pool`, tracked; it stays registered until its close settles. */
  closePool(pool: LivePool): Promise<void>;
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
   * The suite's afterAll, finished within `budgetMs` (below the hook). It
   * settles, then, unless work is still running, issues each cleanup
   * statement only while at least `stepMs`, `terminateMs` and `closeMs`
   * remain, bounds each by `stepMs`, and stops issuing SQL after one times
   * out. While work a test started is still running it issues no cleanup SQL
   * at all, so nothing is dropped or deleted under that work. After such a
   * leak, or a statement that timed out, it ends every recorded fixture
   * session with `terminate` (bounded by `terminateMs`). It always closes
   * every registered pool, each bounded and all settled, before the budget
   * ends. Throws one AggregateError naming the leak, every failure, every
   * failed pool close and every skipped statement.
   */
  teardown(options: TeardownOptions): Promise<void>;
}

export function liveWork(): LiveWork {
  const releases: Array<() => void> = [];
  // Each entry removes itself only when its work settles.
  const pending = new Set<Promise<unknown>>();
  let checkedOut = 0;
  const sessions = new Set<number>();
  const pools = new Set<LivePool>();
  // A close in progress, shared by closePool and teardown so no pool is destroyed twice.
  const closing = new Map<LivePool, Promise<unknown>>();
  const closeOnce = (pool: LivePool): Promise<unknown> => {
    let closed = closing.get(pool);
    if (!closed) {
      closed = Promise.resolve()
        .then(() => pool.destroy())
        .finally(() => void pools.delete(pool));
      closing.set(pool, closed);
    }
    return closed;
  };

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
    session(id: number) {
      sessions.add(id);
    },
    addPool(pool: LivePool) {
      pools.add(pool);
    },
    async closePool(pool: LivePool) {
      await track(closeOnce(pool));
    },
    running,
    settle,
    assertNoLeak,
    async teardown({
      label,
      steps,
      terminate,
      budgetMs = TEARDOWN_MS,
      settleMs = SETTLE_MS,
      stepMs = TEARDOWN_STEP_MS,
      terminateMs = TEARDOWN_TERMINATE_MS,
      closeMs = TEARDOWN_CLOSE_MS,
    }: TeardownOptions) {
      const deadline = Date.now() + budgetMs;
      const left = () => deadline - Date.now();
      const reserve = terminateMs + closeMs;
      await settle(Math.max(0, Math.min(settleMs, left() - reserve))).catch(() => undefined);
      const failures: unknown[] = [];
      // Statements not issued: work still running, too little budget left, or an earlier one hung.
      const skipped: string[] = [];
      let endSessions = false;
      try {
        assertNoLeak(`${label}: cleanup SQL`);
      } catch (leak) {
        failures.push(leak);
        skipped.push(...steps.map((step) => step.label));
        endSessions = true;
      }
      for (const [index, step] of (endSessions ? [] : steps).entries()) {
        if (left() < stepMs + reserve) {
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
            endSessions = true;
            break;
          }
        }
      }
      if (endSessions && sessions.size > 0) {
        // Ends the leaked work's sessions (it then fails) and any hung statement's.
        const ids = [...sessions];
        const bound = new AbortController();
        try {
          await within(
            Promise.resolve().then(() => terminate(ids, bound.signal)),
            `${label}: ending fixture sessions ${ids.join(", ")}`,
            Math.max(1, Math.min(terminateMs, left() - closeMs)),
          );
        } catch (error) {
          failures.push(error);
        } finally {
          // Settled or not, the terminator's connection is no longer waited for.
          bound.abort();
        }
      }
      // Every pool, each bounded; one failure never returns before a sibling settles.
      const closes = await Promise.allSettled(
        [...pools].map((pool, index) =>
          within(closeOnce(pool), `${label}: closing pool ${index + 1}`, Math.max(1, left())),
        ),
      );
      for (const closed of closes) if (closed.status === "rejected") failures.push(closed.reason);
      if (skipped.length > 0) {
        failures.push(new Error(`${label}: skipped cleanup within its ${budgetMs} ms budget: ${skipped.join("; ")}`));
      }
      if (failures.length > 0) throw new AggregateError(failures, `${label} failed`);
    },
  };
}

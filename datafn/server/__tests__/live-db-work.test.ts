/**
 * DATA-54: the live-database suites' leak bookkeeping. A reset, drop or pool
 * close must refuse while any database work a test started is still running,
 * including a sibling of a concurrent batch whose other member already failed.
 */
import type { DatabaseConnection, Dialect, Driver } from "kysely";
import { describe, expect, it } from "vitest";
import { deferred, endEach, liveWork, stillPending, withAdminSession } from "./helpers/live-db-work.js";

function fakeDriver(overrides: Partial<Record<"acquireConnection" | "releaseConnection", (...args: never[]) => Promise<unknown>>>) {
  return {
    init: async () => undefined,
    acquireConnection: async () => ({}) as DatabaseConnection,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
    ...overrides,
  } as unknown as Driver;
}

describe("live database work bookkeeping", () => {
  it("keeps a batch running, and resets refused, until every sibling of a failed member settles", async () => {
    const work = liveWork();
    const sibling = deferred<string>();
    const batch = work.all([Promise.reject(new Error("drain failed")), sibling.promise]);
    batch.catch(() => undefined);

    // Promise.all would already have rejected here, with the sibling running.
    expect(await stillPending(batch, 50)).toBe(true);
    expect(() => work.assertNoLeak("reset")).toThrow(/1 tracked write\(s\) or drain\(s\) still running; reset is skipped/);
    await expect(work.settle(50)).rejects.toThrow(/still running after 50 ms/);
    expect(() => work.assertNoLeak("afterAll")).toThrow(/afterAll is skipped/);

    sibling.resolve("done");
    await expect(batch).rejects.toThrow("drain failed");
    await work.settle(50);
    expect(() => work.assertNoLeak("reset")).not.toThrow();
  });

  it("returns every result of a batch that succeeds", async () => {
    const work = liveWork();
    expect(await work.all([Promise.resolve(1), Promise.resolve(2)])).toEqual([1, 2]);
    expect(work.running()).toBe("");
  });

  it("fires parked gates when settling, and waits for the work they hold", async () => {
    const work = liveWork();
    const parked = work.gate();
    let finished = false;
    work.track(parked.promise.then(() => {
      finished = true;
    }));
    await work.settle(1_000);
    expect(finished).toBe(true);
    expect(work.running()).toBe("");
  });

  it("refuses while a counted pool has a connection checked out, even with no tracked promise", async () => {
    const work = liveWork();
    const connection = {} as DatabaseConnection;
    const driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    } as unknown as Driver;
    const dialect = work.countConnections({ createDriver: () => driver } as unknown as Dialect);
    const counted = dialect.createDriver();
    await counted.init();

    const held = await counted.acquireConnection();
    expect(held).toBe(connection);
    expect(() => work.assertNoLeak("dropping tables")).toThrow(/1 checked-out connection\(s\) still running/);
    await expect(work.settle(50)).rejects.toThrow(/checked-out connection/);

    setTimeout(() => void counted.releaseConnection(held), 20);
    await work.settle(1_000);
    expect(() => work.assertNoLeak("dropping tables")).not.toThrow();
  });

  it("counts a checkout from the moment it is requested, until its release has finished", async () => {
    const work = liveWork();
    const checkout = deferred<DatabaseConnection>();
    const release = deferred();
    const counted = work
      .countConnections({ createDriver: () => fakeDriver({ acquireConnection: () => checkout.promise, releaseConnection: () => release.promise }) } as unknown as Dialect)
      .createDriver();

    // A statement still waiting for a connection.
    const acquiring = counted.acquireConnection();
    await expect(work.settle(50)).rejects.toThrow(/1 checked-out connection/);
    expect(() => work.assertNoLeak("reset")).toThrow(/1 checked-out connection\(s\) still running/);

    checkout.resolve({} as DatabaseConnection);
    const connection = await acquiring;
    // A connection whose release has not finished.
    const releasing = counted.releaseConnection(connection);
    await expect(work.settle(50)).rejects.toThrow(/1 checked-out connection/);
    expect(() => work.assertNoLeak("reset")).toThrow(/checked-out connection/);

    release.resolve();
    await releasing;
    await work.settle(50);
    expect(() => work.assertNoLeak("reset")).not.toThrow();
  });

  it("stops counting a checkout that fails", async () => {
    const work = liveWork();
    const counted = work
      .countConnections({ createDriver: () => fakeDriver({ acquireConnection: async () => Promise.reject(new Error("pool closed")) }) } as unknown as Dialect)
      .createDriver();
    await expect(counted.acquireConnection()).rejects.toThrow("pool closed");
    expect(work.running()).toBe("");
  });

  /** A pool whose close the test controls, logging to `log`. */
  function pool(log: string[], name: string, destroy: () => Promise<unknown> = async () => undefined) {
    return {
      destroy: async () => {
        log.push(`close ${name}`);
        return destroy();
      },
    };
  }

  const messagesOf = (failure: unknown) => (failure as AggregateError).errors.map((error: Error) => error.message);

  it("stops issuing cleanup SQL once a statement hangs, ends the fixture sessions, then closes every pool before the budget ends", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.session(11);
    work.session(12);
    work.addPool(pool(log, "a"));
    work.addPool(pool(log, "b"));
    const started = Date.now();
    const failure = await work
      .teardown({
        label: "cleanup",
        steps: ["drop notes", "drop attachments", "delete events"].map((label) => ({
          label,
          run: () => {
            log.push(label);
            return new Promise(() => undefined);
          },
        })),
        terminate: async (sessions) => void log.push(`terminate ${sessions.join(",")}`),
        budgetMs: 700,
        settleMs: 50,
        stepMs: 100,
        terminateMs: 50,
        closeMs: 50,
      })
      .then(() => null, (error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(700);
    expect(log).toEqual(["drop notes", "terminate 11,12", "close a", "close b"]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(messagesOf(failure)).toEqual([
      "timed out waiting for drop notes",
      "cleanup: skipped cleanup within its 700 ms budget: drop attachments; delete events",
    ]);
  });

  it("issues no statement it has no time left for, and bounds a pool close that hangs", async () => {
    const work = liveWork();
    const issued: string[] = [];
    work.addPool({ destroy: () => new Promise(() => undefined) });
    const started = Date.now();
    const failure = await work
      .teardown({
        label: "cleanup",
        steps: ["slow drop", "drop fences"].map((label) => ({
          label,
          run: async () => {
            issued.push(label);
            await new Promise((done) => setTimeout(done, 120));
          },
        })),
        terminate: async () => void issued.push("terminate"),
        budgetMs: 300,
        settleMs: 50,
        stepMs: 150,
        terminateMs: 25,
        closeMs: 25,
      })
      .then(() => null, (error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(400);
    // 300 - 120 ms left after the first drop is below stepMs + terminateMs + closeMs.
    // Nothing hung and nothing leaked, so no session is ended.
    expect(issued).toEqual(["slow drop"]);
    expect(messagesOf(failure)).toEqual([
      "timed out waiting for cleanup: closing pool 1",
      "cleanup: skipped cleanup within its 300 ms budget: drop fences",
    ]);
  });

  it("on a leak issues no cleanup SQL, ends the fixture sessions, then closes every pool, reporting the leak and each failed close", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.track(new Promise(() => undefined));
    work.session(7);
    work.addPool(pool(log, "a", async () => Promise.reject(new Error("pool a would not close"))));
    work.addPool(pool(log, "b"));
    const started = Date.now();
    const failure = await work
      .teardown({
        label: "cleanup",
        steps: [{ label: "drop notes", run: async () => void log.push("drop notes") }],
        terminate: async (sessions) => void log.push(`terminate ${sessions.join(",")}`),
        budgetMs: 300,
        settleMs: 50,
        terminateMs: 50,
        closeMs: 50,
      })
      .then(() => null, (error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(300);
    expect(log).toEqual(["terminate 7", "close a", "close b"]);
    expect(messagesOf(failure)).toEqual([
      "1 tracked write(s) or drain(s) still running; cleanup: cleanup SQL is skipped so it never runs under them",
      "pool a would not close",
      "cleanup: skipped cleanup within its 300 ms budget: drop notes",
    ]);
  });

  it("bounds a session termination that hangs and still closes the pools", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.track(new Promise(() => undefined));
    work.session(7);
    work.addPool(pool(log, "a"));
    const failure = await work
      .teardown({
        label: "cleanup",
        steps: [],
        terminate: () => new Promise(() => undefined),
        budgetMs: 300,
        settleMs: 50,
        terminateMs: 50,
        closeMs: 50,
      })
      .then(() => null, (error: unknown) => error);
    expect(log).toEqual(["close a"]);
    expect(messagesOf(failure)[1]).toBe("timed out waiting for cleanup: ending fixture sessions 7");
  });

  it("still attempts every session after one fails to end, and reports each failure", async () => {
    const attempted: number[] = [];
    const failure = await endEach(
      [1, 2, 3],
      async (id) => {
        attempted.push(id);
        if (id === 1) throw new Error("access denied");
        if (id === 3) throw Object.assign(new Error("Unknown thread id"), { errno: 1094 });
      },
      { isGone: (error) => (error as { errno?: number }).errno === 1094 },
    ).then(() => null, (error: unknown) => error);
    expect(attempted).toEqual([1, 2, 3]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map(String)).toEqual(["Error: session 1: Error: access denied"]);
    // Sessions already gone are not failures.
    await expect(endEach([3], async () => Promise.reject(Object.assign(new Error("gone"), { errno: 1094 })), {
      isGone: (error) => (error as { errno?: number }).errno === 1094,
    })).resolves.toBeUndefined();
  });

  it("aborts the terminator's signal when its bound passes, so it drops its connection", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.track(new Promise(() => undefined));
    work.session(7);
    work.session(8);
    work.addPool(pool(log, "a"));
    let signal: AbortSignal | undefined;
    const attempted: number[] = [];
    await work
      .teardown({
        label: "cleanup",
        steps: [],
        terminate: (sessions, bound) => {
          signal = bound;
          bound.addEventListener("abort", () => log.push("drop admin connection"));
          // The first KILL hangs past the bound; the second is then not attempted.
          return endEach(sessions, (id) => {
            attempted.push(id);
            return new Promise(() => undefined);
          }, { signal: bound });
        },
        budgetMs: 300,
        settleMs: 50,
        terminateMs: 50,
        closeMs: 50,
      })
      .catch(() => undefined);
    expect(signal?.aborted).toBe(true);
    expect(attempted).toEqual([7]);
    expect(log).toEqual(["drop admin connection", "close a"]);
  });

  /** An admin session whose KILLs succeed and whose end() does `end`. */
  function adminSession(log: string[], end: () => Promise<unknown>) {
    return {
      query: async (id: number) => log.push(`kill ${id}`),
      end: () => {
        log.push("end admin connection");
        return end();
      },
      destroy: () => log.push("destroy admin connection"),
    };
  }

  it("destroys an admin connection whose end() hangs once the bound passes, and finishes under budget", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.track(new Promise(() => undefined));
    work.session(7);
    work.addPool(pool(log, "a"));
    const started = Date.now();
    const failure = await work
      .teardown({
        label: "cleanup",
        steps: [],
        terminate: (sessions, bound) =>
          withAdminSession(adminSession(log, () => new Promise(() => undefined)), bound, (session) =>
            endEach(sessions, (id) => session.query(id), { signal: bound })),
        budgetMs: 300,
        settleMs: 50,
        terminateMs: 50,
        closeMs: 50,
      })
      .then(() => null, (error: AggregateError) => error);
    expect(Date.now() - started).toBeLessThan(300);
    expect(log).toEqual(["kill 7", "end admin connection", "destroy admin connection", "close a"]);
    expect(String(failure?.errors.map(String))).toContain("ending fixture sessions 7");
  });

  it("reports an admin connection whose end() fails, after ending every session", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.track(new Promise(() => undefined));
    work.session(7);
    work.session(8);
    work.addPool(pool(log, "a"));
    const failure = await work
      .teardown({
        label: "cleanup",
        steps: [],
        terminate: (sessions, bound) =>
          withAdminSession(adminSession(log, async () => { throw new Error("end refused"); }), bound, (session) =>
            endEach(sessions, (id) => session.query(id), { signal: bound })),
        budgetMs: 300,
        settleMs: 50,
        terminateMs: 50,
        closeMs: 50,
      })
      .then(() => null, (error: AggregateError) => error);
    expect(log).toEqual(["kill 7", "kill 8", "end admin connection", "close a"]);
    expect(String(failure?.errors.map(String))).toContain("admin session failed to end: Error: end refused");
  });

  it("does not return on one rejected pool close while a sibling close is still pending", async () => {
    const work = liveWork();
    const log: string[] = [];
    const slow = deferred();
    let siblingClosed = false;
    work.addPool(pool(log, "a", async () => Promise.reject(new Error("pool a would not close"))));
    work.addPool(pool(log, "b", async () => {
      await slow.promise;
      siblingClosed = true;
    }));
    const teardown = work.teardown({ label: "cleanup", steps: [], terminate: async () => undefined });
    teardown.catch(() => undefined);
    // Promise.all would already have rejected here, with pool b still closing.
    expect(await stillPending(teardown, 50)).toBe(true);
    slow.resolve();
    const failure = await teardown.then(() => null, (error: unknown) => error);
    expect(siblingClosed).toBe(true);
    expect(messagesOf(failure)).toEqual(["pool a would not close"]);
  });

  it("keeps a closing pool registered until its close settles, so teardown accounts for it, and never closes it twice", async () => {
    const work = liveWork();
    const log: string[] = [];
    const closing = pool(log, "a", () => new Promise(() => undefined));
    work.addPool(closing);
    const stopped = work.closePool(closing);
    stopped.catch(() => undefined);
    expect(() => work.assertNoLeak("reset")).toThrow(/1 tracked/);
    const failure = await work
      .teardown({ label: "cleanup", steps: [], terminate: async () => undefined, budgetMs: 300, settleMs: 50, terminateMs: 50, closeMs: 50 })
      .then(() => null, (error: unknown) => error);
    expect(log).toEqual(["close a"]);
    expect(messagesOf(failure)).toEqual([
      "1 tracked write(s) or drain(s) still running; cleanup: cleanup SQL is skipped so it never runs under them",
      "timed out waiting for cleanup: closing pool 1",
    ]);
  });

  it("runs every cleanup statement and closes the pools when time allows, ending no session", async () => {
    const work = liveWork();
    const log: string[] = [];
    work.session(3);
    work.addPool(pool(log, "a"));
    await work.teardown({
      label: "cleanup",
      steps: ["a", "b", "c"].map((label) => ({ label, run: async () => void log.push(label) })),
      terminate: async () => void log.push("terminate"),
    });
    expect(log).toEqual(["a", "b", "c", "close a"]);
  });
});

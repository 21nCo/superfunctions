/**
 * DATA-54: the live-database suites' leak bookkeeping. A reset, drop or pool
 * close must refuse while any database work a test started is still running,
 * including a sibling of a concurrent batch whose other member already failed.
 */
import type { DatabaseConnection, Dialect, Driver } from "kysely";
import { describe, expect, it } from "vitest";
import { deferred, liveWork, stillPending } from "./helpers/live-db-work.js";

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

  it("stops issuing cleanup SQL once a statement hangs, and still closes the pools before the budget ends", async () => {
    const work = liveWork();
    const issued: string[] = [];
    let closed = false;
    const started = Date.now();
    const teardown = work.teardown({
      label: "cleanup",
      steps: ["drop notes", "drop attachments", "delete events"].map((label) => ({
        label,
        run: () => {
          issued.push(label);
          return new Promise(() => undefined);
        },
      })),
      close: async () => {
        closed = true;
      },
      budgetMs: 600,
      settleMs: 50,
      stepMs: 100,
      closeMs: 50,
    });
    const failure = await teardown.then(() => null, (error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(600);
    expect(issued).toEqual(["drop notes"]);
    expect(closed).toBe(true);
    expect(failure).toBeInstanceOf(AggregateError);
    const messages = (failure as AggregateError).errors.map((error: Error) => error.message);
    expect(messages).toEqual([
      "timed out waiting for drop notes",
      "cleanup: skipped cleanup within its 600 ms budget: drop attachments; delete events",
    ]);
  });

  it("issues no statement it has no time left for, and bounds a pool close that hangs", async () => {
    const work = liveWork();
    const issued: string[] = [];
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
        close: () => new Promise(() => undefined),
        budgetMs: 300,
        settleMs: 50,
        stepMs: 150,
        closeMs: 50,
      })
      .then(() => null, (error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(400);
    // 300 - 120 ms left after the first drop is below stepMs + closeMs.
    expect(issued).toEqual(["slow drop"]);
    const messages = (failure as AggregateError).errors.map((error: Error) => error.message);
    expect(messages).toEqual([
      "timed out waiting for cleanup: closing its pools",
      "cleanup: skipped cleanup within its 300 ms budget: drop fences",
    ]);
  });

  it("issues no SQL and closes no pool while work a test started is still running", async () => {
    const work = liveWork();
    work.track(new Promise(() => undefined));
    let ran = false;
    const started = Date.now();
    await expect(
      work.teardown({
        label: "cleanup",
        steps: [{ label: "drop notes", run: async () => void (ran = true) }],
        close: async () => void (ran = true),
        budgetMs: 300,
        settleMs: 50,
        closeMs: 50,
      }),
    ).rejects.toThrow(/1 tracked write\(s\) or drain\(s\) still running; cleanup: its cleanup statements and pool close is skipped/);
    expect(Date.now() - started).toBeLessThan(300);
    expect(ran).toBe(false);
  });

  it("runs every cleanup statement and closes the pools when time allows", async () => {
    const work = liveWork();
    const issued: string[] = [];
    let closed = false;
    await work.teardown({
      label: "cleanup",
      steps: ["a", "b", "c"].map((label) => ({ label, run: async () => void issued.push(label) })),
      close: async () => void (closed = true),
    });
    expect(issued).toEqual(["a", "b", "c"]);
    expect(closed).toBe(true);
  });
});

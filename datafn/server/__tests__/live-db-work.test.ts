/**
 * DATA-54: the live-database suites' leak bookkeeping. A reset, drop or pool
 * close must refuse while any database work a test started is still running,
 * including a sibling of a concurrent batch whose other member already failed.
 */
import type { DatabaseConnection, Dialect, Driver } from "kysely";
import { describe, expect, it } from "vitest";
import { deferred, liveWork, stillPending } from "./helpers/live-db-work.js";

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
});

/** A week read from a DataFn server has the days of the same week read from storage. */
import { afterEach, describe, expect, it, vi } from "vitest";
// @datafn/server resolves to its source through the alias in vitest.config.ts.
import { createDatafnServer } from "@datafn/server";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { time, type DatafnSchema } from "@datafn/core";
import { createDatafnClient, MemoryStorageAdapter } from "../src/index.js";

const schema: DatafnSchema = {
  resources: [{ name: "task", version: 1, fields: [{ name: "due", type: "number", required: false }] }],
};
// 17 May 2026 is a Sunday.
const wednesday = "2026-05-20T06:30:00.000Z";
/** One row at noon in Kolkata on each day from 10 to 24 May; its id names the day. */
const rows = Array.from({ length: 15 }, (_, index) => ({
  id: `task:${index + 10}`,
  due: Date.parse(`2026-05-${index + 10}T06:30:00.000Z`),
}));

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe("the first day of a week", () => {
  it.each([
    ["the configured Sunday", 0, time.week("due", wednesday), 17],
    ["the configured Sunday with a named timezone", 0, time.week("due", wednesday, { timezone: "Asia/Kolkata" }), 17],
    ["the Monday of the clause", 0, time.week("due", wednesday, { weekStartsOn: 1 }), 18],
    ["the Sunday of the clause", undefined, time.week("due", wednesday, { weekStartsOn: 0 }), 17],
  ] as const)("is %s in a query, a batch and a signal, as in storage", async (_name, weekStartsOn, temporal, first) => {
    const server = await createDatafnServer({
      schema, database: memoryAdapter(), allowUnknownResources: true, debug: true,
    });
    closers.push(() => server.close());
    const connect = (storage?: MemoryStorageAdapter) => {
      const client = createDatafnClient<DatafnSchema>({
        schema,
        clientId: "test-client",
        storage,
        temporal: { timezone: "user", detectTimezone: () => "Asia/Kolkata", weekStartsOn },
        sync: {
          remote: "http://datafn.test/datafn",
          http: { fetch: async (input, init) => server.router.handle(new Request(input, init)) },
        },
      });
      closers.push(() => client.destroy());
      return client;
    };
    const remote = connect();
    const storage = new MemoryStorageAdapter(["task"]);
    for (const { id, due } of rows) {
      await remote.table("task").mutate({ operation: "insert", id, record: { due } });
      await storage.upsertRecord("task", { id, due });
    }
    await storage.setHydrationState("task", "hydrating");
    await storage.setHydrationState("task", "ready");

    const query = { resource: "task", version: 1, temporal, sort: ["id:asc"] };
    const ids = (result: any): string[] => (result?.data ?? result ?? []).map(({ id }: { id: string }) => id);
    const week = rows.slice(first - 10, first - 3).map(({ id }) => id);

    expect(ids(await connect(storage).query(query))).toEqual(week);
    expect(ids(await remote.query(query))).toEqual(week);
    expect(((await remote.query([query, query])) as unknown[]).map(ids)).toEqual([week, week]);
    const live = remote.table("task").signal({ temporal, sort: ["id:asc"] });
    live.subscribe(() => {});
    await vi.waitFor(() => expect(ids(live.get())).toEqual(week));
  });
});

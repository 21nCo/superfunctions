/** The timezone of date clauses in the reads a client sends to the server. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateFilter,
  normalizeTemporalQuery,
  time,
  TIMEZONE_CHANGE_RESOURCE_NAME,
  type DatafnSchema,
  type DatafnTemporalClause,
  type DatafnTemporalConfig,
} from "@datafn/core";
import {
  createDatafnClient,
  MemoryStorageAdapter,
  type DatafnClientConfig,
  type DatafnRemoteAdapter,
} from "../src/index.js";

const HOUR = 3_600_000;
const schema: DatafnSchema = {
  resources: [{ name: "task", version: 1, fields: [{ name: "due", type: "number", required: false }] }],
};

type Row = { id: string; due: number };
const hourly = (from: string, hours: number): Row[] =>
  Array.from({ length: hours }, (_, hour) => ({
    id: `task:${String(hour).padStart(3, "0")}`,
    due: Date.parse(from) + hour * HOUR,
  }));

/** Local days. `now` falls on another day in UTC, and so does `wallTime` when it is read as UTC. */
const days = [
  {
    zone: "Asia/Kolkata", now: "2026-05-17T19:30:00.000Z", wallTime: "2026-05-18T23:00:00",
    start: "2026-05-17T18:30:00.000Z", hours: 24,
  },
  {
    zone: "Europe/Berlin", now: "2026-03-28T23:30:00.000Z", wallTime: "2026-03-29T23:30:00",
    start: "2026-03-28T23:00:00.000Z", hours: 23,
  },
  {
    zone: "Europe/Berlin", now: "2026-10-24T22:30:00.000Z", wallTime: "2026-10-25T23:30:00",
    start: "2026-10-24T22:00:00.000Z", hours: 25,
  },
  {
    zone: "America/Los_Angeles", now: "2026-05-19T06:30:00.000Z", wallTime: "2026-05-18T00:15:00",
    start: "2026-05-18T07:00:00.000Z", hours: 24,
  },
];
const rowsAround = (day: (typeof days)[number]) =>
  hourly(new Date(Date.parse(day.start) - 24 * HOUR).toISOString(), 72);
const KOLKATA = days[0]!;
const londonThenKolkata = [
  { id: "timezoneChange:1", timezone: "Europe/London", effectiveFrom: 0, recordedAt: 0 },
  {
    id: "timezoneChange:2",
    timezone: "Asia/Kolkata",
    effectiveFrom: Date.parse("2026-05-01T00:00:00.000Z"),
    recordedAt: Date.parse("2026-05-01T00:00:00.000Z"),
  },
];

const inTokyo = [{ id: "timezoneChange:3", timezone: "Asia/Tokyo", effectiveFrom: 0, recordedAt: 0 }];

/** Runs `read` as a process in `zone` does. */
function inProcessZone<T>(zone: string, read: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    return read();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

/**
 * A server in UTC. It reads "user" and no timezone as UTC, and keeps the
 * timezone changes it is sent. `query` gets the reads of tasks, `load` those
 * of the timezone changes.
 */
function fakeServer(rows: Row[] = [], recorded: unknown[] = []) {
  const changes = [...recorded];
  const read = (input: Record<string, any>) => {
    const { filters } = inProcessZone("UTC", () => normalizeTemporalQuery(input));
    const data = rows.filter((row) => !filters || evaluateFilter(row, filters));
    return { data, nextCursor: null, ...(input.count && { count: data.length }) };
  };
  const query = vi.fn(async (input: any): Promise<any> => ({
    ok: true,
    result: Array.isArray(input) ? input.map(read) : read(input),
  }));
  const load = vi.fn(async (): Promise<any> => ({ ok: true, result: { data: [...changes], nextCursor: null } }));
  const search = vi.fn(async (_input: any) => ({ results: [] }));
  const mutation = vi.fn(async (input: any) => {
    changes.push(...[input].flat().map((entry) => entry.record));
    return { ok: true, result: { ok: true } };
  });
  const unused = async () => ({ ok: true, result: {} });
  const remoteAdapter = {
    query: (input: any) => (input.resource === TIMEZONE_CHANGE_RESOURCE_NAME ? load() : query(input)),
    search, mutation, transact: unused, seed: unused,
    clone: unused, pull: unused, push: unused, reconcile: unused,
  } as unknown as DatafnRemoteAdapter;
  return {
    query,
    load,
    search,
    mutation,
    sync: { mode: "sync" as const, remoteAdapter },
    /** The date clauses of each read of tasks. */
    sent: () => query.mock.calls.map(([input]) =>
      Array.isArray(input) ? input.map((entry) => entry.temporal) : input.temporal),
    /** The timezone each read of tasks names. */
    zones: () => query.mock.calls.map(([input]) => input.temporal.timezone),
  };
}

/** An answer of the server that comes when `resolve` is called. */
function heldAnswer() {
  let resolve!: (answer: unknown) => void;
  const promise = new Promise<any>((done) => { resolve = done; });
  return { promise, resolve };
}

const clients: Array<{ destroy(): Promise<unknown> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.destroy()));
});

function setup(
  server: ReturnType<typeof fakeServer>,
  temporal: DatafnClientConfig<DatafnSchema>["temporal"] = inZone("Asia/Kolkata"),
  config: Partial<DatafnClientConfig<DatafnSchema>> = {},
) {
  const client = createDatafnClient<DatafnSchema>({
    schema, clientId: "test-client", namespace: "first", sync: server.sync, temporal, ...config,
  });
  clients.push(client);
  return client;
}

const inZone = (zone: string) => ({ timezone: "user", detectTimezone: () => zone });
const setNow = (now: string) => vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
const tasks = (temporal: DatafnTemporalClause | DatafnTemporalClause[]) =>
  ({ resource: "task", version: 1, temporal, sort: ["id:asc"] });

/** Stores the timezone changes as the first load of their table does. */
async function storeChanges(storage: MemoryStorageAdapter, changes: Array<Record<string, any>>) {
  await storage.setHydrationState(TIMEZONE_CHANGE_RESOURCE_NAME, "hydrating");
  for (const change of changes) await storage.upsertRecord(TIMEZONE_CHANGE_RESOURCE_NAME, change);
  await storage.setHydrationState(TIMEZONE_CHANGE_RESOURCE_NAME, "ready");
}

async function storageWith(rows: Row[], state: "hydrating" | "ready", changes: Array<Record<string, any>> = []) {
  const storage = new MemoryStorageAdapter(["task"]);
  for (const row of rows) await storage.upsertRecord("task", row);
  if (changes.length) await storeChanges(storage, changes);
  await storage.setHydrationState("task", "hydrating");
  if (state === "ready") await storage.setHydrationState("task", "ready");
  return storage;
}

/** A client in Kolkata whose local search finds every row, with a mounted live query of today. */
function setupWithSearch(server: ReturnType<typeof fakeServer>, rows: Row[], config: Partial<DatafnClientConfig<DatafnSchema>>) {
  const searchProvider = {
    name: "test-search",
    search: async () => [],
    searchAll: async () => rows.map(({ id }) => ({ resource: "task", id, score: 1 })),
    updateIndices: async () => {},
  } as any;
  const client = setup(server, inZone("Asia/Kolkata"), { ...config, searchProvider });
  const live = client.table("task").signal({ temporal: time.day("due"), sort: ["id:asc"] });
  live.subscribe(() => {});
  return { client, live };
}

describe("the timezone of a query sent to the server", () => {
  it.each(["day", "month", "year"] as const)("is named on a %s", async (scale) => {
    const server = fakeServer();
    const period = time[scale]("due", KOLKATA.now);
    const asUser = { ...period, timezone: "user" };
    const query = tasks([period, asUser]);

    await setup(server).query(query);

    const named = { ...period, timezone: "Asia/Kolkata" };
    expect(server.query).toHaveBeenCalledExactlyOnceWith({ ...query, temporal: [named, named] });
    expect(query).toEqual(tasks([period, asUser]));
  });

  it("is named on each query of an array and on the query of a signal", async () => {
    const server = fakeServer();
    const client = setup(server);
    const day = time.day("due", KOLKATA.now);
    const year = time.year("due", KOLKATA.now);

    await client.query([tasks(day), { resource: "task", version: 1 }, tasks(year)]);
    const signal = client.table("task").signal({ temporal: day });
    const close = signal.subscribe(() => {});
    await vi.waitFor(() => expect(server.query).toHaveBeenCalledTimes(2));
    close();

    const namedDay = { ...day, timezone: "Asia/Kolkata" };
    expect(server.sent()).toEqual([
      [namedDay, undefined, { ...year, timezone: "Asia/Kolkata" }],
      namedDay,
    ]);
  });

  it.each(days)("gives the rows of today in $zone with and without storage ($hours hours)", async (day) => {
    setNow(day.now);
    const rows = rowsAround(day);
    const today = rows.slice(24, 24 + day.hours);
    const server = fakeServer(rows);
    const query = tasks(time.day("due"));

    const remote: any = await setup(server, inZone(day.zone)).query(query);
    expect(remote.data).toEqual(today);
    expect(server.query).toHaveBeenCalledOnce();

    const storage = await storageWith(rows, "ready");
    const local: any = await setup(server, inZone(day.zone), { storage }).query(query);
    expect(local.data).toEqual(today);
    expect(server.query).toHaveBeenCalledOnce();
  });

  it.each(days)("comes with the instant a device in $zone reads in a date without an offset ($hours hours)", async (day) => {
    vi.stubEnv("TZ", day.zone);
    const rows = rowsAround(day);
    const server = fakeServer(rows);
    const query = tasks(time.day("due", day.wallTime));
    const storage = await storageWith(rows, "ready");

    const remote: any = await setup(server, inZone(day.zone)).query(query);
    const local: any = await setup(server, inZone(day.zone), { storage }).query(query);

    expect(remote.data).toEqual(rows.slice(24, 24 + day.hours));
    expect(local.data).toEqual(remote.data);
    expect(server.sent()).toEqual([
      time.day("due", new Date(day.wallTime).toISOString(), { timezone: day.zone }),
    ]);
  });

  const zoneCases: Array<[string, DatafnClientConfig<DatafnSchema>["temporal"], string | undefined, string]> = [
    ["the configured timezone", { timezone: "Europe/Berlin", detectTimezone: () => "Asia/Kolkata" }, undefined, "Europe/Berlin"],
    ["a configured function", { timezone: () => "Europe/Berlin", timezoneResolver: () => "Asia/Kolkata" }, undefined, "Europe/Berlin"],
    ["UTC when none is configured", { detectTimezone: () => "Asia/Kolkata" }, undefined, "UTC"],
    ["the detected timezone for user", { timezone: "Europe/Berlin", detectTimezone: () => "Asia/Kolkata" }, "user", "Asia/Kolkata"],
    ["the resolver for user", { timezone: "UTC", timezoneResolver: () => "Asia/Kolkata", detectTimezone: () => "Europe/Berlin" }, "user", "Asia/Kolkata"],
  ];
  it.each(zoneCases)("is %s, as in a read from storage", async (_name, temporal, timezone, expected) => {
    const rows = hourly("2026-05-16T18:30:00.000Z", 72);
    const server = fakeServer(rows);
    const period = time.day("due", KOLKATA.now, timezone ? { timezone } : {});

    const remote: any = await setup(server, temporal).query(tasks(period));
    const local: any = await setup(server, temporal, { storage: await storageWith(rows, "ready") })
      .query(tasks(period));

    expect(server.sent()).toEqual([{ ...period, timezone: expected }]);
    expect(local.data).toEqual(remote.data);
    expect(remote.data).toHaveLength(24);
  });

  it("follows the recorded timezone changes", async () => {
    const server = fakeServer([], londonThenKolkata);
    const clauses = [time.day("due", "2026-04-18T06:30:00.000Z"), time.day("due", KOLKATA.now)];
    await setup(server, inZone("Europe/Berlin")).query(tasks(clauses));
    expect(server.sent()).toEqual([
      [{ ...clauses[0], timezone: "Europe/London" }, { ...clauses[1], timezone: "Asia/Kolkata" }],
    ]);
  });

  it("is not that of a later timezone change, whatever the storage of the field", async () => {
    setNow(KOLKATA.now);
    const tomorrow = [{ ...londonThenKolkata[0]!, effectiveFrom: Date.parse(KOLKATA.now) + 24 * HOUR }];
    const server = fakeServer([], tomorrow);
    const seconds = time.day("due", undefined, { storage: "unix-s" });
    await setup(server).query(tasks([time.day("due"), seconds]));
    expect(server.sent()[0].map((clause: DatafnTemporalClause) => clause.timezone))
      .toEqual(["Asia/Kolkata", "Asia/Kolkata"]);
  });

  it("follows the timezone changes in storage, without a load of them", async () => {
    const server = fakeServer();
    const storage = await storageWith([], "hydrating", londonThenKolkata);
    const day = time.day("due", "2026-04-18T06:30:00.000Z");
    await setup(server, inZone("Asia/Kolkata"), { storage }).query(tasks(day));
    expect(server.sent()).toEqual([{ ...day, timezone: "Europe/London" }]);
    expect(server.load).not.toHaveBeenCalled();
  });

  it("stays as given on named timezones, ranges and groupings", async () => {
    const server = fakeServer();
    const query = tasks([
      time.day("due", KOLKATA.now, { timezone: "Pacific/Auckland" }),
      time.between("due", 1, 2),
      time.groupByDay("due", { timezone: "user" }),
      { ...time.groupByDay("due"), period: { scale: "month" } },
    ]);
    await setup(server).query(query);
    expect(server.query).toHaveBeenCalledExactlyOnceWith(query);
  });

  it("stays as given on clauses the server refuses", async () => {
    const server = fakeServer();
    const timezoneResolver = vi.fn(({ field }: { field: string }) => field.toLowerCase() && "Asia/Kolkata");
    const day = time.day("due", KOLKATA.now);
    const refused = [
      { ...day, field: undefined },
      { ...day, timezone: null },
      { ...day, timezone: false },
      { ...day, timezone: 0 },
      { ...day, period: { scale: "day", at: {} } },
    ] as unknown as DatafnTemporalClause[];
    server.query.mockResolvedValueOnce({ ok: true, result: { data: [], nextCursor: null } });

    await setup(server, { timezone: "user", timezoneResolver }).query(tasks([day, ...refused]));

    expect(server.sent()).toEqual([[{ ...day, timezone: "Asia/Kolkata" }, ...refused]]);
    expect(timezoneResolver).toHaveBeenCalledOnce();
  });

  it("is the same when a refused read is sent again", async () => {
    let zone = "Asia/Kolkata";
    const server = fakeServer();
    server.query.mockImplementationOnce(async () => {
      zone = "UTC";
      return { ok: false, error: { code: "RATE_LIMITED", message: "Too many requests", details: { retryAfterMs: 0 } } };
    });
    const client = setup(server, { timezone: "user", detectTimezone: () => zone }, {
      sync: { ...server.sync, readRateLimitRetry: { jitterMs: 0 } },
    });
    const day = time.day("due", KOLKATA.now);
    await client.query(tasks(day));
    const named = { ...day, timezone: "Asia/Kolkata" };
    expect(server.sent()).toEqual([named, named]);
  });

  it("is also that of the stored rows added to an answer while the table loads", async () => {
    let zone = "Asia/Kolkata";
    const rows = rowsAround(KOLKATA);
    const today = rows.slice(24, 48);
    const server = fakeServer();
    server.query.mockImplementationOnce(async () => {
      zone = "UTC";
      return { ok: true, result: { data: today.slice(0, 1), nextCursor: null } };
    });
    const storage = await storageWith(rows, "hydrating");
    const result: any = await setup(server, { timezone: "user", detectTimezone: () => zone }, { storage })
      .query(tasks(time.day("due", KOLKATA.now)));
    expect(result.data).toEqual(today);
  });

  it("stays as given on a client without a temporal setting", async () => {
    const server = fakeServer();
    const client = createDatafnClient({ schema, clientId: "test-client", sync: server.sync });
    clients.push(client);
    const query = tasks([time.day("due", KOLKATA.now), time.day("due", KOLKATA.now, { timezone: "user" })]);
    await client.query(query);
    expect(server.query).toHaveBeenCalledExactlyOnceWith(query);
    expect(server.load).not.toHaveBeenCalled();
  });

  it("is that of the new account on the next refresh of a mounted live query", async () => {
    const task = (id: string) => [{ id, due: Date.parse(KOLKATA.now) }];
    const first = fakeServer(task("task:first"), londonThenKolkata);
    const second = fakeServer(task("task:second"));
    const client = setup(first, inZone("Europe/Berlin"));
    const day = time.day("due", KOLKATA.now);
    const live = client.table("task").signal({ temporal: day });
    const close = live.subscribe(() => {});
    await vi.waitFor(() => expect(live.get()).toMatchObject([{ id: "task:first" }]));

    await client.switchContext({ namespace: "second", sync: second.sync });
    await vi.waitFor(() => expect(live.get()).toMatchObject([{ id: "task:second" }]));
    close();

    expect(first.sent()).toEqual([{ ...day, timezone: "Asia/Kolkata" }]);
    expect(second.sent()).toEqual([{ ...day, timezone: "Europe/Berlin" }]);
  });

  it("is the new one in the request of a view opened after a timezone change", async () => {
    const rows = hourly("2026-05-16T18:30:00.000Z", 72);
    const server = fakeServer(rows);
    let zone = "Asia/Kolkata";
    const client = setup(server, { timezone: "user", detectTimezone: () => zone });
    const day = time.day("due", KOLKATA.now);
    const open = async (expected: Row[]) => {
      const view = client.table("task").signal({ temporal: day });
      const close = view.subscribe(() => {});
      await vi.waitFor(() => expect(view.get()).toEqual(expected));
      close();
    };

    await open(rows.slice(24, 48));
    zone = "UTC";
    await open(rows.filter((row) => new Date(row.due).toISOString().startsWith("2026-05-17")));

    expect(server.sent()).toEqual([
      { ...day, timezone: "Asia/Kolkata" },
      { ...day, timezone: "UTC" },
    ]);
  });
});

describe("the timezone changes of a client without storage", () => {
  const today = tasks(time.day("due"));

  it("give the person's own timezone after it is set, after a load and on a new page", async () => {
    const server = fakeServer();
    const client = setup(server);
    await expect(client.temporal.setTimezone("Asia/Tokyo")).resolves.toMatchObject({ changed: true });
    await client.query(today);
    await client.temporal.listTimezoneChanges();
    await client.query(today);
    await setup(server).query(today);
    expect(server.zones()).toEqual(["Asia/Tokyo", "Asia/Tokyo", "Asia/Tokyo"]);
  });

  it("are loaded once, also for queries that start together", async () => {
    const server = fakeServer([], inTokyo);
    const client = setup(server);
    await Promise.all([client.query(today), client.query(today)]);
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Tokyo", "Asia/Tokyo", "Asia/Tokyo"]);
    expect(server.load).toHaveBeenCalledOnce();
  });

  it("do not hold a query when the load fails; the next one loads them", async () => {
    const server = fakeServer([], inTokyo);
    server.load.mockRejectedValueOnce(new Error("Test load failed"));
    const client = setup(server);
    await client.query(today);
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Kolkata", "Asia/Tokyo"]);
  });

  it("hold a query for 3 seconds at most and count when they come later", async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const answer = heldAnswer();
    server.load.mockReturnValueOnce(answer.promise);
    const client = setup(server);

    const held = client.query(today);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(server.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await held;
    await client.query(today);
    answer.resolve({ ok: true, result: { data: inTokyo, nextCursor: null } });
    await vi.advanceTimersByTimeAsync(0);
    await client.query(today);

    expect(server.zones()).toEqual(["Asia/Kolkata", "Asia/Kolkata", "Asia/Tokyo"]);
    expect(server.load).toHaveBeenCalledOnce();
  });

  it("keep a timezone set while an earlier load is on its way", async () => {
    const server = fakeServer();
    const answer = heldAnswer();
    server.load.mockReturnValueOnce(answer.promise);
    const client = setup(server);
    const query = client.query(today);
    await vi.waitFor(() => expect(server.load).toHaveBeenCalled());
    await client.temporal.recordTimezoneChange({ timezone: "Asia/Tokyo" });
    answer.resolve({ ok: true, result: { data: [], nextCursor: null } });
    await query;
    expect(server.zones()).toEqual(["Asia/Tokyo"]);
  });

  it("are those of the newest load when an earlier one ends later", async () => {
    const server = fakeServer([], inTokyo);
    const answer = heldAnswer();
    server.load.mockReturnValueOnce(answer.promise);
    const client = setup(server);
    const query = client.query(today);
    await vi.waitFor(() => expect(server.load).toHaveBeenCalled());
    await client.temporal.listTimezoneChanges();
    answer.resolve({ ok: true, result: { data: [], nextCursor: null } });
    await query;
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Tokyo", "Asia/Tokyo"]);
  });

  it("are not kept when the server refuses them", async () => {
    const server = fakeServer();
    server.mutation.mockResolvedValueOnce({ ok: false, error: { code: "FORBIDDEN", message: "Test refusal" } } as any);
    const client = setup(server);
    await expect(client.temporal.setTimezone("Asia/Tokyo")).resolves.toMatchObject({ ok: false });
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Kolkata"]);
  });

  it("are those of the new account after a change, also when the old load ends late", async () => {
    const first = fakeServer();
    const second = fakeServer([], londonThenKolkata);
    const answer = heldAnswer();
    first.load.mockReturnValueOnce(answer.promise);
    const client = setup(first, inZone("Europe/Berlin"));
    const old = client.query(today).catch((error) => error);
    await vi.waitFor(() => expect(first.load).toHaveBeenCalled());

    await client.switchContext({ namespace: "second", sync: second.sync });
    await client.query(today);
    answer.resolve({ ok: true, result: { data: inTokyo, nextCursor: null } });
    await expect(old).resolves.toMatchObject({ code: "DFQL_ABORTED" });
    await client.query(today);

    expect(first.query).not.toHaveBeenCalled();
    expect(second.zones()).toEqual(["Asia/Kolkata", "Asia/Kolkata"]);
    expect(second.load).toHaveBeenCalledOnce();
  });

  it.each([
    ["a named timezone", inZone("Asia/Kolkata"), time.day("due", undefined, { timezone: "Europe/Berlin" })],
    ["the configured timezone", { timezone: "Europe/Berlin" }, time.day("due")],
    ["a grouping", inZone("Asia/Kolkata"), time.groupByDay("due", { timezone: "user" })],
    ["a range", inZone("Asia/Kolkata"), time.between("due", 1, 2, { timezone: "user" })],
  ])("are not loaded for %s", async (_name, temporal, clause) => {
    const server = fakeServer();
    await setup(server, temporal).query(tasks(clause));
    expect(server.query).toHaveBeenCalledOnce();
    expect(server.load).not.toHaveBeenCalled();
  });
});

describe("the timezone changes while storage does not have them yet", () => {
  const today = tasks(time.day("due"));

  it("are loaded from the server once", async () => {
    const server = fakeServer([], inTokyo);
    const client = setup(server, inZone("Asia/Kolkata"), { storage: await storageWith([], "hydrating") });
    await Promise.all([client.query(today), client.query(today)]);
    // Reads storage, which has none.
    await client.temporal.listTimezoneChanges();
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Tokyo", "Asia/Tokyo", "Asia/Tokyo"]);
    expect(server.load).toHaveBeenCalledOnce();
  });

  it.each([true, false])("include one recorded after the load (offlinability: %s)", async (offlinability) => {
    const server = fakeServer();
    const storage = await storageWith([], "hydrating");
    const client = setup(server, inZone("Asia/Kolkata"), { storage, sync: { ...server.sync, offlinability } });
    await client.query(today);
    await expect(client.temporal.setTimezone("Asia/Tokyo")).resolves.toMatchObject({ changed: true });
    await client.query(today);
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME)).toHaveLength(1);
    expect(server.zones()).toEqual(["Asia/Kolkata", "Asia/Tokyo"]);
    expect(server.load).toHaveBeenCalledOnce();
  });

  it("are those in storage once they arrive there, also when the load ends later", async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const answer = heldAnswer();
    server.load.mockReturnValueOnce(answer.promise);
    const storage = await storageWith([], "hydrating");
    const client = setup(server, inZone("Asia/Kolkata"), { storage });

    const held = client.query(today);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.load).toHaveBeenCalledOnce();
    await storeChanges(storage, inTokyo);
    await vi.advanceTimersByTimeAsync(2_100);
    await held;
    answer.resolve({ ok: true, result: { data: [{ ...inTokyo[0], timezone: "Europe/London" }], nextCursor: null } });
    await vi.advanceTimersByTimeAsync(0);
    await client.query(today);

    expect(server.zones()).toEqual(["Asia/Tokyo", "Asia/Tokyo"]);
    expect(server.load).toHaveBeenCalledOnce();
  });

  it("hold a query of a device without a connection for 3 seconds at most", async () => {
    vi.useFakeTimers();
    const server = fakeServer();
    server.load.mockReturnValueOnce(heldAnswer().promise);
    server.query.mockRejectedValueOnce(new Error("Test device is offline"));
    const client = setup(server, inZone("Asia/Kolkata"), { storage: await storageWith([], "hydrating") });

    const outcome = client.query(today).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(server.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);

    await expect(outcome).resolves.toMatchObject({ message: "Test device is offline" });
    expect(server.zones()).toEqual(["Asia/Kolkata"]);
  });
});

describe("a timezone recorded by a client whose storage does not hold its own writes", () => {
  const today = tasks(time.day("due"));

  async function setupWithStoredChanges() {
    setNow(KOLKATA.now);
    const rows = rowsAround(KOLKATA);
    const server = fakeServer(rows);
    const storage = await storageWith(rows, "hydrating");
    await storeChanges(storage, []);
    const client = setup(server, inZone("Asia/Kolkata"), { storage, sync: { ...server.sync, offlinability: false } });
    return { client, rows, server, storage };
  }

  it("counts in a query to the server and in a read from storage", async () => {
    const { client, rows, server, storage } = await setupWithStoredChanges();
    let storedAtEvent: Promise<unknown[]> | undefined;
    client.subscribe((event) => {
      if (event.type === "mutation_applied") storedAtEvent = storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME);
    });
    await expect(client.temporal.setTimezone("Asia/Tokyo")).resolves.toMatchObject({ changed: true });
    const remote: any = await client.query(today);
    await storage.setHydrationState("task", "ready");
    const local: any = await client.query(today);

    const start = Date.parse("2026-05-17T15:00:00.000Z");
    expect(remote.data).toEqual(rows.filter(({ due }) => due >= start && due < start + 24 * HOUR));
    expect(local.data).toEqual(remote.data);
    expect(await storedAtEvent).toHaveLength(1);
    expect(server.zones()).toEqual(["Asia/Tokyo"]);
    expect(server.load).not.toHaveBeenCalled();
  });

  it("does not count when the server refuses it", async () => {
    const { client, server, storage } = await setupWithStoredChanges();
    server.mutation.mockResolvedValueOnce({ ok: false, error: { code: "FORBIDDEN", message: "Test refusal" } } as any);
    await expect(client.temporal.setTimezone("Asia/Tokyo")).resolves.toMatchObject({ ok: false });
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Kolkata"]);
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME)).toEqual([]);
  });
});

describe("a date clause of a search sent to the server", () => {
  it.each(days)("leaves as the limits of today in $zone ($hours hours)", async (day) => {
    setNow(day.now);
    const server = fakeServer();
    await setup(server, inZone(day.zone)).search({
      query: "today",
      temporalByResource: { task: time.day("due") },
    });
    const start = Date.parse(day.start);
    const request = server.search.mock.calls[0]![0];
    expect(request.filters).toEqual({ task: { due: { $gte: start, $lte: start + day.hours * HOUR - 1 } } });
    expect(request).not.toHaveProperty("temporalByResource");
    expect(server.query).not.toHaveBeenCalled();
  });
});

describe("a mounted live query with dates", () => {
  const day = time.day("due", KOLKATA.now);
  const asUser = time.day("due", KOLKATA.now, { timezone: "user" });
  const inLondon = time.day("due", KOLKATA.now, { timezone: "Europe/London" });
  const rows = rowsAround(KOLKATA);
  /** The rows of 17 May in London, 18 May in Kolkata and 18 May in Tokyo. */
  const dayOf = (zone: "Europe/London" | "Asia/Kolkata" | "Asia/Tokyo", from = rows) => {
    const start = Date.parse({
      "Europe/London": "2026-05-16T23:00:00.000Z",
      "Asia/Kolkata": "2026-05-17T18:30:00.000Z",
      "Asia/Tokyo": "2026-05-17T15:00:00.000Z",
    }[zone]);
    return from.filter(({ due }) => due >= start && due < start + 24 * HOUR);
  };
  const always = (timezone: string) => [{ id: `timezoneChange:${timezone}`, timezone, effectiveFrom: 0, recordedAt: 0 }];

  /** Mounts a signal and keeps every value its reader gets. */
  function mount<T>(signal: { get(): T; subscribe(handler: (value: T) => void): () => void }) {
    const values: T[] = [];
    signal.subscribe((value) => { values.push(value); });
    return { signal, values };
  }

  it("names the timezone again for a new account, and keeps an explicit one", async () => {
    const newRows = rows.map(({ id, due }) => ({ id: `${id}-new`, due }));
    const first = fakeServer(rows, always("Europe/London"));
    const second = fakeServer(newRows, always("Asia/Kolkata"));
    const client = setup(first, inZone("Europe/Berlin"));
    const lists = [day, asUser, inLondon].map((temporal) => mount(client.table("task").signal({ temporal })));
    const count = mount(client.resourceCountsSignal({ resources: ["task"], queriesByResource: { task: { temporal: day } } }));
    for (const { signal } of lists) await vi.waitFor(() => expect(signal.get()).toEqual(dayOf("Europe/London")));
    await vi.waitFor(() => expect(count.signal.get()).toEqual({ task: 24 }));
    const seen = lists.map(({ values }) => values.length);

    await client.switchContext({ namespace: "second", sync: second.sync });
    const [plain, user, explicit] = lists;
    await vi.waitFor(() => expect(plain!.signal.get()).toEqual(dayOf("Asia/Kolkata", newRows)));
    await vi.waitFor(() => expect(user!.signal.get()).toEqual(dayOf("Asia/Kolkata", newRows)));
    await vi.waitFor(() => expect(explicit!.signal.get()).toEqual(dayOf("Europe/London", newRows)));
    await vi.waitFor(() => expect(second.query).toHaveBeenCalledTimes(4));

    expect(first.zones()).toEqual(Array(4).fill("Europe/London"));
    expect(second.zones().sort()).toEqual(["Asia/Kolkata", "Asia/Kolkata", "Asia/Kolkata", "Europe/London"]);
    lists.forEach(({ signal, values }, index) => {
      const after = values.slice(seen[index]).flatMap((value) => value ?? []);
      expect(after.every(({ id }: any) => id.endsWith("-new"))).toBe(true);
      expect(values.at(-1)).toEqual(signal.get());
    });
  });

  it.each([
    ["without storage", undefined],
    ["with storage that loads", "hydrating"],
    ["with complete storage", "ready"],
  ] as const)("drops the rows of the old timezone after a change of it, %s", async (_name, state) => {
    const server = fakeServer(rows, state ? [] : always("Europe/London"));
    const storage = state && await storageWith(rows, state, always("Europe/London"));
    const client = setup(server, inZone("Europe/Berlin"), { storage });
    const list = mount(client.table("task").signal({ temporal: day }));
    const explicit = mount(client.table("task").signal({ temporal: inLondon }));
    const all = mount(client.table("task").signal({}));
    const count = mount(client.resourceCountsSignal({
      resources: ["task"], queriesByResource: { task: { temporal: time.day("due", "2026-05-16T19:00:00.000Z") } },
    }));
    await vi.waitFor(() => expect(list.signal.get()).toEqual(dayOf("Europe/London")));
    await vi.waitFor(() => expect(explicit.signal.get()).toEqual(dayOf("Europe/London")));
    await vi.waitFor(() => expect(all.signal.get()).toHaveLength(72));
    // The rows start late on 16 May in London and with 17 May in Kolkata.
    await vi.waitFor(() => expect(count.signal.get()).toEqual({ task: 5 }));
    const seen = [list, explicit, all].map(({ values }) => values.length);
    const sent = server.query.mock.calls.length;

    await client.temporal.setTimezone("Asia/Kolkata", { effectiveFrom: 1 });
    expect(list.signal.get()).toBeUndefined();
    expect(list.signal.loading).toBe(true);
    await vi.waitFor(() => expect(list.signal.get()).toEqual(dayOf("Asia/Kolkata")));
    await vi.waitFor(() => expect(count.signal.get()).toEqual({ task: 24 }));

    expect(list.values.slice(seen[0])).toEqual([undefined, dayOf("Asia/Kolkata")]);
    // The others neither lose their rows nor read again.
    expect([explicit, all].map(({ values }) => values.length)).toEqual(seen.slice(1));
    expect(server.query).toHaveBeenCalledTimes(sent + (state === "ready" ? 0 : 2));
  });

  it("sends one request when a write follows a move of the device", async () => {
    let zone = "Europe/London";
    const server = fakeServer(rows);
    const client = setup(server, { timezone: "user", detectTimezone: () => zone });
    const list = mount(client.table("task").signal({ temporal: day }));
    await vi.waitFor(() => expect(list.signal.get()).toEqual(dayOf("Europe/London")));

    zone = "Asia/Kolkata";
    server.mutation.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    await client.table("task").mutate({ operation: "insert", id: "task:new", record: { due: 1 } });
    await vi.waitFor(() => expect(list.signal.get()).toEqual(dayOf("Asia/Kolkata")));

    expect(server.zones()).toEqual(["Europe/London", "Asia/Kolkata"]);
    expect(list.values).toEqual([dayOf("Europe/London"), undefined, dayOf("Asia/Kolkata")]);
  });

  const wallTime = "2026-05-18T03:00:00";
  it.each([
    ["a day sent to the server", undefined, time.day("due", wallTime)],
    ["a stored day in a named timezone", "ready", time.day("due", wallTime, { timezone: "UTC" })],
    ["a stored range", "ready", time.between("due", wallTime, "2026-05-18T05:00:00")],
  ] as const)("reads a date without an offset again after a move of the device: %s", async (_name, state, temporal) => {
    const storage = state && await storageWith(rows, state);
    const client = setup(fakeServer(rows), { timezone: "UTC" }, { storage });
    /** Opens the view in a process of `zone` and gives all rows its reader got. */
    const openIn = async (zone: string) => {
      vi.stubEnv("TZ", zone);
      const { filters } = normalizeTemporalQuery(tasks(temporal), { timezone: "UTC" });
      const expected = rows.filter((row) => evaluateFilter(row, filters as any));
      const values: unknown[] = [];
      const view = client.table("task").signal({ temporal, sort: ["id:asc"] });
      const close = view.subscribe((value) => { values.push(value); });
      await vi.waitFor(() => expect(view.get()).toEqual(expected));
      close();
      return { expected, values };
    };

    const before = await openIn("Europe/London");
    const after = await openIn("Asia/Kolkata");
    expect(after.expected).not.toEqual(before.expected);
    expect(after.values).toEqual([after.expected]);
  });

  it("keeps the rows of a day without a date when a second reader opens it later", async () => {
    setNow("2026-05-17T10:00:00.000Z");
    const server = fakeServer(rows);
    const client = setup(server, { timezone: "UTC" });
    const open = () => mount(client.table("task").signal({ temporal: time.day("due") }));
    const first = open();
    await vi.waitFor(() => expect(first.signal.get()).toHaveLength(24));

    setNow("2026-05-17T11:00:00.000Z");
    const second = open();
    expect(second.values).toEqual([first.signal.get()]);
    expect(first.values).toHaveLength(1);
    expect(second.signal.refreshing).toBe(false);
    expect(server.query).toHaveBeenCalledOnce();
  });

  it("reports a timezone lookup that throws during a change of account, and recovers", async () => {
    let lookup = () => "Europe/London";
    const first = fakeServer(rows);
    const second = fakeServer(rows);
    const client = setup(first, { timezone: "user", detectTimezone: () => lookup() });
    const list = mount(client.table("task").signal({ temporal: day }));
    const count = mount(client.resourceCountsSignal({ resources: ["task"], queriesByResource: { task: { temporal: day } } }));
    await vi.waitFor(() => expect(list.signal.get()).toEqual(dayOf("Europe/London")));

    lookup = () => { throw new Error("Test lookup failed"); };
    await client.switchContext({ namespace: "second", sync: second.sync });
    for (const { signal } of [list, count]) {
      await vi.waitFor(() => expect(signal.error).toMatchObject({ message: "Test lookup failed" }));
      expect(signal.loading).toBe(false);
    }
    expect(list.signal.get()).toBeUndefined();
    expect(second.query).not.toHaveBeenCalled();

    lookup = () => "Asia/Kolkata";
    expect(client.table("task").signal({ temporal: day })).toBe(list.signal);
    await vi.waitFor(() => expect(list.values.at(-1)).toEqual(dayOf("Asia/Kolkata")));
    expect(list.signal.error).toBeNull();
  });

  it.each<[string, DatafnTemporalConfig["timezoneResolver"]]>([
    ["", undefined],
    [" with an app function that leaves it to the changes", () => undefined],
    [" with an app function that needs to know the table", ({ resource }) => {
      if (!resource) throw new Error("Test function needs the table");
      return resource === "task" ? undefined : "UTC";
    }],
  ])("cuts its groups in the new timezone%s", async (_name, timezoneResolver) => {
    const storage = await storageWith(rows, "ready", always("Europe/London"));
    const client = setup(fakeServer(), { ...inZone("Europe/Berlin"), timezoneResolver }, { storage });
    const query = { temporal: time.groupByDay("due", { alias: "day" }), aggregations: { total: { count: "id" } } } as any;
    const groups = mount(client.table("task").signal(query));
    const days = () => JSON.stringify(groups.signal.get());
    await vi.waitFor(() => expect(days()).toContain("2026-05-16T23:00:00.000Z"));
    await client.temporal.setTimezone("Asia/Kolkata", { effectiveFrom: 1 });
    await vi.waitFor(() => expect(days()).toContain("2026-05-16T18:30:00.000Z"));
    expect(days()).not.toContain("2026-05-16T23:00:00.000Z");
  });

  it.each([
    ["groups", inZone("Europe/London"), false],
    ["groups still on their way", inZone("Europe/London"), true],
    ["a day of a client without a temporal setting", undefined, false],
  ])("asks the server again for %s after a timezone change is recorded", async (name, temporal, isHeld) => {
    const server = fakeServer(rows);
    if (isHeld) server.query.mockReturnValueOnce(heldAnswer().promise);
    const client = createDatafnClient({ schema, clientId: "test-client", sync: server.sync, temporal });
    clients.push(client);
    const clause = name.startsWith("groups") ? time.groupByDay("due", { alias: "day" }) : { ...day, timezone: "user" };
    const signal: any = client.table("task").signal({ temporal: clause });
    signal.subscribe(() => {});
    await vi.waitFor(() => expect(server.query).toHaveBeenCalledOnce());
    if (!isHeld) await vi.waitFor(() => expect(signal.loading).toBe(false));

    expect(await client.temporal.recordTimezoneChange({ timezone: "Asia/Tokyo", effectiveFrom: 0 })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(server.query).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(signal.loading).toBe(false));
  });

  it("cuts groups from before the first timezone change in the timezone the device has moved to", async () => {
    setNow("2026-06-10T00:00:00.000Z");
    let zone = "Europe/London";
    const june = { ...always("Europe/London")[0]!, effectiveFrom: Date.parse("2026-06-01T00:00:00.000Z") };
    const storage = await storageWith(rows, "ready", [june]);
    const client = setup(fakeServer(), { timezone: "user", detectTimezone: () => zone }, { storage });
    const groups = mount(client.table("task").signal({ temporal: time.groupByDay("due", { alias: "day" }), aggregations: { total: { count: "id" } } } as any));
    await vi.waitFor(() => expect(JSON.stringify(groups.signal.get())).toContain("2026-05-16T23:00:00.000Z"));
    zone = "Asia/Kolkata";
    mount(client.table("task").signal({ temporal: day }));
    await vi.waitFor(() => expect(JSON.stringify(groups.signal.get())).toContain("2026-05-16T18:30:00.000Z"));
    expect(JSON.stringify(groups.signal.get())).not.toContain("2026-05-16T23:00:00.000Z");
  });
});

describe("a recorded timezone change that storage does not show yet", () => {
  const today = tasks(time.day("due"));
  const rows = rowsAround(KOLKATA);
  const start = { "Asia/Kolkata": Date.parse("2026-05-17T18:30:00.000Z"), "Asia/Tokyo": Date.parse("2026-05-17T15:00:00.000Z") };
  type Zone = keyof typeof start;
  const rowsIn = (zone: Zone) => rows.filter(({ due }) => due >= start[zone] && due < start[zone] + 24 * HOUR);

  async function setupLateStorage() {
    setNow(KOLKATA.now);
    const server = fakeServer(rows);
    const storage = await storageWith(rows, "ready");
    await storeChanges(storage, []);
    const list = storage.listRecords.bind(storage);
    let isLate = true;
    vi.spyOn(storage, "listRecords").mockImplementation(async (resource) =>
      isLate && resource === TIMEZONE_CHANGE_RESOURCE_NAME ? [] : list(resource));
    const { client, live } = setupWithSearch(server, rows, { storage });

    /** Every kind of read takes the days of `zone`. */
    const expectZone = async (zone: Zone) => {
      await vi.waitFor(() => expect(live.get()).toEqual(rowsIn(zone)));
      const local: any = await client.query(today);
      expect(local.data).toEqual(rowsIn(zone));

      await storage.setHydrationState("task", "hydrating");
      server.query.mockClear();
      await client.query(today);
      expect(server.zones()).toEqual([zone]);
      await storage.setHydrationState("task", "ready");

      const search = { query: "today", temporalByResource: { task: time.day("due") }, limit: 100 };
      const found: any = await client.search({ ...search, source: "local" });
      expect(found.results.map(({ id }: Row) => id).sort()).toEqual(rowsIn(zone).map(({ id }) => id));
      await client.search({ ...search, source: "remote" });
      expect(server.search.mock.lastCall![0].filters.task.due.$gte).toBe(start[zone]);

      const grouped: any = await client.query({
        resource: "task", version: 1, temporal: time.groupByDay("due", { alias: "day" }),
        aggregations: { total: { count: "id" } },
      } as any);
      expect(JSON.stringify(grouped)).toContain(new Date(start[zone]).toISOString());
    };
    return { client, server, storage, expectZone, arrive: () => { isLate = false; } };
  }

  async function setTokyo(client: ReturnType<typeof setup>) {
    // Counts since 1970, so that groups of the past follow it too.
    const result: any = await client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    expect(result).toMatchObject({ ok: true, changed: true });
    return result.record;
  }

  it("counts in queries, live queries, groups and both searches", async () => {
    const { client, expectZone } = await setupLateStorage();
    await expectZone("Asia/Kolkata");
    await setTokyo(client);
    await expectZone("Asia/Tokyo");
    expect(client.temporal.resolveRangeSync({ scale: "day" }).timezone).toBe("Asia/Tokyo");
  });

  it.each(["CONFLICT", "FORBIDDEN"])("still counts everywhere when another write of the same record fails with %s", async (code) => {
    const { client, server, expectZone } = await setupLateStorage();
    const { id, ...record } = await setTokyo(client);
    server.mutation.mockResolvedValueOnce({ ok: false, error: { code, message: "Test refusal" } } as any);
    const events: string[] = [];
    client.subscribe(({ type }) => { events.push(type); });
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any)
      .mutate({ operation: "insert", id, record }).catch(() => {});
    expect(events).toContain("mutation_rejected");
    await expectZone("Asia/Tokyo");
  });

  it("stops counting everywhere once it is deleted, before anything was read", async () => {
    const { client, expectZone } = await setupLateStorage();
    const { id } = await setTokyo(client);
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any).delete(id);
    await expectZone("Asia/Kolkata");
  });

  it("follows storage alone once it has arrived there", async () => {
    const { client, storage, arrive, expectZone } = await setupLateStorage();
    const { id } = await setTokyo(client);
    arrive();
    await client.query(today);
    await storage.deleteRecord(TIMEZONE_CHANGE_RESOURCE_NAME, id);
    const local: any = await client.query(today);
    expect(local.data).toEqual(rowsIn("Asia/Kolkata"));
    await expectZone("Asia/Kolkata");
  });
});

describe("a deleted timezone change of a client without storage", () => {
  it("does not count any more", async () => {
    const server = fakeServer();
    const client = setup(server);
    const set: any = await client.temporal.setTimezone("Asia/Tokyo");
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any).delete(set.record.id);
    await client.query(tasks(time.day("due")));
    expect(server.zones()).toEqual(["Asia/Kolkata"]);
  });
});

describe("the first day of a week", () => {
  // 17 May 2026 is a Sunday.
  const wednesday = "2026-05-20T06:30:00.000Z";

  it("is named on each week sent to the server that has none, also of a grouping", async () => {
    const server = fakeServer();
    const zone = { timezone: "Asia/Kolkata" };
    const own = time.week("due", wednesday, { ...zone, weekStartsOn: 1 });
    const clauses = [time.week("due", wednesday, zone), own, time.groupByWeek("due", zone), time.day("due", wednesday, zone)];
    await setup(server, { ...inZone("Asia/Kolkata"), weekStartsOn: 0 }).query(tasks(clauses));
    expect(server.sent()).toEqual([
      [{ ...clauses[0], weekStartsOn: 0 }, own, { ...clauses[2], weekStartsOn: 0 }, clauses[3]],
    ]);
  });

  it("is the configured one in a search, which leaves the caller's clause as it is", async () => {
    const server = fakeServer();
    const week = time.week("due", wednesday, { timezone: "Asia/Kolkata" });
    const given = structuredClone(week);
    await setup(server, { ...inZone("Europe/Berlin"), weekStartsOn: 0 })
      .search({ query: "week", temporalByResource: { task: week } });
    const from = Date.parse("2026-05-16T18:30:00.000Z");
    expect(server.search.mock.calls[0]![0].filters).toEqual({
      task: { due: { $gte: from, $lte: from + 7 * 24 * HOUR - 1 } },
    });
    expect(week).toEqual(given);
    expect(server.load).not.toHaveBeenCalled();
  });
});

describe("a mounted live query when the account stays and its server or storage changes", () => {
  const rows = rowsAround(KOLKATA);
  // The rows start late on 16 May in London and with 17 May in Kolkata.
  const day = time.day("due", "2026-05-16T19:00:00.000Z");
  const inLondon = { ...day, timezone: "Europe/London" };
  const shown = { "Europe/London": rows.slice(0, 5), "Asia/Kolkata": rows.slice(0, 24) };
  const always = (timezone: string) => [{ id: `timezoneChange:${timezone}`, timezone, effectiveFrom: 0, recordedAt: 0 }];

  async function mountInLondon(temporal: DatafnClientConfig<DatafnSchema>["temporal"] = inZone("Europe/Berlin"), config = {}) {
    const first = fakeServer(rows, always("Europe/London"));
    const client = setup(first, temporal, config);
    const open = (signal: any) => {
      const values: any[] = [];
      signal.subscribe((value: any) => { values.push(value); });
      return { signal, values };
    };
    const list = open(client.table("task").signal({ temporal: day }));
    const explicit = open(client.table("task").signal({ temporal: inLondon }));
    const count = open(client.resourceCountsSignal({ resources: ["task"], queriesByResource: { task: { temporal: day } } }));
    for (const { signal } of [list, explicit]) await vi.waitFor(() => expect(signal.get()).toEqual(shown["Europe/London"]));
    await vi.waitFor(() => expect(count.signal.get()).toEqual({ task: 5 }));
    return { client, list, explicit, count };
  }

  /** A server that answers reads of tasks only after `release()`. */
  function slowServer(zone: string) {
    const server = fakeServer(rows, always(zone));
    const answer = server.query.getMockImplementation()!;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    server.query.mockImplementation(async (input: any) => { await released; return answer(input); });
    return { ...server, release };
  }

  it.each([
    ["without plugins", undefined],
    ["with a plugin that reads each query", [{ name: "test-plugin", runsOn: ["client"], beforeQuery: (_ctx: unknown, query: unknown) => query }]],
  ])("lets go of rows and counts of the old timezone before the new ones come, %s", async (_name, plugins) => {
    const { client, list, explicit, count } = await mountInLondon(undefined, { plugins });
    const kept = explicit.values.length;
    const second = slowServer("Asia/Kolkata");
    await client.switchContext({ sync: second.sync });
    await vi.waitFor(() => expect(second.query).toHaveBeenCalledTimes(3));

    for (const { signal, values } of [list, count]) {
      expect(signal.get()).toBeUndefined();
      expect(values.at(-1)).toBeUndefined();
      expect(signal.loading).toBe(true);
      const late = vi.fn();
      signal.subscribe(late)();
      expect(late).not.toHaveBeenCalled();
    }
    expect(explicit.signal.get()).toEqual(shown["Europe/London"]);
    // A plugin may name another timezone, so until it has run the readers have no rows.
    expect(explicit.values.slice(kept)).toEqual(plugins ? [undefined, shown["Europe/London"]] : []);

    second.release();
    await vi.waitFor(() => expect(list.values.at(-1)).toEqual(shown["Asia/Kolkata"]));
    await vi.waitFor(() => expect(count.values.at(-1)).toEqual({ task: 24 }));
    await vi.waitFor(() => expect(explicit.signal.loading).toBe(false));
    expect(explicit.signal.get()).toEqual(shown["Europe/London"]);
    expect(second.query).toHaveBeenCalledTimes(3);
  });

  it("keeps its rows and count while the new ones load when the timezone is the same", async () => {
    const { client, list, count } = await mountInLondon();
    const second = slowServer("Europe/London");
    await client.switchContext({ sync: second.sync });
    await vi.waitFor(() => expect(second.query).toHaveBeenCalledTimes(3));
    expect(list.signal.get()).toEqual(shown["Europe/London"]);
    expect(count.signal.get()).toEqual({ task: 5 });
    // The readers have them again before the server answers.
    expect(list.values.at(-1)).toEqual(shown["Europe/London"]);
    expect(count.values.at(-1)).toEqual({ task: 5 });
    second.release();
    await vi.waitFor(() => expect(list.signal.loading).toBe(false));
  });

  it("follows the switch on a runtime of ES2021, which has no Array.prototype.at", async () => {
    const { client, list, count } = await mountInLondon();
    const second = fakeServer(rows, always("Asia/Kolkata"));
    const at = Object.getOwnPropertyDescriptor(Array.prototype, "at")!;
    delete (Array.prototype as { at?: unknown }).at;
    try {
      await client.switchContext({ sync: second.sync });
    } finally {
      Object.defineProperty(Array.prototype, "at", at);
    }
    await vi.waitFor(() => expect(list.signal.get()).toEqual(shown["Asia/Kolkata"]));
    await vi.waitFor(() => expect(count.signal.get()).toEqual({ task: 24 }));
    expect(second.query).toHaveBeenCalledTimes(3);
  });

  it("compares with the rows it shows after two changes in a row", async () => {
    const { client, list } = await mountInLondon();
    const hung = slowServer("Europe/London");
    hung.load.mockReturnValue(heldAnswer().promise);
    await client.switchContext({ sync: hung.sync });
    const last = slowServer("Asia/Kolkata");
    await client.switchContext({ sync: last.sync });
    await vi.waitFor(() => expect(last.query).toHaveBeenCalledTimes(3));
    expect(list.signal.get()).toBeUndefined();
    last.release();
    await vi.waitFor(() => expect(list.signal.get()).toEqual(shown["Asia/Kolkata"]));
  });

  it("lets go of them when storage with another timezone takes over", async () => {
    const { client, list, count } = await mountInLondon();
    const storage = await storageWith(rows, "ready", always("Asia/Kolkata"));
    const answer = heldAnswer();
    const read = storage.listRecords.bind(storage);
    vi.spyOn(storage, "listRecords").mockImplementation(async (resource) => {
      if (resource === "task") await answer.promise;
      return read(resource);
    });
    await client.switchContext({ storage });
    await vi.waitFor(() => expect(list.signal.get()).toBeUndefined());
    await vi.waitFor(() => expect(count.signal.get()).toBeUndefined());
    answer.resolve(undefined);
    await vi.waitFor(() => expect(list.signal.get()).toEqual(shown["Asia/Kolkata"]));
    await vi.waitFor(() => expect(count.signal.get()).toEqual({ task: 24 }));
  });

  it("reports a timezone lookup that throws, without the old rows", async () => {
    let lookup = () => "Europe/Berlin";
    const { client, list, count } = await mountInLondon({ timezone: "user", detectTimezone: () => lookup() });
    const second = fakeServer(rows);
    lookup = () => { throw new Error("Test lookup failed"); };
    await client.switchContext({ sync: second.sync });
    for (const { signal } of [list, count]) {
      await vi.waitFor(() => expect(signal.error).toMatchObject({ message: "Test lookup failed" }));
    }
    expect(list.signal.get()).toBeUndefined();
    expect(count.signal.get()).not.toEqual({ task: 5 });
    // Only the query with a named timezone is sent.
    expect(second.zones()).toEqual(["Europe/London"]);
  });
});

describe("a mounted live query whose new timezone is not known yet", () => {
  const rows = rowsAround(KOLKATA);
  const day = time.day("due", "2026-05-16T19:00:00.000Z");
  const always = (timezone: string) => [{ id: `timezoneChange:${timezone}`, timezone, effectiveFrom: 0, recordedAt: 0 }];

  it.each([
    ["Europe/London", 5],
    ["Asia/Kolkata", 24],
  ])("shows no rows or counts until the lookup of the new server ends with %s", async (zone, size) => {
    const client = setup(fakeServer(rows, always("Europe/London")), inZone("Europe/Berlin"));
    const list: any = client.table("task").signal({ temporal: day });
    const count: any = client.resourceCountsSignal({ resources: ["task"], queriesByResource: { task: { temporal: day } } });
    const all: any = client.table("task").signal({});
    const heard: any[][] = [list, count].map((signal) => {
      const values: any[] = [];
      signal.subscribe((value: any) => { values.push(value); });
      return values;
    });
    all.subscribe(() => {});
    await vi.waitFor(() => expect(list.get()).toEqual(rows.slice(0, 5)));
    await vi.waitFor(() => expect(count.get()).toEqual({ task: 5 }));
    await vi.waitFor(() => expect(all.get()).toHaveLength(72));

    const second = fakeServer(rows, always(zone));
    const lookup = heldAnswer();
    second.load.mockReturnValueOnce(lookup.promise);
    const answer = second.query.getMockImplementation()!;
    const read = heldAnswer();
    second.query.mockImplementation(async (input: any) => { await read.promise; return answer(input); });
    await client.switchContext({ sync: second.sync });
    await vi.waitFor(() => expect(second.load).toHaveBeenCalled());

    for (const signal of [list, count]) {
      expect(signal.get()).toBeUndefined();
      expect(signal.loading).toBe(true);
      const late = vi.fn();
      signal.subscribe(late)();
      expect(late).not.toHaveBeenCalled();
    }
    // The open readers are told now, not only once the lookup ends.
    for (const values of heard) {
      expect(values.at(-1)).toBeUndefined();
      expect(values.filter((value) => value === undefined)).toHaveLength(1);
    }
    // Rows without dates are of no timezone.
    expect(all.get()).toHaveLength(72);

    lookup.resolve({ ok: true, result: { data: always(zone), nextCursor: null } });
    await vi.waitFor(() => expect(second.query).toHaveBeenCalledTimes(3));
    const isSame = zone === "Europe/London";
    expect(list.get()).toEqual(isSame ? rows.slice(0, 5) : undefined);
    expect(count.get()).toEqual(isSame ? { task: 5 } : undefined);
    expect(heard.map((values) => values.at(-1))).toEqual(isSame ? [rows.slice(0, 5), { task: 5 }] : [undefined, undefined]);
    read.resolve(undefined);
    await vi.waitFor(() => expect(list.loading || count.loading).toBe(false));
    await vi.waitFor(() => expect(count.get()).toEqual({ task: size }));
    expect(list.get()).toEqual(rows.slice(0, size));
    for (const values of heard) expect(values.filter((value) => value === undefined)).toHaveLength(1);
  });

  /** A client of A in London, whose device is there too, with two tables; "memo" is ready in storage. */
  async function setupTwoTables() {
    const twoTables: DatafnSchema = { resources: ["task", "memo"].map((name) => ({ ...schema.resources[0]!, name })) };
    const storageOf = async (memos: Row[]) => {
      const storage = new MemoryStorageAdapter(["task", "memo"]);
      for (const memo of memos) await storage.upsertRecord("memo", memo);
      await storage.setHydrationState("memo", "hydrating");
      await storage.setHydrationState("memo", "ready");
      return storage;
    };
    const mine = (name: string) => rows.map((row) => ({ ...row, id: row.id.replace("task", name) }));
    const client = setup(fakeServer(mine("a"), always("Europe/London")), inZone("Europe/London"), {
      schema: twoTables, storage: await storageOf(mine("a")),
    });
    const second = fakeServer(mine("b"), always("Asia/Kolkata"));
    const lookup = heldAnswer();
    second.load.mockReturnValueOnce(lookup.promise);
    const arrive = () => lookup.resolve({ ok: true, result: { data: always("Asia/Kolkata"), nextCursor: null } });
    const given: any[] = [];
    const mount = (table: string) => {
      const list: any = client.table(table as any).signal({ temporal: day, sort: ["id:asc"] });
      const count: any = client.resourceCountsSignal({ resources: [table], queriesByResource: { [table]: { temporal: day } } });
      for (const signal of [list, count]) signal.subscribe((value: any) => { given.push(value); });
      return { list, count };
    };
    return { client, second, arrive, storageOf, mine, mount, given };
  }

  it("shows no row or count of A to B while its lookup runs, also when a local table is read", async () => {
    const { client, second, arrive, storageOf, mine, mount, given } = await setupTwoTables();
    const { list, count } = mount("task");
    await vi.waitFor(() => expect(list.get()).toEqual(mine("a").slice(0, 5)));
    await vi.waitFor(() => expect(count.get()).toEqual({ task: 5 }));
    given.length = 0;

    await client.switchContext({ sync: second.sync, storage: await storageOf(mine("b")) });
    const once = client.table("task").query({ temporal: day, sort: ["id:asc"] });
    await vi.waitFor(() => expect(second.load).toHaveBeenCalled());
    // The local reads find no timezone changes yet and take the device's timezone, which was that of A.
    for (const timezone of ["Europe/London", "user"]) {
      const local: any = await client.table("memo" as any).query({ temporal: { ...day, timezone }, sort: ["id:asc"] });
      expect(local.data).toEqual(mine("b").slice(0, 5));
    }
    for (const signal of [list, count]) {
      expect(signal.get()).toBeUndefined();
      expect(signal.loading).toBe(true);
    }
    expect(second.query).not.toHaveBeenCalled();

    arrive();
    expect(((await once) as any).data).toEqual(mine("b").slice(0, 24));
    await vi.waitFor(() => expect(list.get()).toEqual(mine("b").slice(0, 24)));
    await vi.waitFor(() => expect(count.get()).toEqual({ task: 24 }));
    expect(second.zones()).toEqual(["Asia/Kolkata", "Asia/Kolkata", "Asia/Kolkata"]);
    expect(JSON.stringify(given)).not.toMatch(/"a:|"task":5/);
  });

  it("shows no row of A in a view of a local table, which follows the lookup when it ends", async () => {
    const { client, second, arrive, storageOf, mine, mount, given } = await setupTwoTables();
    const { list, count } = mount("memo");
    await vi.waitFor(() => expect(list.get()).toEqual(mine("a").slice(0, 5)));
    await vi.waitFor(() => expect(count.get()).toEqual({ memo: 5 }));
    given.length = 0;

    const storage = await storageOf(mine("b"));
    const read = heldAnswer();
    const listed = storage.listRecords.bind(storage);
    vi.spyOn(storage, "listRecords").mockImplementation(async (resource) => {
      if (resource === "memo") await read.promise;
      return listed(resource);
    });
    await client.switchContext({ sync: second.sync, storage });
    const once = client.table("task").query({ temporal: day });
    await vi.waitFor(() => expect(second.load).toHaveBeenCalled());
    await vi.waitFor(() => expect(storage.listRecords).toHaveBeenCalledWith("memo"));
    expect([list.get(), count.get()]).toEqual([undefined, undefined]);

    read.resolve(undefined);
    await vi.waitFor(() => expect(list.get()).toEqual(mine("b").slice(0, 5)));
    arrive();
    await once;
    await vi.waitFor(() => expect(list.get()).toEqual(mine("b").slice(0, 24)));
    await vi.waitFor(() => expect(count.get()).toEqual({ memo: 24 }));
    expect(JSON.stringify(given)).not.toContain('"a:');
  });

  it("gives a reader of restored rows no old rows of another view", async () => {
    const client = setup(fakeServer(rows, always("Europe/London")), inZone("Europe/Berlin"));
    const first: any = client.table("task").signal({ temporal: day });
    const second: any = client.table("task").signal({ temporal: time.day("due", "2026-05-18T03:00:00.000Z") });
    second.subscribe(() => {});
    const read: any[][] = [];
    let isSwitched = false;
    first.subscribe((value: any) => { if (isSwitched && value) read.push([value, second.get()]); });
    await vi.waitFor(() => expect(first.get()).toEqual(rows.slice(0, 5)));
    await vi.waitFor(() => expect(second.get()).toHaveLength(24));

    // The first day stays in London, the second one is now in Kolkata.
    const moved = [...always("Europe/London"), { ...always("Asia/Kolkata")[0], effectiveFrom: Date.parse("2026-05-17T12:00:00.000Z") }];
    const next = fakeServer(rows, moved);
    const lookup = heldAnswer();
    next.load.mockReturnValueOnce(lookup.promise);
    next.query.mockReturnValue(heldAnswer().promise);
    isSwitched = true;
    await client.switchContext({ sync: next.sync });
    await vi.waitFor(() => expect(next.load).toHaveBeenCalled());
    lookup.resolve({ ok: true, result: { data: moved, nextCursor: null } });
    await vi.waitFor(() => expect(next.query).toHaveBeenCalledTimes(2));
    expect(read).toEqual([[rows.slice(0, 5), undefined]]);
  });

  it("lets go of groups the server cut in a timezone the client never read", async () => {
    const groupsFrom = (server: ReturnType<typeof fakeServer>, key: string) => {
      const result = { groups: [{ key, total: 1 }], nextCursor: null };
      server.query.mockResolvedValue({ ok: true, result });
      return result;
    };
    const first = fakeServer();
    const inLondon = groupsFrom(first, "2026-05-16T23:00:00.000Z");
    const client = setup(first, inZone("Europe/Berlin"));
    const signal: any = client.table("task").signal({
      temporal: time.groupByDay("due", { alias: "day", timezone: "user" }), aggregations: { total: { count: "id" } },
    } as any);
    const values: any[] = [];
    signal.subscribe((value: any) => { values.push(value); });
    const statuses: any[] = [];
    client.sync.statusSignal().subscribe((status) => { statuses.push(status); });
    await vi.waitFor(() => expect(signal.get()).toEqual(inLondon));

    const second = fakeServer();
    const inKolkata = groupsFrom(second, "2026-05-16T18:30:00.000Z");
    const read = heldAnswer();
    second.query.mockImplementationOnce(() => read.promise);
    await client.switchContext({ sync: second.sync });
    await vi.waitFor(() => expect(second.query).toHaveBeenCalled());
    expect(first.load).not.toHaveBeenCalled();
    expect(signal.get()).toBeUndefined();
    expect(signal.loading).toBe(true);
    expect(values).toEqual([inLondon, undefined]);
    // A signal without dates keeps its value.
    expect(statuses).not.toContain(undefined);

    read.resolve({ ok: true, result: inKolkata });
    await vi.waitFor(() => expect(values).toEqual([inLondon, undefined, inKolkata]));
    expect(signal.get()).toEqual(inKolkata);
    // The server still gets the grouping as the caller gave it.
    expect(second.sent()).toEqual([time.groupByDay("due", { alias: "day", timezone: "user" })]);
  });

  it.each(["answers", "fails"])("lets go of rows when a plugin names another timezone and the read %s", async (outcome) => {
    let zone = "Europe/London";
    const plugin: any = {
      name: "test-plugin", runsOn: ["client"],
      beforeQuery: (_ctx: unknown, query: any) => ({ ...query, temporal: { ...query.temporal, timezone: zone } }),
    };
    const server = fakeServer(rows);
    const client = setup(server, inZone("Europe/Berlin"), { plugins: [plugin] });
    const list: any = client.table("task").signal({ temporal: day });
    const values: any[] = [];
    list.subscribe((value: any) => { values.push(value); });
    await vi.waitFor(() => expect(list.get()).toEqual(rows.slice(0, 5)));

    zone = "Asia/Kolkata";
    const held = heldAnswer();
    server.query.mockImplementationOnce(() => held.promise);
    server.mutation.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    await client.table("task").mutate({ operation: "insert", id: "task:new", record: { due: 1 } });
    await vi.waitFor(() => expect(server.query).toHaveBeenCalledTimes(2));
    expect(list.get()).toBeUndefined();
    expect(values.at(-1)).toBeUndefined();

    held.resolve(outcome === "answers"
      ? { ok: true, result: { data: rows.slice(0, 24), nextCursor: null } }
      : { ok: false, error: { code: "INTERNAL", message: "Test read failed" } });
    await vi.waitFor(() => expect(list.loading).toBe(false));
    expect(list.get()).toEqual(outcome === "answers" ? rows.slice(0, 24) : undefined);
    expect(server.zones()).toEqual(["Europe/London", "Asia/Kolkata"]);
  });
});

describe("a mounted live query of a client without a temporal setting", () => {
  it("reads \"user\" dates in storage again after a timezone change, and only those", async () => {
    const rows = rowsAround(KOLKATA);
    const storage = await storageWith(rows, "ready", [
      { id: "timezoneChange:london", timezone: "Europe/London", effectiveFrom: 0, recordedAt: 0 },
    ]);
    const client = createDatafnClient({ schema, clientId: "test-client", sync: fakeServer(rows).sync, storage });
    clients.push(client);
    const day = time.day("due", "2026-05-16T19:00:00.000Z", { timezone: "user" });
    const inUtc = client.table("task").signal({ temporal: { ...day, timezone: undefined } });
    const inUtcValues: unknown[] = [];
    inUtc.subscribe((value) => { inUtcValues.push(value); });
    const list = client.table("task").signal({ temporal: day });
    list.subscribe(() => {});
    const count = client.resourceCountsSignal({ resources: ["task"], queriesByResource: { task: { temporal: day } } });
    count.subscribe(() => {});
    await vi.waitFor(() => expect(list.get()).toEqual(rows.slice(0, 5)));
    await vi.waitFor(() => expect(count.get()).toEqual({ task: 5 }));
    await vi.waitFor(() => expect(inUtc.loading).toBe(false));
    const seen = inUtcValues.length;

    await client.temporal.setTimezone("Asia/Kolkata", { effectiveFrom: 1 });
    await vi.waitFor(() => expect(list.get()).toEqual(rows.slice(0, 24)));
    await vi.waitFor(() => expect(count.get()).toEqual({ task: 24 }));
    expect(inUtcValues).toHaveLength(seen);
  });
});

describe("a timezone change whose outcome a sync brings", () => {
  const today = tasks(time.day("due"));
  const rows = rowsAround(KOLKATA);
  const tokyo = Date.parse("2026-05-17T15:00:00.000Z");
  const kolkata = Date.parse(KOLKATA.start);
  const inKolkata = rows.slice(24, 48);
  const inTokyoDay = rows.filter(({ due }) => due >= tokyo && due < tokyo + 24 * HOUR);

  async function setupStorage(sync: Record<string, unknown> = {}) {
    setNow(KOLKATA.now);
    const server = fakeServer(rows);
    const storage = await storageWith(rows, "ready");
    await storeChanges(storage, []);
    const { client, live } = setupWithSearch(server, rows, { storage, sync: { ...server.sync, ...sync } });
    /** The live query first: it must not need another read to notice. */
    const expectDay = async (expected: Row[]) => {
      await vi.waitFor(() => expect(live.get()).toEqual(expected));
      expect(((await client.query(today)) as any).data).toEqual(expected);
      const search = { query: "today", temporalByResource: { task: time.day("due") }, limit: 100 };
      const found: any = await client.search({ ...search, source: "local" });
      expect(found.results.map(({ id }: Row) => id).sort()).toEqual(expected.map(({ id }) => id));
      await client.search({ ...search, source: "remote" });
      expect(server.search.mock.lastCall![0].filters.task.due.$gte).toBe(expected === inKolkata ? kolkata : tokyo);
    };
    return { client, server, storage, expectDay };
  }

  /** Every push is held, then refused with `code` for good, except for the edits `accepts` names. */
  function refusePushes(server: ReturnType<typeof fakeServer>, code: string, accepts = (_mutation: any) => false) {
    const answer = heldAnswer();
    const push = vi.fn(async ({ mutations }: any) => {
      await answer.promise;
      const errors = mutations.filter((mutation: any) => !accepts(mutation))
        .map(({ mutationId }: any) => ({ mutationId, code, message: "Test refusal", retryable: false }));
      const applied = mutations.filter(accepts).map(({ mutationId }: any) => mutationId);
      return { ok: true, result: { ok: errors.length === 0, applied, errors } };
    });
    (server.sync.remoteAdapter as any).push = push;
    return { push, refuse: () => answer.resolve(undefined) };
  }

  it.each([
    ["FORBIDDEN", "stops counting", false],
    ["CONFLICT", "stops counting when the server does not have it", false],
    ["CONFLICT", "still counts when the server has it", true],
  ])("refused with %s by a later push %s", async (code, _name, isKept) => {
    const { client, server, storage, expectDay } = await setupStorage({ offlinability: true });
    const { push, refuse } = refusePushes(server, code);
    const recorded: any = client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any).signal({});
    recorded.subscribe(() => {});

    const set: any = await client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    expect(set).toMatchObject({ ok: true, changed: true });
    await expectDay(inTokyoDay);
    await vi.waitFor(() => expect(recorded.get()).toHaveLength(1));
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());

    const repair = heldAnswer();
    server.load.mockImplementation(() => repair.promise);
    refuse();
    // At once, also while the read of the server's copy is still under way.
    await expectDay(inKolkata);
    expect(server.load).toHaveBeenCalledTimes(code === "CONFLICT" ? 1 : 0);
    repair.resolve({ ok: true, result: { data: isKept ? [set.record] : [], nextCursor: null } });
    await expectDay(isKept ? inTokyoDay : inKolkata);
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME)).toHaveLength(isKept ? 1 : 0);
    await vi.waitFor(() => expect(recorded.get()).toHaveLength(isKept ? 1 : 0));
  });

  it("refused by a push keeps an edit made while the push was under way", async () => {
    const { client, server, storage, expectDay } = await setupStorage({ offlinability: true });
    const { push, refuse } = refusePushes(server, "FORBIDDEN", ({ operation }) => operation === "merge");
    const set: any = await client.temporal.setTimezone("Asia/Kolkata", { effectiveFrom: 0 });
    expect(set).toMatchObject({ changed: false });
    const first: any = await client.temporal.recordTimezoneChange({ timezone: "Europe/London", effectiveFrom: 0 });
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
    const { id, ...record } = first.record;
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any)
      .mutate({ operation: "merge", id, record: { ...record, timezone: "Asia/Tokyo" } });

    refuse();
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    await expectDay(inTokyoDay);
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME)).toMatchObject([{ id, timezone: "Asia/Tokyo" }]);
  });

  it.each([
    ["the server's row to build on", true],
    ["no broken row when the server has none", false],
  ])("refused by a push gives a later edit of one field %s", async (_name, isKept) => {
    const { client, server, storage, expectDay } = await setupStorage({ offlinability: true });
    const { push, refuse } = refusePushes(server, "FORBIDDEN", ({ operation }) => operation === "merge");
    const first: any = await client.temporal.recordTimezoneChange({ timezone: "Europe/London", effectiveFrom: 0 });
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
    const { id } = first.record;
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any)
      .mutate({ operation: "merge", id, record: { timezone: "Asia/Tokyo" } });

    const repair = heldAnswer();
    server.load.mockImplementation(() => repair.promise);
    refuse();
    await vi.waitFor(() => expect(server.load).toHaveBeenCalled());
    // The edit is not shown or sent before the row it changes is back.
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME)).toEqual([]);
    await expectDay(inKolkata);
    expect(push).toHaveBeenCalledOnce();
    repair.resolve({ ok: true, result: { data: isKept ? [first.record] : [], nextCursor: null } });
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    expect(push.mock.lastCall![0].mutations).toMatchObject([{ operation: "merge", id }]);
    await expectDay(isKept ? inTokyoDay : inKolkata);
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME))
      .toEqual(isKept ? [expect.objectContaining({ ...first.record, timezone: "Asia/Tokyo" })] : []);
  });

  it("edited here does not count as edited once a push refuses the edit", async () => {
    const { client, server, expectDay } = await setupStorage({ offlinability: true });
    const { push, refuse } = refusePushes(server, "FORBIDDEN", ({ operation }) => operation === "insert");
    refuse();
    const first: any = await client.temporal.recordTimezoneChange({ timezone: "Asia/Kolkata", effectiveFrom: 0 });
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
    const repair = heldAnswer();
    server.load.mockImplementation(() => repair.promise);
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any)
      .mutate({ operation: "merge", id: first.record.id, record: { timezone: "Asia/Tokyo" } });
    await vi.waitFor(() => expect(server.load).toHaveBeenCalled());
    await expectDay(inKolkata);
    repair.resolve({ ok: true, result: { data: [first.record], nextCursor: null } });
    await vi.waitFor(async () => expect(await client.temporal.listTimezoneChanges()).toEqual([expect.objectContaining(first.record)]));
    await expectDay(inKolkata);
  });

  it("deleted here comes back when a push refuses the delete", async () => {
    const { client, server, expectDay } = await setupStorage({ offlinability: true });
    const { push, refuse } = refusePushes(server, "FORBIDDEN", ({ operation }) => operation === "insert");
    refuse();
    const set: any = await client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
    server.load.mockResolvedValue({ ok: true, result: { data: [set.record], nextCursor: null } });
    await client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any).delete(set.record.id);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    await expectDay(inTokyoDay);
  });

  it.each([
    ["FORBIDDEN", "stops counting in another tab too"],
    ["CONFLICT", "counts in another tab again once the server is seen to have it"],
  ])("refused with %s by a push %s", async (code) => {
    const { client, server, storage } = await setupStorage({ offlinability: true, crossTab: true });
    const { push, refuse } = refusePushes(server, code);
    const other = setup(server, inZone("Asia/Kolkata"), { storage, sync: { ...server.sync, crossTab: true } });
    const live = other.table("task").signal({ temporal: time.day("due"), sort: ["id:asc"] });
    live.subscribe(() => {});
    await vi.waitFor(() => expect(live.get()).toEqual(inKolkata));

    const set: any = await client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    await vi.waitFor(() => expect(live.get()).toEqual(inTokyoDay));
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
    const repair = heldAnswer();
    server.load.mockImplementation(() => repair.promise);
    refuse();
    await vi.waitFor(() => expect(live.get()).toEqual(inKolkata));
    repair.resolve({ ok: true, result: { data: [set.record], nextCursor: null } });
    if (code === "CONFLICT") await vi.waitFor(() => expect(live.get()).toEqual(inTokyoDay));
  });

  it.each(["refused", "cleared"])("%s before it is recorded in full does not count", async (outcome) => {
    const refused = heldAnswer();
    const { client, server, expectDay } = await setupStorage({ offlinability: true });
    const { refuse } = refusePushes(server, "FORBIDDEN");
    client.subscribe(({ type, action }) => { if (type === "sync_applied" && action === "delete") refused.resolve(undefined); });
    const table: any = client.table(TIMEZONE_CHANGE_RESOURCE_NAME as any);
    // The write of the row itself, without the client's own record of it.
    const set = client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    if (outcome === "refused") {
      refuse();
      await refused.promise;
    } else {
      await vi.waitFor(async () => expect((await table.query({})).data).toHaveLength(1), { interval: 0 });
      await client.clear();
    }
    await set;
    expect(await client.temporal.currentTimezone()).toBe("Asia/Kolkata");
    if (outcome === "refused") await expectDay(inKolkata);
  });

  it("still queued when the app clears its local data stops counting", async () => {
    const { client, server } = await setupStorage({ offlinability: true });
    const { push } = refusePushes(server, "FORBIDDEN");
    const live = client.table("task").signal({ temporal: time.day("due"), sort: ["id:asc"] });
    await client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    await vi.waitFor(() => expect(live.get()).toEqual(inTokyoDay));
    await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());

    await client.clear();
    await vi.waitFor(() => expect(live.get()).toEqual(inKolkata));
    expect(await client.temporal.currentTimezone()).toBe("Asia/Kolkata");
    server.query.mockClear();
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Kolkata"]);
  });

  it.each([
    ["the app clears its data after that load", "after", false],
    ["the app clears its data during that load", "during", false],
    ["another tab clears the data after that load", "after", true],
    ["another tab clears the data during that load", "during", true],
  ])("queued while the timezone table loads stops counting when %s", async (_name, moment, isOtherTab) => {
    setNow(KOLKATA.now);
    const server = fakeServer(rows);
    const storage = await storageWith(rows, "ready");
    await storage.setHydrationState(TIMEZONE_CHANGE_RESOURCE_NAME, "hydrating");
    // Holds the first load once the queued row was added to the server's answer.
    const loaded = vi.fn();
    const release = heldAnswer();
    const plugin: any = {
      name: "test-plugin", runsOn: ["client"],
      afterQuery: async (_ctx: unknown, query: any, result: any) => {
        if (query.resource !== TIMEZONE_CHANGE_RESOURCE_NAME) return result;
        loaded(result.data);
        if (loaded.mock.calls.length === 1) await release.promise;
        return result;
      },
    };
    const sync = { ...server.sync, offlinability: true, crossTab: true };
    const { client, live } = setupWithSearch(server, rows, { storage, plugins: [plugin], sync });
    const clearing = isOtherTab ? setup(server, inZone("Asia/Kolkata"), { storage, sync }) : client;
    const told = new Promise<void>((resolve) => {
      client.subscribe(({ action }) => { if (action === "clear") resolve(); });
    });
    await vi.waitFor(() => expect(live.get()).toEqual(inKolkata));
    server.mutation.mockRejectedValueOnce(Object.assign(new Error("Test device is offline"), { code: "TRANSPORT_ERROR" }));
    await client.temporal.recordTimezoneChange({ timezone: "Asia/Tokyo", effectiveFrom: 0 });
    await vi.waitFor(() => expect(live.get()).toEqual(inTokyoDay));

    // A read of the server needs the load.
    await storage.setHydrationState("task", "hydrating");
    const reading = client.query(today);
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
    expect(loaded.mock.calls[0]![0]).toMatchObject([{ timezone: "Asia/Tokyo" }]);
    if (moment === "after") {
      release.resolve(undefined);
      await reading;
    }
    await clearing.clear();
    // This tab knows of the clear before the load ends.
    if (isOtherTab) await told;
    release.resolve(undefined);
    await reading;
    await vi.waitFor(() => expect(live.get()).toEqual(inKolkata));
    server.query.mockClear();
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Kolkata"]);
    expect(await client.temporal.currentTimezone()).toBe("Asia/Kolkata");
  });

  it("queued while the timezone table loads and refused later stops counting", async () => {
    setNow(KOLKATA.now);
    const server = fakeServer(rows);
    const storage = await storageWith(rows, "ready");
    const errorOf = ({ mutationId }: any) => ({ mutationId, code: "FORBIDDEN", message: "Test refusal", retryable: false });
    (server.sync.remoteAdapter as any).push = async ({ mutations }: any) =>
      ({ ok: true, result: { ok: false, applied: [], errors: mutations.map(errorOf) } });
    const client = setup(server, inZone("Asia/Kolkata"), { storage, sync: { ...server.sync, offlinability: true } });
    const rejected = new Promise<void>((resolve) => {
      client.subscribe(({ type, action }) => { if (type === "sync_applied" && action === "delete") resolve(); });
    });
    server.mutation.mockRejectedValueOnce(Object.assign(new Error("Test device is offline"), { code: "TRANSPORT_ERROR" }));
    await expect(client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 })).resolves.toMatchObject({ changed: true });
    expect(((await client.query(today)) as any).data).toEqual(inTokyoDay);

    // Sends what is queued.
    await client.table("task").mutate({ operation: "insert", id: "task:new", record: { due: 1 } });
    await rejected;
    expect(((await client.query(today)) as any).data).toEqual(inKolkata);
    expect(await storage.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME)).toEqual([]);
  });

  it.each([
    ["the sync engine", true, (client: any) => client.sync.pullNow()],
    ["a pull of the app", false, (client: any) => client.sync.pull({ clientId: "test-client", cursors: {} })],
  ])("deleted by another client stops counting, also before storage has shown it, with %s", async (_name, offlinability, pull) => {
    const { client, server, storage, expectDay } = await setupStorage({ offlinability });
    (server.sync.remoteAdapter as any).push = async ({ mutations }: any) => ({
      ok: true, result: { ok: true, applied: mutations.map(({ mutationId }: any) => mutationId) },
    });
    const list = storage.listRecords.bind(storage);
    vi.spyOn(storage, "listRecords").mockImplementation(async (resource) =>
      resource === TIMEZONE_CHANGE_RESOURCE_NAME ? [] : list(resource));
    const set: any = await client.temporal.setTimezone("Asia/Tokyo", { effectiveFrom: 0 });
    await expectDay(inTokyoDay);

    await storage.setCursor(TIMEZONE_CHANGE_RESOURCE_NAME, "1");
    (server.sync.remoteAdapter as any).pull = async () => ({
      ok: true,
      result: {
        ok: true, records: {}, deleted: { [TIMEZONE_CHANGE_RESOURCE_NAME]: [set.record.id] },
        cursors: { [TIMEZONE_CHANGE_RESOURCE_NAME]: "2" }, hasMore: false,
      },
    });
    await pull(client);
    await expectDay(inKolkata);
  });
});

describe("a timezone change of a client without storage whose first write failed", () => {
  const today = tasks(time.day("due"));
  const input = { timezone: "Asia/Tokyo", effectiveFrom: 0, recordedAt: 1 };

  it("counts once a later load brings it", async () => {
    const server = fakeServer();
    const client = setup(server);
    const answer = server.mutation.getMockImplementation()!;
    server.mutation.mockImplementationOnce(async (sent: any) => {
      await answer(sent);
      throw new Error("Test response was lost");
    });
    await expect(client.temporal.recordTimezoneChange(input)).resolves.toMatchObject({ ok: false });
    expect(await client.temporal.listTimezoneChanges()).toHaveLength(1);
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Tokyo"]);
  });

  it("counts once it is written again", async () => {
    const server = fakeServer();
    const client = setup(server);
    server.mutation.mockRejectedValueOnce(new Error("Test request failed"));
    await expect(client.temporal.recordTimezoneChange(input)).resolves.toMatchObject({ ok: false });
    await client.query(today);
    await expect(client.temporal.recordTimezoneChange(input)).resolves.toMatchObject({ ok: true });
    await client.query(today);
    expect(server.zones()).toEqual(["Asia/Kolkata", "Asia/Tokyo"]);
  });
});

/**
 * DATA-216: remote reads refused with a rate limit wait and are sent again.
 */
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import {
  combineSignals,
  createDatafnClient,
  MemoryStorageAdapter,
  type DatafnClientConfig,
  type DatafnSyncConfig,
} from "../src/index.js";
import { EventBus } from "../src/events/bus.js";
import {
  createReadRetry,
  retryRateLimitedClone,
  snapshotReadPayload,
} from "../src/remote/rate-limit-retry.js";
import { SignalRegistry } from "../src/signals/querySignal.js";

const schema: DatafnSchema = {
  resources: [
    {
      name: "notes",
      version: 1,
      fields: [{ name: "title", type: "string", required: false }],
    },
  ],
  relations: [],
};

const refusal = (retryAfterMs?: number, code = "RATE_LIMITED") => ({
  ok: false,
  error: { code, message: "Too many requests", details: { path: "$", retryAfterMs } },
});
const page = (title = "first") => ({
  ok: true,
  result: { data: [{ id: "n1", title }], nextCursor: null },
});
const searchPage = { ok: true, result: { results: [] } };

const cloned = {
  ok: true,
  result: { ok: true, data: { notes: [{ id: "n1", title: "stored" }] }, cursors: {}, next: {} },
};

/** A client whose remote answers with `answers` in order, then with a page. */
function setup(
  answers: unknown[],
  sync: Partial<DatafnSyncConfig> = {},
  config: Partial<DatafnClientConfig<DatafnSchema>> = {},
  clone: () => Promise<unknown> = async () => ({ ok: true, result: {} }),
) {
  const sentAt: number[] = [];
  const answer = async () => {
    sentAt.push(performance.now());
    return answers.length > 0 ? answers.shift() : page();
  };
  const query = vi.fn(answer);
  const search = vi.fn(answer);
  const unused = async () => ({ ok: true, result: {} });
  const mutation = async () => ({ ok: true, result: { ok: true } });
  const client = createDatafnClient({
    schema,
    clientId: "test-client",
    sync: {
      mode: "sync",
      remoteAdapter: {
        query, search, mutation, transact: unused, seed: unused,
        clone, pull: unused, push: unused, reconcile: unused,
      },
      ...sync,
    },
    ...config,
  });
  return { client, query, search, sentAt };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The signal coalesces the changes of one such window into one re-read. */
const REFRESH_WINDOW_MS = 16;
const notes = { resource: "notes", version: 1 };

function watch(signal: { subscribe(fn: (value: any) => void): () => void; error: unknown }) {
  const errors: unknown[] = [];
  const values: unknown[] = [];
  signal.subscribe((value) => {
    values.push(value);
    if (signal.error) errors.push(signal.error);
  });
  return { errors, values };
}

describe("rate-limited reads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["RATE_LIMITED", "DATAFN_ROUTE_RATE_LIMITED"])(
    "keeps a first read loading after %s until its retry returns data",
    async (code) => {
      const { client, query } = setup([refusal(60_000, code)]);
      const signal = client.table("notes").signal({});
      const { errors, values } = watch(signal);

      await advance(59_999);
      expect(query).toHaveBeenCalledTimes(1);
      expect(signal.loading).toBe(true);
      expect(signal.error).toBeNull();
      expect(values).toEqual([]);

      await advance(1);
      expect(query).toHaveBeenCalledTimes(2);
      expect(signal.loading).toBe(false);
      expect(signal.get()).toEqual([{ id: "n1", title: "first" }]);
      expect(errors).toEqual([]);
    },
  );

  it("keeps a re-read refreshing and its value in place while it waits", async () => {
    const { client } = setup([page(), refusal(2_000), page("second")]);
    const signal = client.table("notes").signal({});
    watch(signal);
    await advance(0);

    await client.mutate({
      resource: "notes", version: 1, operation: "insert", id: "n2", record: { title: "new" },
    });
    await advance(REFRESH_WINDOW_MS);
    await advance(1_999);
    expect(signal.refreshing).toBe(true);
    expect(signal.loading).toBe(false);
    expect(signal.error).toBeNull();
    expect(signal.get()).toEqual([{ id: "n1", title: "first" }]);

    await advance(1);
    expect(signal.refreshing).toBe(false);
    expect(signal.get()).toEqual([{ id: "n1", title: "second" }]);
  });

  it("reports the refusal with its code after three retries", async () => {
    const { client, sentAt } = setup(Array.from({ length: 9 }, () => refusal()));
    const signal = client.table("notes").signal({});
    watch(signal);
    const start = performance.now();

    await advance(6_999);
    expect(signal.loading).toBe(true);
    expect(signal.error).toBeNull();
    await advance(60_000);

    expect(sentAt.map((at) => at - start)).toEqual([0, 1_000, 3_000, 7_000]);
    expect(signal.loading).toBe(false);
    expect(signal.error).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("uses the configured number of retries", async () => {
    const { client, query } = setup([refusal(), refusal()], {
      readRateLimitRetry: { maxRetries: 0 },
    });
    await expect(client.query(notes)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("does not wait more than 65 seconds in total", async () => {
    const { client, query } = setup([refusal(60_000), refusal(60_000)]);
    const read = expect(client.query(notes)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await advance(60_000);
    await read;
    expect(query).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a validation error", async () => {
    const { client, query } = setup([refusal(1_000, "DFQL_INVALID")]);
    await expect(client.query(notes)).rejects.toMatchObject({ code: "DFQL_INVALID" });
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("shares the latest wake-up time and spreads the reads with jitter", async () => {
    const { client, sentAt } = setup([refusal(1_000), refusal(3_000)]);
    vi.mocked(Math.random).mockReturnValueOnce(0.2).mockReturnValueOnce(0.8);
    const start = performance.now();
    const reads = Promise.all([client.query(notes), client.query({ ...notes, limit: 1 })]);

    await advance(4_000);
    await reads;
    expect(sentAt.map((at) => at - start)).toEqual([0, 0, 3_100, 3_400]);
  });

  it("retries a refused search and leaves its wake-up time to searches", async () => {
    const result = { results: [{ id: "n1", resource: "notes", score: 1, data: { title: "first" } }] };
    const { client, query, search } = setup([refusal(5_000), refusal(1_000), page(), { ok: true, result }]);
    const searching = client.search({ query: "first", source: "remote" });
    await advance(0);
    const reading = client.query(notes);

    await advance(1_000);
    await reading;
    expect(query).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenCalledTimes(1);

    await advance(4_000);
    await expect(searching).resolves.toEqual(result);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("sends nothing more once a waiting signal is disposed", async () => {
    const { client, query } = setup([refusal(1_000)]);
    const signal = client.table("notes").signal({});
    const { errors, values } = watch(signal);
    await advance(500);
    expect(query).toHaveBeenCalledTimes(1);

    signal.dispose();
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
    expect(values).toEqual([]);
    expect(errors).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a waiting signal without an error when the client is destroyed", async () => {
    const { client, query } = setup([refusal(1_000)]);
    const signal = client.resourceCountsSignal({ resources: ["notes"] });
    const { errors } = watch(signal);
    await advance(500);
    expect(query).toHaveBeenCalledTimes(1);
    await client.destroy();
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(signal.error).toBeNull();
  });

  it.each(["query", "search"] as const)(
    "cancels a waiting %s when the client is destroyed",
    async (kind) => {
      const { client, ...remote } = setup([refusal(1_000)]);
      const read = expect(
        kind === "query" ? client.query(notes) : client.search({ query: "first", source: "remote" }),
      ).rejects.toMatchObject({ code: "DFQL_ABORTED" });
      await advance(500);
      await client.destroy();
      await read;
      await advance(65_000);
      expect(remote[kind]).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["query", "search"] as const)("cancels a waiting %s when its caller aborts", async (kind) => {
    const { client, ...remote } = setup([refusal(1_000)]);
    const controller = new AbortController();
    const { signal } = controller;
    const read = expect(
      kind === "query"
        ? client.query({ ...notes, signal })
        : client.search({ query: "first", source: "remote", signal }),
    ).rejects.toMatchObject({ code: "DFQL_ABORTED" });
    await advance(500);
    controller.abort();
    await read;
    await advance(65_000);
    expect(remote[kind]).toHaveBeenCalledTimes(1);
  });

  it("cancels a waiting batch once every query in it is aborted", async () => {
    const { client, query } = setup([refusal(1_000), refusal(1_000)]);
    const [first, second] = [new AbortController(), new AbortController()];
    const batch = (...signals: AbortSignal[]) =>
      client.query(signals.map((signal) => ({ ...notes, signal })) as any)
        .catch((error: unknown) => error);

    // One caller's signal on every query.
    const shared = batch(first.signal, first.signal);
    await advance(500);
    first.abort();
    expect(await shared).toMatchObject({ code: "DFQL_ABORTED" });
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);

    // The second query is still wanted until its own signal aborts.
    const mixed = batch(first.signal, second.signal);
    await advance(500);
    expect(vi.getTimerCount()).toBe(1);
    second.abort();
    expect(await mixed).toMatchObject({ code: "DFQL_ABORTED" });
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each(["single", "batch"])(
    "cancels a waiting %s query whose signal a plugin dropped",
    async (kind) => {
      const { client, query } = setup([refusal(1_000)], {}, {
        plugins: [{
          name: "rebuild",
          runsOn: ["client"],
          beforeQuery: async (_ctx, q) => (Array.isArray(q) ? q.map(() => notes) : notes),
        }],
      });
      const [first, second] = [new AbortController(), new AbortController()];
      const queries = [first, second].map(({ signal }) => ({ ...notes, signal }));
      const read = client.query((kind === "batch" ? queries : queries[0]) as any)
        .catch((error: unknown) => error);
      await advance(500);
      first.abort();
      await advance(0);
      // The batch is still wanted until its other query is aborted.
      expect(vi.getTimerCount()).toBe(kind === "batch" ? 1 : 0);
      second.abort();
      expect(await read).toMatchObject({ code: "DFQL_ABORTED" });
      await advance(65_000);
      expect(query).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["query", "search"] as const)(
    "waits when a custom adapter rejects a %s with the refusal",
    async (kind) => {
      const { client, ...remote } = setup(kind === "search" ? [searchPage] : []);
      const send = remote[kind];
      const run = () =>
        kind === "query" ? client.query(notes) : client.search({ query: "first", source: "remote" });
      const { error } = refusal(2_000);

      send.mockRejectedValueOnce(error);
      const retried = run();
      await advance(1_999);
      expect(send).toHaveBeenCalledTimes(1);
      await advance(1);
      await retried;
      expect(send).toHaveBeenCalledTimes(2);

      // The last rejection is passed on as it came.
      send.mockRejectedValue(error);
      const refused = run().catch((reason: unknown) => reason);
      await advance(65_000);
      expect(await refused).toBe(error);
      expect(send).toHaveBeenCalledTimes(6);

      const invalid = { ...error, code: "DFQL_INVALID" };
      send.mockRejectedValue(invalid);
      await expect(run()).rejects.toBe(invalid);
      expect(send).toHaveBeenCalledTimes(7);
    },
  );

  /** Edits a shown record without changing membership, so only it is re-read. */
  async function editShownRecord(client: ReturnType<typeof setup>["client"]) {
    await client.mutate({
      resource: "notes", version: 1, operation: "merge", id: "n1", record: { title: "edited" },
    });
    await advance(REFRESH_WINDOW_MS);
  }

  it("keeps a per-record re-read refreshing until its retry returns data", async () => {
    const { client, query } = setup([page(), refusal(2_000), page("second")]);
    const signal = client.table("notes").signal({});
    const refreshingWhenNotified: boolean[] = [];
    signal.subscribe(() => refreshingWhenNotified.push(signal.refreshing));
    await advance(0);
    await editShownRecord(client);
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({ filters: expect.anything() }),
    );
    expect(signal.refreshing).toBe(true);

    await advance(2_000);
    expect(query).toHaveBeenCalledTimes(3);
    expect(signal.refreshing).toBe(false);
    expect(signal.get()).toEqual([{ id: "n1", title: "second" }]);
    expect(refreshingWhenNotified.at(-1)).toBe(false);
  });

  it("reads everything again, once, for a reader who returns while a per-record re-read waits", async () => {
    const full = { ok: true, result: { data: [{ id: "n1", title: "second" }, { id: "n2", title: "elsewhere" }] } };
    const { client, query } = setup([page(), refusal(60_000), full]);
    const signal = client.table("notes").signal({});
    const leave = signal.subscribe(() => {});
    await advance(0);
    await editShownRecord(client);
    expect(signal.refreshing).toBe(true);
    leave();
    signal.subscribe(() => {});
    await advance(65_000);

    const filters = (query.mock.calls as unknown[][]).map(([payload]) => (payload as any).filters);
    expect(filters).toEqual([undefined, { id: { $in: ["n1"] } }, undefined]);
    expect(signal.get()).toEqual(full.result.data);
    expect(signal.refreshing).toBe(false);
  });

  it("reports a refused per-record re-read without a second round of retries", async () => {
    const { client, query } = setup([page(), ...Array.from({ length: 4 }, () => refusal())]);
    const signal = client.table("notes").signal({});
    watch(signal);
    await advance(0);
    await editShownRecord(client);
    // Like a UI store: it sees the signal's state only when notified.
    const seen: unknown[] = [];
    signal.subscribe((value) =>
      seen.push({ value, refreshing: signal.refreshing, code: signal.error?.code }),
    );
    const value = [{ id: "n1", title: "edited" }];
    expect(seen).toEqual([{ value, refreshing: true, code: undefined }]);
    await advance(65_000);
    expect(seen.slice(1)).toEqual([{ value, refreshing: false, code: "RATE_LIMITED" }]);
    expect(query).toHaveBeenCalledTimes(5);
    expect(signal.refreshing).toBe(false);
    expect(signal.error).toMatchObject({ code: "RATE_LIMITED" });

    // The next change reads everything again, which clears the error.
    await editShownRecord(client);
    expect(query).toHaveBeenCalledTimes(6);
    expect(signal.error).toBeNull();
  });

  it("tells subscribers when a refused full re-read has used up its retries", async () => {
    const { client, query } = setup([page(), ...Array.from({ length: 4 }, () => refusal())]);
    const signal = client.table("notes").signal({});
    watch(signal);
    await advance(0);
    await client.mutate({
      resource: "notes", version: 1, operation: "insert", id: "n2", record: { title: "new" },
    });
    await advance(REFRESH_WINDOW_MS);
    // Like a UI store that attaches during the wait.
    const seen: unknown[] = [];
    signal.subscribe((value) =>
      seen.push({ value, refreshing: signal.refreshing, code: signal.error?.code }),
    );
    await advance(65_000);
    const value = [{ id: "n1", title: "first" }];
    expect(seen).toEqual([
      { value, refreshing: true, code: undefined },
      { value, refreshing: false, code: "RATE_LIMITED" },
    ]);
    expect(query).toHaveBeenCalledTimes(5);
  });

  const insertRecord = async (client: ReturnType<typeof setup>["client"]) => {
    await client.mutate({
      resource: "notes", version: 1, operation: "insert", id: "n2", record: { title: "new" },
    });
    await advance(REFRESH_WINDOW_MS);
  };

  it.each([
    { name: "a full re-read's resend fails", change: insertRecord, failures: 1, title: "first" },
    {
      name: "a per-record re-read's resend and then the full read fail",
      change: editShownRecord, failures: 2, title: "edited",
    },
  ])("tells subscribers once when $name", async ({ change, failures, title }) => {
    const failed = refusal(undefined, "DFQL_INVALID");
    const { client, query } = setup([
      page(), refusal(2_000), ...Array.from({ length: failures + 1 }, () => failed),
    ]);
    const signal = client.table("notes").signal({});
    watch(signal);
    await advance(0);
    await change(client);
    const seen: unknown[] = [];
    signal.subscribe((value) =>
      seen.push({ value, refreshing: signal.refreshing, code: signal.error?.code }),
    );
    await advance(2_000 + REFRESH_WINDOW_MS);
    const value = [{ id: "n1", title }];
    const settled = [
      { value, refreshing: true, code: undefined },
      { value, refreshing: false, code: "DFQL_INVALID" },
    ];
    expect(seen).toEqual(settled);
    expect(query).toHaveBeenCalledTimes(2 + failures);

    // A later re-read that fails without a wait stays silent.
    await insertRecord(client);
    expect(query).toHaveBeenCalledTimes(3 + failures);
    expect(seen).toEqual(settled);
  });

  it.each(["query", "batch", "search"] as const)(
    "sends a refused %s again as it was when the caller changes it meanwhile",
    async (kind) => {
      const answer = {
        query: page(),
        batch: { ok: true, result: [page().result] },
        search: searchPage,
      }[kind];
      const { client, ...remote } = setup([refusal(1_000), answer]);
      const { signal } = new AbortController();
      const filters = { title: { $in: ["first"] }, $or: [{ id: { $in: ["n1"] } }] };
      const read =
        kind === "search"
          ? client.search({ query: "first", source: "remote", resources: ["notes"], filters, signal } as any)
          : client.query((kind === "batch" ? [{ ...notes, filters, signal }] : { ...notes, filters, signal }) as any);
      await advance(500);
      const send = remote[kind === "search" ? "search" : "query"];
      const sent = () => (send.mock.calls as unknown[][]).map(([payload]) => JSON.stringify(payload));
      const [refused] = sent();
      expect(refused).toContain('"first"');
      filters.title.$in.push("second");
      filters.$or[0].id.$in = ["n2"];
      await advance(500);
      await read;

      expect(sent()).toEqual([refused, refused]);
      // The abort signal is the caller's own, not a copy.
      const resent = [(send.mock.calls as unknown[][])[1][0]].flat()[0] as { signal: unknown };
      expect(resent.signal).toBe(signal);
    },
  );

  it.each([
    { outcome: "succeeds", answer: page("second"), title: "second", code: undefined },
    {
      outcome: "fails", answer: refusal(undefined, "DFQL_INVALID"),
      title: "edited", code: "DFQL_INVALID",
    },
  ])("ends a per-record re-read's wait when a full read supersedes it and $outcome", async ({
    answer, title, code,
  }) => {
    const bus = new EventBus();
    const retry = createReadRetry(undefined);
    const answers: any[] = [page(), refusal(60_000), answer];
    const send = vi.fn(async () => answers.shift() ?? page("late"));
    const runQuery = async (
      _query: unknown, _observe?: (query: unknown) => void, signal?: AbortSignal,
      onWait?: () => void,
    ) => {
      const response = await retry(send, [signal], onWait);
      if (!response.ok) throw response.error;
      return response.result;
    };
    const signal = new SignalRegistry({}, bus, schema, [], runQuery).getSignal<any>(notes) as any;
    const refreshingWhenNotified: boolean[] = [];
    signal.subscribe(() => refreshingWhenNotified.push(signal.refreshing));
    await advance(0);
    bus.emit({
      type: "mutation_applied", resource: "notes", action: "merge", ids: ["n1"],
      record: { title: "edited" }, created: false,
    } as any);
    await advance(REFRESH_WINDOW_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(signal.refreshing).toBe(true);

    // Like a UI store that attaches during the wait.
    const seen: unknown[] = [];
    signal.subscribe((value: unknown) =>
      seen.push({ value, refreshing: signal.refreshing, code: signal.error?.code }),
    );
    await signal.refresh();
    expect(signal.refreshing).toBe(false);
    expect(refreshingWhenNotified.at(-1)).toBe(false);
    await advance(65_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(seen.slice(1)).toEqual([{ value: [{ id: "n1", title }], refreshing: false, code }]);
  });

  describe("combined signals", () => {
    const combined = {
      resourceCountsSignal: (client: any) => client.resourceCountsSignal({ resources: ["notes"] }),
      combineSignals: (client: any) =>
        combineSignals([client.table("notes").signal({})], () => null),
      "combineSignals over a combined signal": (client: any) =>
        combineSignals([client.resourceCountsSignal({ resources: ["notes"] })], () => null),
      "combineSignals over a KV signal": (client: any) =>
        combineSignals([client.kv.signal("test-key")], () => null),
    };

    it.each(Object.entries(combined))("%s sends nothing more once disposed", async (_name, create) => {
      const { client, query } = setup([refusal(1_000)]);
      const signal = create(client);
      watch(signal);
      await advance(500);
      signal.dispose();
      await advance(0);

      // Nor does a later write make it read for nobody.
      await client.mutate({
        resource: "notes", version: 1, operation: "insert", id: "n2", record: { title: "new" },
      });
      await advance(65_000);
      expect(query).toHaveBeenCalledTimes(1);
    });

    it("keeps the wait while another reader follows the source", async () => {
      const { client, query } = setup([refusal(1_000)]);
      const source = client.table("notes").signal({});
      watch(source);
      const signal = combineSignals([source], () => source.get());
      watch(signal);
      await advance(500);
      signal.dispose();
      await advance(500);
      expect(query).toHaveBeenCalledTimes(2);
      expect(source.get()).toEqual([{ id: "n1", title: "first" }]);
    });

    it("lets a source whose wait was cancelled be read again", async () => {
      const { client, query } = setup([refusal(60_000)]);
      const source = client.table("notes").signal({});
      const signal = combineSignals([source], () => source.get());
      watch(signal);
      await advance(500);
      signal.dispose();
      const { errors } = watch(source);
      await advance(REFRESH_WINDOW_MS);
      expect(query).toHaveBeenCalledTimes(2);
      expect(source.get()).toEqual([{ id: "n1", title: "first" }]);
      expect(errors).toEqual([]);
    });
  });

  it("reads storage as soon as a clone finishes during the wait", async () => {
    let finishClone!: (response: unknown) => void;
    const { client, query } = setup(
      [refusal(60_000)],
      {},
      { storage: new MemoryStorageAdapter(["notes"]) },
      () => new Promise((resolve) => { finishClone = resolve; }),
    );
    const signal = client.table("notes").signal({});
    const { errors } = watch(signal);
    const cloning = client.sync.clone({ clientId: "test-client", tables: ["notes"] });
    await advance(1_000);
    expect(signal.loading).toBe(true);

    finishClone(cloned);
    await cloning;
    await advance(REFRESH_WINDOW_MS);
    expect(signal.loading).toBe(false);
    expect(signal.get()).toMatchObject([{ id: "n1", title: "stored" }]);
    expect(errors).toEqual([]);
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("reads storage with the filters it was created with when the caller changes them during the wait", async () => {
    const { client, query } = setup(
      [refusal(60_000)],
      {},
      { storage: new MemoryStorageAdapter(["notes"]) },
      async () => ({
        ok: true,
        result: {
          ...cloned.result,
          data: { notes: [{ id: "n1", title: "first" }, { id: "n2", title: "second" }] },
        },
      }),
    );
    const filters = { title: { $in: ["first"] } };
    const signal = client.table("notes").signal({ filters });
    const { errors } = watch(signal);
    await advance(500);
    filters.title.$in = ["second"];
    await client.sync.clone({ clientId: "test-client", tables: ["notes"] });
    await advance(REFRESH_WINDOW_MS);

    expect(signal.loading).toBe(false);
    expect(signal.get()).toMatchObject([{ id: "n1", title: "first" }]);
    expect(errors).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a re-read", (client: any) => client.mutate({
      resource: "notes", version: 1, operation: "insert", id: "n2", record: { title: "new" },
    })],
    ["a context switch", (client: any) => client.switchContext({ clientId: "other-client" })],
  ])("asks for the filters it was created with on %s", async (_name, readAgain) => {
    const { client, query } = setup([]);
    const filters = { title: { $in: ["first"] } };
    watch(client.table("notes").signal({ filters }));
    await advance(0);
    filters.title.$in = ["second"];
    await readAgain(client);
    await advance(REFRESH_WINDOW_MS);

    const sent = (query.mock.calls as unknown[][]).map(([payload]) => (payload as any).filters);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("keeps waiting when a sync leaves the resource on the server", async () => {
    const storage = new MemoryStorageAdapter(["notes"]);
    vi.spyOn(storage, "getHydrationState").mockResolvedValue("hydrating");
    const { client, query } = setup([refusal(5_000)], {}, { storage }, async () => cloned);
    const applied = vi.fn();
    client.subscribe(applied, { type: "sync_applied" });
    watch(client.table("notes").signal({}));
    await advance(0);
    await client.sync.clone({ clientId: "test-client", tables: ["notes"] });
    expect(applied).toHaveBeenCalledTimes(1);

    await advance(4_999);
    expect(query).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(query).toHaveBeenCalledTimes(2);
  });

  /** A client whose plugin sends every query to the resource "feeds". */
  function setupRedirect(isRemoteOnly: boolean, clone: () => Promise<unknown>) {
    const [resource] = schema.resources;
    return setup(
      [refusal(5_000)],
      {},
      {
        schema: {
          ...schema,
          resources: [resource, { ...resource, name: "feeds", isRemoteOnly }],
        },
        storage: new MemoryStorageAdapter(["notes", "feeds"]),
        plugins: [{
          name: "redirect",
          runsOn: ["client"],
          beforeQuery: async (_ctx, q) => ({ ...(q as object), resource: "feeds" }),
        }],
      },
      clone,
    );
  }

  it("reads storage once a clone covers only the resource a plugin sends the query to", async () => {
    const { client, query } = setupRedirect(false, async () => ({
      ok: true,
      result: { ...cloned.result, data: { feeds: [{ id: "f1", title: "stored" }] } },
    }));
    const signal = client.table("notes").signal({});
    const { errors } = watch(signal);
    await advance(0);
    expect(query).toHaveBeenCalledTimes(1);
    await client.sync.clone({ clientId: "test-client", tables: ["feeds"] });
    await advance(REFRESH_WINDOW_MS);

    expect(signal.loading).toBe(false);
    expect(signal.get()).toMatchObject([{ id: "f1", title: "stored" }]);
    expect(errors).toEqual([]);
    await advance(65_000);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting when a plugin sends the query to a resource only the server has", async () => {
    const { client, query } = setupRedirect(true, async () => cloned);
    watch(client.table("notes").signal({}));
    await advance(0);
    await client.sync.clone({ clientId: "test-client", tables: ["notes"] });

    await advance(4_999);
    expect(query).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(query).toHaveBeenCalledTimes(2);
  });

  /**
   * A client whose plugin sends every query to the resource and title in
   * `target`, which the test changes while the read waits. A clone of "feeds"
   * then stores two titles, and refreshes no signal of "notes" by itself.
   */
  function setupChangingHook() {
    const target = { resource: "feeds", title: "first" };
    const beforeQuery = vi.fn(async (_ctx: unknown, q: unknown) => ({
      ...(q as object),
      resource: target.resource,
      filters: { title: target.title },
    }));
    const [resource] = schema.resources;
    const { client, query } = setup(
      [refusal(5_000)],
      {},
      {
        schema: {
          ...schema,
          resources: [
            resource,
            { ...resource, name: "feeds" },
            { ...resource, name: "archive", isRemoteOnly: true },
          ],
        },
        storage: new MemoryStorageAdapter(["notes", "feeds", "archive"]),
        plugins: [{ name: "changing", runsOn: ["client"], beforeQuery }],
      },
      async () => ({
        ok: true,
        result: {
          ...cloned.result,
          data: { feeds: [{ id: "f1", title: "first" }, { id: "f2", title: "second" }] },
        },
      }),
    );
    const cloneFeeds = () => client.sync.clone({ clientId: "test-client", tables: ["feeds"] });
    return { client, query, target, beforeQuery, cloneFeeds };
  }

  it.each([
    ["other rows", { title: "second" }],
    ["a resource only the server has", { resource: "archive" }],
  ])("finishes a refused read from storage as it was sent when a hook now asks for %s", async (_name, change) => {
    const { client, query, target, beforeQuery, cloneFeeds } = setupChangingHook();
    const signal = client.table("notes").signal({});
    const { errors, values } = watch(signal);
    await advance(500);
    expect(query).toHaveBeenCalledTimes(1);
    Object.assign(target, change);
    await cloneFeeds();
    await advance(REFRESH_WINDOW_MS);

    expect(values).toMatchObject([[{ id: "f1", title: "first" }]]);
    expect(beforeQuery).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(signal.loading).toBe(false);
    expect(errors).toEqual([]);
  });

  it("does not finish a read from storage once its signal is disposed during the switch to it", async () => {
    const { client, query, beforeQuery, cloneFeeds } = setupChangingHook();
    const signal = client.table("notes").signal({});
    const { errors, values } = watch(signal);
    await advance(500);
    client.subscribe(() => signal.dispose(), { type: "sync_applied" });
    await cloneFeeds();
    await advance(65_000);

    expect(values).toEqual([]);
    expect(errors).toEqual([]);
    expect(beforeQuery).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["resourceCountsSignal", (client: any) => {
      const title = { $in: ["first"] };
      watch(client.resourceCountsSignal({
        resources: ["notes"], queriesByResource: { notes: { filters: { title } } },
      }));
      return () => { title.$in = ["second"]; };
    }],
    ["recordsByIdsSignal", (client: any) => {
      const ids = ["notes:1"];
      watch(client.recordsByIdsSignal({ ids }));
      return () => { ids[0] = "notes:2"; };
    }],
  ])("asks for the input %s was created with after a context switch", async (_name, create) => {
    const { client, query } = setup([]);
    const changeInput = create(client);
    await advance(0);
    changeInput();
    await client.switchContext({ clientId: "other-client" });
    await advance(REFRESH_WINDOW_MS);

    const sent = (query.mock.calls as unknown[][]).map(([payload]) => (payload as any).filters);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("finishes a read with the query it sent when the caller changes it during the wait", async () => {
    const storage = new MemoryStorageAdapter(["notes"]);
    await storage.setHydrationState("notes", "hydrating");
    for (const title of ["first", "second"]) {
      await storage.upsertRecord("notes", { id: `local-${title}`, title });
    }
    const afterQuery = vi.fn((_context: unknown, _query: unknown, result: unknown) => result);
    const { client } = setup([refusal(1_000)], {}, {
      storage,
      plugins: [{ name: "observer", runsOn: ["client"], afterQuery }] as any,
    });
    const filters = { title: { $in: ["first"] } };
    const read = client.query({ ...notes, filters });
    await advance(500);
    filters.title.$in = ["second"];
    await advance(500);

    const ids = ((await read) as { data: { id: string }[] }).data.map(({ id }) => id);
    expect(ids).toEqual(["n1", "local-first"]);
    expect(afterQuery.mock.calls[0][1]).toMatchObject({ filters: { title: { $in: ["first"] } } });
  });

  it("copies a date from another realm", () => {
    const foreign: Date = runInNewContext("new Date(1000)");
    expect(foreign).not.toBeInstanceOf(Date);
    const copy = snapshotReadPayload({ filters: { at: foreign } });
    foreign.setTime(2_000);
    expect(copy.filters.at.getTime()).toBe(1_000);
  });

  describe("retry policy", () => {
    /** A read that is refused once and then records when it was sent again. */
    function read(retry: ReturnType<typeof createReadRetry>, answer: unknown, signal?: unknown) {
      const sentAt: number[] = [];
      const start = performance.now();
      const answers = [answer];
      const done = retry(async () => {
        sentAt.push(performance.now() - start);
        return answers.shift() ?? page();
      }, [signal]);
      return { sentAt, done };
    }

    it("drops a cancelled read's wake-up time for reads already waiting", async () => {
      const retry = createReadRetry(undefined);
      const controller = new AbortController();
      const cancelled = read(retry, refusal(60_000), controller.signal);
      const rejected = expect(cancelled.done).rejects.toMatchObject({ code: "DFQL_ABORTED" });
      const waiting = read(retry, refusal(1_000));
      await advance(500);
      controller.abort();
      await rejected;
      await advance(500);
      expect(waiting.sentAt).toEqual([0, 1_000]);
      expect(cancelled.sentAt).toEqual([0]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps a computed backoff within maxDelayMs, jitter included", async () => {
      vi.mocked(Math.random).mockReturnValue(0.9);
      const retry = createReadRetry({ baseDelayMs: 1_000, maxDelayMs: 1_000 });
      const { sentAt } = read(retry, refusal());
      await advance(1_000);
      expect(sentAt).toEqual([0, 1_000]);
    });

    it.each([
      ["another computed backoff", undefined],
      ["a longer Retry-After", 60_000],
    ])("keeps a computed backoff within its own maxDelayMs next to %s", async (_name, wait) => {
      const retry = createReadRetry({ baseDelayMs: 1_000, maxDelayMs: 1_000, jitterMs: 0 });
      const first = read(retry, refusal());
      await advance(100);
      const second = read(retry, refusal(wait));
      await advance(900);
      expect(first.sentAt).toEqual([0, 1_000]);
      await advance((wait ?? 1_000) - 901);
      expect(second.sentAt).toEqual([0]);
      await advance(1);
      expect(second.sentAt).toEqual([0, wait ?? 1_000]);
    });

    it("cancels the wait for an abort signal from another realm", async () => {
      // Works like an AbortSignal but is not an instance of this realm's class.
      const foreign = Object.assign(new EventTarget(), { aborted: false });
      const { sentAt, done } = read(createReadRetry(undefined), refusal(1_000), foreign);
      const cancelled = expect(done).rejects.toMatchObject({ code: "DFQL_ABORTED" });
      await advance(500);
      foreign.aborted = true;
      foreign.dispatchEvent(new Event("abort"));
      await cancelled;
      await advance(65_000);
      expect(sentAt).toEqual([0]);
    });

    it.each([
      ["code", { error: { details: { retryAfterMs: 5_000 } }, result: { error: { code: "RATE_LIMITED" } } }],
      ["wait", { error: { code: "RATE_LIMITED" }, result: { error: { details: { retryAfterMs: 5_000 } } } }],
    ])("honours a clone refusal whose %s is only in the nested error", async (_field, answer) => {
      const send = vi.fn(async (): Promise<unknown> => page()).mockResolvedValueOnce(answer);
      const cloning = retryRateLimitedClone(send, undefined);
      await advance(4_999);
      expect(send).toHaveBeenCalledTimes(1);
      await advance(1);
      await cloning;
      expect(send).toHaveBeenCalledTimes(2);
    });
  });
});

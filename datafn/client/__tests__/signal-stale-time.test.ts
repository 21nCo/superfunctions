/**
 * `cache.staleTimeMs`: a reader that returns to a live query while its last
 * read is still fresh gets the cached result without a request, unless a
 * local write may have changed it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatafnClient, type DatafnBridgeEventEnvelope, type DatafnClientConfig } from "../src/client.js";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
import { EventBus } from "../src/events/bus.js";
import { DefaultHttpTransport } from "../src/transport/http.js";

const label = [{ name: "label", type: "string" as const, required: false }];
const schema = {
  resources: ["note", "tag", "folder", "other"].map((name) => ({ name, version: 1, fields: label })),
  relations: [
    { from: "note", to: "tag", type: "many-many" as const, relation: "tags", inverse: "notes" },
    { from: "folder", to: "tag", type: "one-many" as const, relation: "tags", inverse: "folder" },
  ],
};
const clients: Array<{ destroy(): Promise<void> }> = [];
let queried: string[] = [];
let failReads = false;
let failWrites = false;

beforeEach(() => {
  vi.useFakeTimers();
  queried = [];
  failReads = false;
  failWrites = false;
  const transport = DefaultHttpTransport.prototype;
  vi.spyOn(transport, "query").mockImplementation(async (q: any) => {
    queried.push(q.resource);
    if (failReads) throw Object.assign(new Error("offline"), { code: "NETWORK" });
    return { ok: true, result: { data: [{ id: "note:a", label: "a" }], nextCursor: null } } as any;
  });
  vi.spyOn(transport, "mutation").mockImplementation(async (m: any) => {
    if (failWrites) throw Object.assign(new Error("reply lost"), { code: "NETWORK" });
    return { ok: true, result: { ok: true, mutationId: m.mutationId, affectedIds: [], errors: [] } } as any;
  });
  vi.spyOn(transport, "seed").mockResolvedValue({ ok: true, result: { ok: true } } as any);
  vi.spyOn(transport, "push").mockResolvedValue({ ok: true, result: { ok: true, applied: [] } } as any);
  vi.spyOn(transport, "transact").mockResolvedValue({ ok: true, result: { ok: true, results: [] } } as any);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) await client.destroy();
  vi.restoreAllMocks();
});

function createClient(config: Partial<DatafnClientConfig<any>> = {}): any {
  const client = createDatafnClient({
    schema,
    sync: { remote: "http://example.com" },
    clientId: "test-client",
    ...config,
  } as any);
  clients.push(client as any);
  return client;
}

const settle = () => vi.advanceTimersByTimeAsync(100);
const insert = (extra: object = {}) => ({ operation: "insert", id: "x:1", record: { label: "x" }, ...extra });

/** Subscribes, reads once and leaves; the count of requests starts at 0. */
async function visit(signal: any): Promise<void> {
  const leave = signal.subscribe(() => {});
  await settle();
  leave();
  queried.length = 0;
}

/** Returns to the signal and reports what was delivered and requested. */
async function comeBack(signal: any) {
  const values: unknown[] = [];
  const leave = signal.subscribe((value: unknown) => values.push(value));
  await settle();
  leave();
  return { values, requests: queried.splice(0).length };
}

const fresh = { cache: { staleTimeMs: 30_000 } };

function holdNextRead(): () => void {
  let answer!: () => void;
  vi.mocked(DefaultHttpTransport.prototype.query).mockImplementationOnce(
    () => new Promise((resolve) => {
      answer = () => resolve({ ok: true, result: { data: [], nextCursor: null } } as any);
    }),
  );
  return () => answer();
}

describe("cache.staleTimeMs", () => {
  it("serves the cached result while fresh and re-reads once it is stale", async () => {
    const list = createClient().table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await comeBack(list)).toEqual({ values: [[{ id: "note:a", label: "a" }]], requests: 0 });

    // A visit without a request does not make the result any fresher.
    await vi.advanceTimersByTimeAsync(21_000);
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("re-reads on every return without the option", async () => {
    const list = createClient().table("note").signal({ sort: ["label"] });
    await visit(list);
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("takes the client's default, which a signal can override", async () => {
    const client = createClient({ signals: { staleTimeMs: 30_000 } });
    const byDefault = client.table("note").signal({ sort: ["label"] });
    const always = client.table("note").signal({ limit: 5 }, { cache: { staleTimeMs: 0 } });
    await visit(byDefault);
    await visit(always);
    expect((await comeBack(byDefault)).requests).toBe(0);
    expect((await comeBack(always)).requests).toBe(1);
  });

  it("keeps the client's default when a later lookup leaves the option undefined", async () => {
    const client = createClient({ signals: { staleTimeMs: 30_000 } });
    const lookUp = (staleTimeMs?: number) =>
      client.table("note").signal({ sort: ["label"] }, { cache: { staleTimeMs } });
    await visit(lookUp());
    expect((await comeBack(lookUp())).requests).toBe(0);
    expect((await comeBack(lookUp(0))).requests).toBe(1);
  });

  it.each([
    ["per-signal option", {}, fresh, 1],
    ["client default", { signals: { staleTimeMs: 30_000 } }, undefined, 1],
    ["disabled option", { signals: { staleTimeMs: 30_000 } }, { cache: { staleTimeMs: 0 } }, 0],
    ["no option", {}, undefined, 0],
  ] as const)("honors the %s for a relation signal", async (_name, config, options, requests) => {
    const relation = createClient(config).table("note").relation("tags");
    const list = relation.signal("note:a", {}, options);
    await visit(list);
    expect((await comeBack(list)).requests).toBe(0);
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await comeBack(list)).requests).toBe(requests);
  });

  it.each([
    ["resourceCountsSignal", { resources: ["note"] }],
    ["relationCountsSignal", { resource: "note", relation: "tags", ids: ["note:a"] }],
    ["recordsByIdsSignal", { ids: ["note:a"] }],
  ] as const)("applies freshness to %s and its existing handle", async (method, input) => {
    const client = createClient({ signals: { staleTimeMs: 30_000 } });
    const batch = client[method](input);
    await visit(batch);
    expect((await comeBack(batch)).requests).toBe(0);
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await comeBack(batch)).requests).toBe(1);
    expect((await comeBack(batch)).requests).toBe(0);
    await client.table("other").mutate(insert());
    expect((await comeBack(batch)).requests).toBe(1);
    expect(client[method](input, { cache: { staleTimeMs: 0 } })).toBe(batch);
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await comeBack(batch)).requests).toBe(0);
  });

  it("applies the client default when an evicted batch wraps cached source queries again", async () => {
    const client = createClient({ signals: { staleTimeMs: 30_000 } });
    const lookup = () => client.resourceCountsSignal({ resources: ["note"] });
    const original = lookup();
    await visit(original);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const recreated = lookup();
    expect(recreated).not.toBe(original);
    expect((await comeBack(recreated)).requests).toBe(1);
  });

  it("reuses one relation read when a write already scheduled a refresh", async () => {
    const client = createClient();
    const list = client.table("note").relation("tags").signal("note:a", {}, fresh);
    await visit(list);
    await client.table("tag").mutate(insert());
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("re-reads after a failed refresh", async () => {
    const list = createClient().table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    failReads = true;
    await (list as any).raw.refresh();
    failReads = false;
    queried.length = 0;
    expect((await comeBack(list)).requests).toBe(1);
    expect((await comeBack(list)).requests).toBe(0);
  });

  it("re-reads in a new context", async () => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.switchContext({ clientId: "test-client-2" });
    await settle();
    expect(queried).toEqual(["note"]);
  });
});

describe("local writes while no one subscribes", () => {
  const writes: Array<[string, (client: any) => Promise<unknown>]> = [
    ["a write to the resource", (c) => c.table("note").mutate(insert())],
    ["a write to a related resource the select does not name", (c) => c.table("tag").mutate(insert())],
    ["a write to an indirectly related resource", (c) => c.table("folder").mutate(insert())],
    // A server hook can make the query read any resource.
    ["a write to an unrelated resource", (c) => c.table("other").mutate(insert())],
    ["a silent write", (c) => c.table("note").mutate(insert({ silent: true }))],
    ["a transaction", (c) => c.transact({ steps: [{ mutation: { resource: "note", version: 1, ...insert() } }] })],
    ["sync.seed", (c) => c.sync.seed({})],
    ["sync.push", (c) => c.sync.push({ mutations: [] })],
    ["a failed sync.cloneUp", (c) => c.sync.cloneUp().catch(() => {})],
    [
      "a write whose reply was lost",
      (c) => {
        failWrites = true;
        return c.table("note").mutate(insert()).catch(() => {});
      },
    ],
  ];

  it.each(writes)("%s causes one re-read", async (_name, write) => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await write(client);
    await settle();
    expect(queried).toEqual([]);
    expect((await comeBack(list)).requests).toBe(1);
    // That read makes the result fresh again.
    expect((await comeBack(list)).requests).toBe(0);
  });

  it.each([
    ["only queries", [{ query: { resource: "note", version: 1 } }]],
    ["a bare query", [{ resource: "note", version: 1 }]],
    ["no steps", []],
  ])("a transaction with %s causes none", async (_name, steps) => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.transact({ steps });
    expect((await comeBack(list)).requests).toBe(0);
  });

  it("a write a plugin makes silent causes one", async () => {
    const plugin = {
      name: "silencer",
      runsOn: ["client"],
      beforeMutation: async (_ctx: unknown, mutation: object) => ({ ...mutation, silent: true }),
    };
    const client = createClient({ plugins: [plugin as any] });
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.table("note").mutate(insert());
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("a debounced write shows before it is published", async () => {
    const storage = new MemoryStorageAdapter();
    await storage.setHydrationState("note", "hydrating");
    await storage.setHydrationState("note", "ready");
    await storage.upsertRecord("note", { id: "note:a", label: "old" });
    const client = createClient({
      storage,
      sync: { remote: "http://example.com", offlinability: true } as any,
    });
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.table("note").mutate({
      operation: "merge",
      id: "note:a",
      record: { label: "new" },
      debounceKey: "note:a",
      debounceMs: 5000,
    });
    const { values } = await comeBack(list);
    expect(values.at(-1)).toMatchObject([{ id: "note:a", label: "new" }]);
  });

  it("a merge that may have created a record causes one after a subscribed reader leaves", async () => {
    const client = createClient();
    const list = client.table("note").signal({}, fresh);
    const leave = list.subscribe(() => {});
    await settle();
    queried.length = 0;
    // Without storage, nothing says whether the record is new.
    await client.table("note").mutate({ operation: "merge", id: "note:b", record: { label: "b" } });
    await settle();
    expect(queried).toEqual([]);
    leave();
    expect((await comeBack(list)).requests).toBe(1);
  });

  it.each(["sync_applied", "sync_failed"])("a background push (%s) causes one", async (type) => {
    const subscribed = vi.spyOn(EventBus.prototype, "subscribe");
    const list = createClient().table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    const bus = subscribed.mock.contexts[0] as EventBus;
    bus.emit({ type, timestampMs: 0, context: { phase: "push" } } as any);
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("a write that lands during a read still causes one", async () => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    const answer = holdNextRead();
    const reading = (list as any).raw.refresh();
    await settle();
    await client.table("tag").mutate(insert());
    answer();
    await reading;
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("a read during a pending write stays stale until the write settles", async () => {
    let finishMutation!: () => void;
    const holdAfterMutation = new Promise<void>((resolve) => { finishMutation = resolve; });
    const afterMutation = vi.fn(() => holdAfterMutation);
    const client = createClient({
      plugins: [{ name: "hold-after-save", runsOn: ["client"], afterMutation }] as any,
    });
    let commit!: () => void;
    vi.mocked(DefaultHttpTransport.prototype.mutation).mockImplementationOnce(
      () => new Promise((resolve) => {
        commit = () => resolve({ ok: true, result: { ok: true, affectedIds: [], errors: [] } } as any);
      }),
    );
    const write = client.table("note").mutate(insert({ silent: true }));
    try {
      await settle();
      const list = client.table("note").signal({}, fresh);
      await visit(list);
      commit();
      await settle();
      expect(afterMutation).toHaveBeenCalledOnce();
      expect((await comeBack(list)).requests).toBe(1);
    } finally {
      commit?.();
      finishMutation();
      await write;
    }
  });

  it("queues a return read when the read in flight predates a silent write", async () => {
    const client = createClient();
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    const answer = holdNextRead();
    const reading = (list as any).raw.refresh();
    await settle();
    await client.table("tag").mutate(insert({ silent: true }));
    const leave = list.subscribe(() => {});
    await settle();
    expect(queried).toEqual([]);
    answer();
    await reading;
    await settle();
    expect(queried).toEqual(["note"]);
    leave();
  });

  it("clear() makes a cached result stale", async () => {
    const client = createClient({ storage: new MemoryStorageAdapter() });
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.clear();
    const refresh = vi.spyOn((list as any).raw, "refresh");
    await comeBack(list);
    expect(refresh).toHaveBeenCalledTimes(1);
    await comeBack(list);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("sync write boundaries", () => {
  it.each(["clone", "cloneNow", "push"] as const)("invalidates freshness before the %s hook finishes", async (operationName) => {
    const storage = new MemoryStorageAdapter();
    const phase = operationName === "cloneNow" ? "clone" : operationName;
    let finishHook!: () => void;
    const hookWait = new Promise<void>((resolve) => { finishHook = resolve; });
    const afterSync = vi.fn((_ctx: unknown, syncPhase: string) => syncPhase === phase ? hookWait : undefined);
    const client = createClient({
      storage,
      schema: {
        ...schema,
        resources: schema.resources.map((resource) => ({
          ...resource,
          isRemoteOnly: resource.name === "note",
        })),
      },
      sync: { remote: "http://example.com", offlinability: operationName !== "clone", pushInterval: 1_000 },
      plugins: [{ name: "hold-sync", runsOn: ["client"], afterSync }],
    });
    const transport = DefaultHttpTransport.prototype;
    vi.spyOn(transport, "clone").mockResolvedValue({
      ok: true,
      result: { ok: true, data: { other: [{ id: "other:a", label: "new" }] }, cursors: { other: "1" } },
    });

    if (phase === "push") await client.sync.start();
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    let operation: Promise<unknown> | undefined;
    try {
      if (phase === "push") {
        await storage.changelogAppend({
          clientId: "test-client",
          mutationId: "test-outbox-mutation",
          timestampMs: Date.now(),
          mutation: { resource: "other", version: 1, ...insert() },
        });
        await vi.advanceTimersByTimeAsync(1_000);
      } else {
        operation = operationName === "cloneNow" ? client.sync.cloneNow() : client.sync.clone({});
        await settle();
      }
      expect(afterSync.mock.calls.some(([, syncPhase]) => syncPhase === phase)).toBe(true);
      if (phase === "clone") {
        expect(await storage.getRecord("other", "other:a")).toMatchObject({ label: "new" });
      }
      expect((await comeBack(list)).requests).toBe(1);
    } finally {
      finishHook();
      await operation;
      await settle();
    }
  });

  it.each(["pullNow", "start", "background pull"] as const)("invalidates a cached local read after native %s", async (operation) => {
    const storage = Object.assign(new MemoryStorageAdapter(), { __datafnNativeBacked: true as const });
    await storage.setHydrationState("note", "hydrating");
    await storage.setHydrationState("note", "ready");
    await storage.upsertRecord("note", { id: "note:a", label: "before" });
    const write = () => storage.upsertRecord("note", { id: "note:a", label: "after" });
    let onNativeEvent: ((event: DatafnBridgeEventEnvelope) => void) | undefined;
    const unsubscribe = vi.fn();
    const remote = Object.assign(new DefaultHttpTransport("http://example.com"), { __datafnNativeBacked: true as const });
    const client = createClient({
      storage,
      sync: {
        owner: "native",
        mode: "sync",
        offlinability: true,
        remoteAdapter: remote,
        native: {
          remoteMode: "datafn-server",
          expectedSchemaHash: "test-schema",
          syncController: {
            __datafnNativeBacked: true,
            handshake: async () => ({
              ok: true,
              result: {
                bridgeVersion: 1,
                schemaHash: "test-schema",
                namespace: "default",
                storageBackend: "coredata",
                syncOwner: "native",
                remoteMode: "datafn-server",
                indexedDbDisabled: true,
                capabilities: ["storage", "remote", "sync", "events", "health"],
              },
            }),
            pullNow: write,
            start: write,
            stop: async () => {},
            cloneNow: async () => {},
            reconcileNow: async () => {},
            schedulePush: async () => {},
            onEvent: (handler) => {
              onNativeEvent = handler;
              return unsubscribe;
            },
          },
        },
      },
    });
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    expect(list.get()).toEqual([{ id: "note:a", label: "before" }]);
    if (operation === "background pull") {
      await write();
      onNativeEvent?.({
        protocol: "datafn-bridge/v1",
        event: "sync.status",
        payload: { state: "running", action: "pullNow", backend: "datafn-server", resources: ["note"] },
      });
    } else {
      await client.sync[operation]();
    }
    await comeBack(list);
    expect(list.get()).toEqual([{ id: "note:a", label: "after" }]);
    await client.destroy();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("pulling into storage", () => {
  it.each([
    ["an empty per-table pull", { records: { note: [], other: [] }, deleted: {}, cursors: { note: "1" } }, 0],
    ["a per-table deletion", { records: {}, deleted: { other: ["other:a"] }, cursors: { other: "1" } }, 1],
    ["a global-cursor change", { changes: [
      { serverSeq: 1, resource: "other", id: "other:a", op: "upsert", record: { id: "other:a", label: "new" } },
    ], nextCursor: "1" }, 1],
  ])("handles %s", async (_name, result, requests) => {
    const client = createClient({ storage: new MemoryStorageAdapter() });
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    vi.spyOn(DefaultHttpTransport.prototype, "pull").mockResolvedValue({
      ok: true,
      result: { ok: true, ...result },
    });
    await client.sync.pull({});
    expect((await comeBack(list)).requests).toBe(requests);
    expect((await comeBack(list)).requests).toBe(0);
  });

  it.each([
    ["a join-only change", {
      records: { note: [], tag: [] },
      joins: { join_note_tags_tag: { upsert: [], delete: [{ from: "note:a", to: "tag:a" }] } },
    }],
    ["a change to the target record", {
      records: { note: [], tag: [{ id: "tag:a", label: "new" }] },
    }],
  ] as const)("refreshes an open relation after %s", async (_name, result) => {
    const client = createClient({ storage: new MemoryStorageAdapter() });
    const list = client.table("note").relation("tags").signal("note:a");
    const leave = list.subscribe(() => {});
    await settle();
    queried.length = 0;
    const response = { ...result, deleted: {}, cursors: { tag: "1" }, ok: true } as const;
    vi.spyOn(DefaultHttpTransport.prototype, "pull").mockResolvedValue({ ok: true, result: response });
    await client.sync.pull({});
    await settle();
    leave();
    expect(queried).toEqual(["note"]);
  });

  it.each([
    ["relation filter", { filters: { "tags.label": "new" } }, "pull"],
    ["bare relation projection", { select: ["label", "tags"] }, "pullNow"],
  ] as const)("refreshes an open %s when only its related table changes", async (_name, query, operation) => {
    const client = createClient({
      storage: new MemoryStorageAdapter(),
      sync: { remote: "http://example.com", offlinability: true },
    });
    const list = client.table("folder").signal(query);
    const leave = list.subscribe(() => {});
    await settle();
    queried.length = 0;
    vi.spyOn(DefaultHttpTransport.prototype, "pull").mockResolvedValue({
      ok: true,
      result: { ok: true, records: { folder: [], tag: [{ id: "tag:a", label: "new" }] }, deleted: {}, cursors: { tag: "1" } },
    });
    await client.sync[operation]({});
    await settle();
    leave();
    expect(queried).toEqual(["folder"]);
  });

  it("invalidates a result after an applied page followed by a failed pull", async () => {
    const storage = new MemoryStorageAdapter();
    await storage.setCursor("other", "0");
    const client = createClient({ storage, sync: { remote: "http://example.com", offlinability: true } });
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    const pull = vi.spyOn(DefaultHttpTransport.prototype, "pull").mockResolvedValueOnce({
      ok: true,
      result: {
        ok: true,
        records: { other: [{ id: "other:a", label: "new" }] },
        deleted: {},
        cursors: { other: "1" },
        hasMore: true,
      },
    }).mockRejectedValueOnce(new Error("next page failed"));
    await client.sync.pullNow();
    expect(pull).toHaveBeenCalledTimes(2);
    expect(await storage.getRecord("other", "other:a")).toMatchObject({ label: "new" });
    expect((await comeBack(list)).requests).toBe(1);
  });
});

describe("staleTimeMs above idleTtlMs", () => {
  it("warns for a table signal even after an unsupported KV signal", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = createClient({ signals: { staleTimeMs: 2_000 } });
    const cache = { idleTtlMs: 1_000 };
    client.kv.signal("example-key", { cache });
    expect(warn).not.toHaveBeenCalled();
    client.table("note").signal({}, { cache });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("staleTimeMs"));
  });

  it.each([
    ["is reported once per client", { staleTimeMs: 2000, idleTtlMs: 1000 }, "test", 1],
    ["is not reported for a signal kept alive", { staleTimeMs: 2000, idleTtlMs: 1000, keepAlive: true }, "test", 0],
    ["is not reported when equal", { staleTimeMs: 1000, idleTtlMs: 1000 }, "test", 0],
    ["is not reported in production", { staleTimeMs: 2000, idleTtlMs: 1000 }, "production", 0],
  ])("%s", (_name, cache, mode, warnings) => {
    vi.stubEnv("NODE_ENV", mode);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = createClient();
    client.table("note").signal({ limit: 1 }, { cache });
    client.table("note").signal({ limit: 2 }, { cache });
    vi.unstubAllEnvs();
    expect(warn.mock.calls.filter(([text]) => String(text).includes("staleTimeMs"))).toHaveLength(warnings);
  });
});

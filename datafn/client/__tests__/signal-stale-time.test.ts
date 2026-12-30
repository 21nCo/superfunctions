/**
 * `cache.staleTimeMs`: a reader that returns to a live query while its last
 * read is still fresh gets the cached result without a request, unless a
 * local write may have changed it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getJoinStoreKey } from "@datafn/core";
import { createDatafnClient, type DatafnClientConfig, type DatafnNativeSyncController } from "../src/client.js";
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
/** `note` is always read from the server, so its reads can be counted next to a local copy. */
const remoteNoteSchema = {
  ...schema,
  resources: schema.resources.map((resource) => ({ ...resource, isRemoteOnly: resource.name === "note" })),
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
  vi.spyOn(transport, "publicLinks").mockResolvedValue({ ok: true, result: {} } as any);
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
    ["per-signal option", {}, fresh, 0, 1],
    ["client default", { signals: { staleTimeMs: 30_000 } }, undefined, 0, 1],
    ["disabled option", { signals: { staleTimeMs: 30_000 } }, { cache: { staleTimeMs: 0 } }, 1, 1],
    ["no option", {}, undefined, 1, 1],
  ] as const)("honors the %s for a relation signal", async (_name, config, options, firstReturnRequests, expiredReturnRequests) => {
    const relation = createClient(config).table("note").relation("tags");
    const list = relation.signal("note:a", {}, options);
    await visit(list);
    expect((await comeBack(list)).requests).toBe(firstReturnRequests);
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await comeBack(list)).requests).toBe(expiredReturnRequests);
  });

  describe.each([
    ["with no stale time", undefined, 1],
    ["with a stale time", fresh, 0],
  ] as const)("a relation query looked up in two ways %s", (_name, options, requests) => {
    const viaTable = (client: any) => client.table("note").signal({ relation: "tags", id: "note:a" }, options);
    const viaRelation = (client: any) => client.table("note").relation("tags").signal("note:a", {}, options);

    it.each([
      ["the table first", viaTable, viaRelation],
      ["the relation first", viaRelation, viaTable],
    ])("returns alike with %s", async (_order, first, second) => {
      const client = createClient();
      const list = first(client);
      await visit(list);
      expect(second(client)).toBe(list);
      expect((await comeBack(list)).requests).toBe(requests);
    });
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

  it.each([
    // The return's read and the refresh the write scheduled.
    ["keeps both reads with no stale time", undefined, 2],
    ["needs one read with a stale time", fresh, 1],
  ])("a return right after a write %s", async (_name, options, requests) => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, options);
    await visit(list);
    await client.table("note").mutate(insert());
    expect((await comeBack(list)).requests).toBe(requests);
  });

  it("reuses one relation read when a write already scheduled a refresh", async () => {
    const client = createClient();
    const list = client.table("note").relation("tags").signal("note:a", {}, fresh);
    await visit(list);
    await client.table("tag").mutate(insert());
    expect((await comeBack(list)).requests).toBe(1);
  });

  it("needs one read when a second write lands after the first refresh was skipped", async () => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.table("note").mutate(insert());
    // The refresh of the first write comes due while no one reads.
    await settle();
    await client.table("note").mutate(insert({ id: "x:2" }));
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
    ["publicLinks.create", (c) => c.publicLinks.create({ resource: "note", scope: "resource", level: "viewer" })],
    ["publicLinks.revoke", (c) => c.publicLinks.revoke({ id: "test-link" })],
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
    ["a silent write", (c: any) => c.mutate({ resource: "note", version: 1, ...insert({ silent: true }) })],
    ["a transaction", (c: any) => c.transact({ steps: [{ mutation: { resource: "note", version: 1, ...insert() } }] })],
    ["clear()", (c: any) => c.clear()],
    ["importData()", (c: any) => c.importData({
      version: 1,
      exportedAt: "2027-01-10T00:00:00.000Z",
      schema: [{ name: "other", version: 1 }],
      resources: { other: [{ id: "other:a", label: "a" }] },
    })],
    ["discarding held edits", (c: any) => c.sync.resolveHeldEdits("discard")],
  ])("%s counts from the moment it is called", async (_name, write) => {
    const client = createClient({
      schema: remoteNoteSchema,
      storage: new MemoryStorageAdapter(),
      sync: { remote: "http://example.com", offlinability: true },
    });
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    const writing = write(client);
    expect((await comeBack(list)).requests).toBe(1);
    await writing;
  });

  it("a key-value merge counts while it still reads the old value", async () => {
    const storage = new MemoryStorageAdapter();
    const client = createClient({
      schema: remoteNoteSchema, storage, sync: { remote: "http://example.com", offlinability: true },
    });
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    let answer!: () => void;
    const reading = vi.spyOn(storage, "getRecord").mockReturnValueOnce(
      new Promise((resolve) => { answer = () => resolve(null); }));
    const merging = client.kv.merge("example-key", { a: 1 });
    try {
      await settle();
      expect(reading).toHaveBeenCalledOnce();
      expect((await comeBack(list)).requests).toBe(1);
    } finally {
      answer();
      await merging;
    }
  });

  it("a transaction that fails before it is sent leaves no write running", async () => {
    const provider = {
      keyRef: "test-key",
      encrypt: async () => { throw new Error("no key"); },
      decrypt: async () => new Uint8Array(),
    };
    const client = createClient({
      e2ee: {
        enabled: true,
        provider,
        plaintextFields: ({ resource }: { resource: string }) => resource === "note" ? ["label"] : [],
      } as any,
    });
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    const steps = [{ mutation: { resource: "other", version: 1, ...insert() } }];
    await expect(client.transact({ steps })).rejects.toThrow();
    expect(vi.mocked(DefaultHttpTransport.prototype.transact)).not.toHaveBeenCalled();
    expect((await comeBack(list)).requests).toBe(1);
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

  it("a write still running through a switch in the same namespace causes one once it settles", async () => {
    const client = createClient();
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    let commit!: () => void;
    vi.mocked(DefaultHttpTransport.prototype.mutation).mockImplementationOnce(
      () => new Promise((resolve) => {
        commit = () => resolve({ ok: true, result: { ok: true, affectedIds: [], errors: [] } } as any);
      }),
    );
    const write = client.table("note").mutate(insert()).catch(() => {});
    await settle();
    const switching = client.switchContext({ clientId: "test-client-2" });
    await settle();
    // The new context has read, before the write is stored.
    expect(queried.splice(0)).toEqual(["note"]);
    expect((await comeBack(list)).requests).toBe(1);

    commit();
    await Promise.all([write, switching]);
    expect((await comeBack(list)).requests).toBe(1);
    expect((await comeBack(list)).requests).toBe(0);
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

  it("re-reads after clear deletes the rows while the cursor write is pending", async () => {
    const storage = new MemoryStorageAdapter();
    await storage.upsertRecord("note", { id: "note:a", label: "before" });
    await storage.setHydrationState("note", "hydrating");
    await storage.setHydrationState("note", "ready");
    const client = createClient({ storage, sync: { remote: "http://example.com", offlinability: true } });
    const list = client.table("note").signal({}, fresh);
    await visit(list);
    expect(list.get()).toEqual([{ id: "note:a", label: "before" }]);

    let finishCursor!: () => void;
    const cursorPending = new Promise<void>((resolve) => { finishCursor = resolve; });
    const setCursor = vi.spyOn(storage, "setCursor").mockReturnValueOnce(cursorPending);
    const clearing = client.clear();
    try {
      await settle();
      expect(setCursor).toHaveBeenCalledTimes(1);
      expect(await storage.listRecords("note")).toEqual([]);
      vi.mocked(DefaultHttpTransport.prototype.query).mockResolvedValueOnce({
        ok: true,
        result: { data: [], nextCursor: null },
      });
      await comeBack(list);
      expect(list.get()).toEqual([]);
    } finally {
      finishCursor();
      await clearing;
    }
  });
});

function createNativeClient(schedulePush: () => Promise<void>): any {
  const noOp = async () => {};
  const syncController: DatafnNativeSyncController = {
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
    start: noOp,
    stop: noOp,
    pullNow: noOp,
    cloneNow: noOp,
    reconcileNow: noOp,
    schedulePush,
    onEvent: () => () => {},
  };
  return createClient({
    schema: remoteNoteSchema,
    storage: Object.assign(new MemoryStorageAdapter(), { __datafnNativeBacked: true }),
    sync: {
      owner: "native",
      mode: "sync",
      offlinability: true,
      remoteAdapter: Object.assign(new DefaultHttpTransport("http://example.com"), { __datafnNativeBacked: true }),
      native: { syncController, remoteMode: "datafn-server", expectedSchemaHash: "test-schema" },
    },
  });
}

it("a native push counts from the moment it is called", async () => {
  const client = createNativeClient(async () => {});
  const list = client.table("note").signal({}, fresh);
  await visit(list);
  const sending = client.sync.schedulePush();
  expect((await comeBack(list)).requests).toBe(1);
  await sending;
});

it("re-reads through the native outbox drain when a queued push returns early", async () => {
  let finishDrain!: () => void;
  const drain = new Promise<void>((resolve) => { finishDrain = resolve; });
  const schedulePush = vi.fn(async () => {}).mockReturnValueOnce(drain);
  const client = createNativeClient(schedulePush);
  const list = client.table("note").signal({}, fresh);
  await visit(list);

  const sending = client.sync.schedulePush();
  try {
    await settle();
    await client.sync.schedulePush();
    expect(schedulePush).toHaveBeenCalledTimes(2);
    expect((await comeBack(list)).requests).toBe(1);
    expect((await comeBack(list)).requests).toBe(1);
  } finally {
    finishDrain();
    await sending;
  }
  expect((await comeBack(list)).requests).toBe(1);
  expect((await comeBack(list)).requests).toBe(0);
});

it("invalidates freshness before the outbox push hook finishes", async () => {
  const storage = new MemoryStorageAdapter();
  let finishHook!: () => void;
  const hookWait = new Promise<void>((resolve) => { finishHook = resolve; });
  const afterSync = vi.fn((_ctx: unknown, phase: string) => phase === "push" ? hookWait : undefined);
  const client = createClient({
    storage,
    schema: {
      ...schema,
      resources: schema.resources.map((resource) => ({
        ...resource,
        isRemoteOnly: resource.name === "note",
      })),
    },
    sync: { remote: "http://example.com", offlinability: true, pushInterval: 1_000 },
    plugins: [{ name: "hold-sync", runsOn: ["client"], afterSync }],
  });
  vi.spyOn(DefaultHttpTransport.prototype, "clone").mockResolvedValue({
    ok: true,
    result: { ok: true, data: { other: [{ id: "other:a", label: "new" }] }, cursors: { other: "1" } },
  });

  await client.sync.start();
  const list = client.table("note").signal({}, fresh);
  await visit(list);
  try {
    await storage.changelogAppend({
      clientId: "test-client",
      mutationId: "test-outbox-mutation",
      timestampMs: Date.now(),
      mutation: { resource: "other", version: 1, ...insert() },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(afterSync.mock.calls.some(([, phase]) => phase === "push")).toBe(true);
    expect((await comeBack(list)).requests).toBe(1);
  } finally {
    finishHook();
    await settle();
  }
});

it.each([
  ["once the rows are stored", false],
  ["while the repair reads the server, and once the rows are stored", true],
])("shows the server's row after a held edit is discarded to a reader who returns %s", async (_name, returnsEarly) => {
  const storage = new MemoryStorageAdapter();
  for (const { name } of schema.resources) {
    await storage.setHydrationState(name, "hydrating");
    await storage.setHydrationState(name, "ready");
  }
  await storage.upsertRecord("note", { id: "note:a", label: "a" });
  await storage.upsertRecord("tag", { id: "tag:a", label: "local" });
  const store = getJoinStoreKey("note", "tags", "tag");
  const edge = { from: "note:a", to: "tag:a" };
  await storage.upsertJoinRow(store, edge);
  await storage.changelogAppend({
    clientId: "test-client",
    mutationId: "test-held-edit",
    timestampMs: Date.now() - 13 * 60 * 60_000,
    mutation: { resource: "tag", version: 1, operation: "merge", id: "tag:a", record: { label: "local" } },
  });
  const rows: Record<string, unknown[]> = {
    note: [{ id: "note:a", label: "a" }], tag: [{ id: "tag:a", label: "server" }], folder: [],
  };
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const clone = vi.spyOn(DefaultHttpTransport.prototype, "clone").mockImplementation(async ({ tables: [table] }: any) => {
    await held;
    return {
      ok: true,
      result: { ok: true, completePage: true, data: { [table]: rows[table] }, joins: { [store]: [edge] }, cursors: { [table]: "1" }, next: {} },
    } as any;
  });
  // Keeps the repair from ending, and from announcing itself, after it has stored the server's rows.
  let finish!: () => void;
  const stored = new Promise<void>((resolve) => { finish = resolve; });
  const update = storage.changelogUpdate.bind(storage);
  vi.spyOn(storage, "changelogUpdate").mockImplementation(async (...args) => {
    await update(...args);
    if ((await storage.getRecord("tag", "tag:a"))?.label === "server") await stored;
  });
  const client = createClient({ storage, sync: { remote: "http://example.com", offlinability: true } });
  const list = client.table("note").relation("tags").signal("note:a", {}, fresh);
  try {
    await visit(list);
    expect(list.get()).toMatchObject([{ id: "tag:a", label: "local" }]);
    expect(await client.sync.resolveHeldEdits("discard")).toBe(1);
    await settle();
    expect(clone).toHaveBeenCalled();
    if (returnsEarly) await comeBack(list);
    answer();
    await settle();
    expect(await storage.getRecord("tag", "tag:a")).toMatchObject({ label: "server" });
    await comeBack(list);
    expect(list.get()).toMatchObject([{ id: "tag:a", label: "server" }]);
  } finally {
    answer();
    finish();
    await settle();
  }
});

it("refreshes a subscribed query after a pull with an empty record bucket", async () => {
  const storage = new MemoryStorageAdapter();
  await storage.setCursor("note", "1");
  await storage.setHydrationState("note", "hydrating");
  await storage.setHydrationState("note", "ready");
  await storage.upsertRecord("note", { id: "note:a", label: "before" });
  const client = createClient({ storage, sync: { remote: "http://example.com", offlinability: true } });
  const list = client.table("note").signal({});
  const leave = list.subscribe(() => {});
  try {
    await settle();
    expect(list.get()).toEqual([{ id: "note:a", label: "before" }]);

    // A second tab already applied the edit in shared storage.
    await storage.upsertRecord("note", { id: "note:a", label: "after" });
    const pull = vi.spyOn(DefaultHttpTransport.prototype, "pull").mockResolvedValue({
      ok: true,
      result: { ok: true, records: { note: [] }, deleted: {}, cursors: { note: "1" } },
    });
    await client.sync.pullNow();
    await settle();
    expect(pull).toHaveBeenCalledTimes(1);
    expect(list.get()).toEqual([{ id: "note:a", label: "after" }]);
  } finally {
    leave();
  }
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

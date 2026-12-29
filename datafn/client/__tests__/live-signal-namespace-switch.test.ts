/** What live queries give and deliver around a change of the client's namespace. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KV_RESOURCE_NAME, type DatafnSchema, type DatafnSignal } from "@datafn/core";
import {
  combineSignals,
  createDatafnClient,
  mapSignal,
  type DatafnClientConfig,
  type DatafnRemoteAdapter,
} from "../src/index.js";

const schema: DatafnSchema = {
  resources: [
    { name: "notes", version: 1, fields: [{ name: "title", type: "string", required: false }] },
    { name: "tags", version: 1, fields: [{ name: "label", type: "string", required: false }] },
  ],
  relations: [
    { from: "notes", to: "tags", type: "many-many", relation: "tags", inverse: "notes" },
  ],
};

const READ_FAILED = { ok: false, error: { code: "INTERNAL", message: "Test read failed", details: {} } };
const REFUSED = {
  ok: false,
  error: { code: "RATE_LIMITED", message: "Too many requests", details: { path: "$", retryAfterMs: 5_000 } },
};

/** A server holding `size` notes named after it. `hold()` keeps its answers back. */
function fakeServer(name: string, size: number) {
  const rows = Array.from({ length: size }, (_, index) => ({
    id: `notes:${index + 1}`,
    title: name,
    tags: Array.from({ length: size }, (_tag, tag) => ({ id: `tags:${tag + 1}` })),
  }));
  let released = Promise.resolve();
  const replies: unknown[] = [];
  const query = vi.fn(async (input: any) => {
    const reply = replies.shift();
    await released;
    if (reply) return reply;
    const ids = input.filters?.id?.$in;
    const data = input.resource === KV_RESOURCE_NAME
      ? [{ id: "kv:theme", value: name }]
      : rows.filter((row) => !ids || ids.includes(row.id));
    return {
      ok: true,
      result: { data, nextCursor: null, ...(input.count && { count: data.length }) },
    };
  });
  const unused = async () => ({ ok: true, result: {} });
  const adapter = {
    query, search: unused, mutation: async () => ({ ok: true, result: { ok: true } }),
    transact: unused, seed: unused, clone: unused, pull: unused, push: unused, reconcile: unused,
  } as unknown as DatafnRemoteAdapter;
  return {
    rows,
    query,
    sync: { mode: "sync" as const, remoteAdapter: adapter },
    replyWith: (...next: unknown[]) => replies.push(...next),
    hold() {
      let release!: () => void;
      released = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
  };
}
type FakeServer = ReturnType<typeof fakeServer>;
type Client = ReturnType<typeof createDatafnClient<DatafnSchema>>;

const advance = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
const clients: Client[] = [];

function setup(server: FakeServer, config: Partial<DatafnClientConfig<DatafnSchema>> = {}): Client {
  const client = createDatafnClient<DatafnSchema>({
    schema, clientId: "test-client", namespace: "first", sync: server.sync, ...config,
  });
  clients.push(client);
  return client;
}

/** Records what a reader is given, and the error and loading state it sees then. */
function read(signal: DatafnSignal<any>) {
  const values: unknown[] = [];
  const states: { loading: boolean; error?: string }[] = [];
  const close = signal.subscribe((value) => {
    values.push(value);
    states.push({ loading: signal.loading, error: signal.error?.message });
  });
  return { values, states, close };
}

type Kind = {
  open: (client: Client) => DatafnSignal<any>;
  value: (server: FakeServer) => unknown;
  /** What it gives once a first read has failed, when that is not undefined. */
  failed?: unknown;
};
const notes = (client: Client) => client.table("notes").signal({}) as DatafnSignal<any>;
const theme = (client: Client) => client.kv.signal("theme") as DatafnSignal<any>;
const kinds: Record<string, Kind> = {
  table: { open: notes, value: (server) => server.rows },
  KV: { open: theme, value: (server) => server.rows[0]!.title, failed: null },
  count: {
    open: (client) => client.resourceCountsSignal({ resources: ["notes"] }),
    value: (server) => ({ notes: server.rows.length }),
    failed: { notes: 0 },
  },
  "relation count": {
    open: (client) => client.relationCountsSignal({ resource: "notes", relation: "tags", ids: ["notes:1"] }),
    value: (server) => ({ "notes:1": server.rows.length }),
    failed: { "notes:1": 0 },
  },
  "records by id": {
    open: (client) => client.recordsByIdsSignal({ ids: ["notes:1"] }),
    value: (server) => ({ "notes:1": server.rows[0] }),
    failed: {},
  },
  relation: {
    open: (client) => client.table("tags").relation("notes").signal("tags:1") as DatafnSignal<any>,
    value: (server) => server.rows,
  },
  mapped: {
    open: (client) => mapSignal(notes(client), (rows: any[]) => rows.length),
    value: (server) => server.rows.length,
  },
  combined: {
    open: (client) => {
      const sources = [notes(client), theme(client)] as const;
      return combineSignals(sources, () => `${sources[1].get()}:${sources[0].get()?.length}`);
    },
    value: (server) => `${server.rows[0]!.title}:${server.rows.length}`,
  },
};
const eachKind = Object.entries(kinds).map(([name, kind]) => ({ name, ...kind }));

describe("live queries and the client's namespace", () => {
  let first: FakeServer;
  let second: FakeServer;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    first = fakeServer("first", 2);
    second = fakeServer("second", 1);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.destroy()));
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A signal of `kind` that has read the first namespace, with an open reader. */
  async function loaded(kind: Kind, config: Partial<DatafnClientConfig<DatafnSchema>> = {}) {
    const client = setup(first, config);
    const signal = kind.open(client);
    const reader = read(signal);
    await advance();
    expect(signal.get()).toEqual(kind.value(first));
    expect(reader.values.at(-1)).toEqual(kind.value(first));
    reader.values.length = 0;
    reader.states.length = 0;
    return { client, signal, reader };
  }

  it("reuses only reads from the current account within stale time", async () => {
    const { client, signal, reader } = await loaded(kinds.table!, {
      signals: { staleTimeMs: 30_000 },
    });
    reader.close();
    const release = second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });

    const reopened = read(signal);
    await advance();
    expect(signal.get()).toBeUndefined();
    expect(reopened.values).toEqual([]);
    expect(second.query).toHaveBeenCalledOnce();

    release();
    await advance();
    expect(reopened.values).toEqual([second.rows]);
    reopened.close();
    const returning = read(signal);
    await advance();
    expect(returning.values).toEqual([second.rows]);
    expect(second.query).toHaveBeenCalledOnce();
    returning.close();
  });

  describe.each(eachKind)("$name signal", (kind) => {
    it.each(["is slow", "waits for the rate limit"])(
      "gives undefined, then only values of the new namespace, when the first read %s",
      async (delay) => {
        const { client, signal, reader } = await loaded(kind);
        let release = () => {};
        if (delay === "is slow") release = second.hold();
        else second.replyWith(REFUSED, REFUSED);

        await client.switchContext({ namespace: "second", sync: second.sync });
        await advance(1_000);
        expect(signal.get()).toBeUndefined();
        expect(signal.loading).toBe(true);
        expect(reader.values).toEqual([undefined]);
        expect(reader.states).toEqual([{ loading: true, error: undefined }]);

        release();
        await advance(10_000);
        expect(signal.get()).toEqual(kind.value(second));
        expect(signal.loading).toBe(false);
        expect(new Set(reader.values.slice(1).map((value) => JSON.stringify(value))))
          .toEqual(new Set([JSON.stringify(kind.value(second))]));
      },
    );

    it("reports the error, and no value of the earlier namespace, when the first read fails", async () => {
      const { client, signal, reader } = await loaded(kind);
      const release = second.hold();
      second.replyWith(READ_FAILED, READ_FAILED);
      await client.switchContext({ namespace: "second", sync: second.sync });
      expect(signal.get()).toBeUndefined();
      await advance();
      expect(reader.values).toEqual([undefined]);

      release();
      await advance();
      expect(signal.get()).toEqual(kind.failed);
      expect(reader.values.at(-1)).toEqual(kind.failed);
      expect(reader.values).not.toContainEqual(kind.value(first));
      expect(signal.error?.message).toBe("Test read failed");
      expect(reader.states.at(-1)).toEqual({ loading: false, error: "Test read failed" });
    });

    it("gives no value of the earlier namespace to a view opened again", async () => {
      const { client, signal, reader } = await loaded(kind);
      reader.close();
      const release = second.hold();
      await client.switchContext({ namespace: "second", sync: second.sync });
      await advance(60_000);

      expect(signal.get()).toBeUndefined();
      const reopened = read(signal);
      expect(reopened.values.filter((value) => value !== undefined)).toEqual([]);
      release();
      await advance();
      expect(signal.get()).toEqual(kind.value(second));
      expect(reopened.values.at(-1)).toEqual(kind.value(second));
      expect(reopened.values).not.toContainEqual(kind.value(first));
      expect(reader.values).toEqual([]);
    });

    it("ignores an answer of the earlier namespace that arrives after the change", async () => {
      const client = setup(first);
      const release = first.hold();
      const signal = kind.open(client);
      const reader = read(signal);
      await client.switchContext({ namespace: "second", sync: second.sync });
      await advance();
      release();
      await advance();

      expect(signal.get()).toEqual(kind.value(second));
      expect(reader.values).not.toContainEqual(kind.value(first));
      expect(await client.table("notes").query({})).toMatchObject({ data: second.rows });
    });

    it("gives only values of the last namespace after two changes in a row", async () => {
      const { client, signal, reader } = await loaded(kind);
      const release = second.hold();
      const third = fakeServer("third", 3);
      await Promise.all([
        client.switchContext({ namespace: "second", sync: second.sync }),
        client.switchContext({ namespace: "third", sync: third.sync }),
      ]);
      await advance();
      release();
      await advance();

      expect(client.currentNamespace()).toBe("third");
      expect(signal.get()).toEqual(kind.value(third));
      expect(reader.values[0]).toBeUndefined();
      expect(reader.values).not.toContainEqual(kind.value(first));
      expect(reader.values).not.toContainEqual(kind.value(second));
      expect(reader.values.at(-1)).toEqual(kind.value(third));
    });

    it("keeps its value until the next read settles when the namespace stays the same", async () => {
      const { client, signal, reader } = await loaded(kind);
      const release = second.hold();
      await client.switchContext({ clientId: "other-client", namespace: "first", sync: second.sync });
      await advance();
      expect(signal.get()).toEqual(kind.value(first));
      expect(reader.values).toEqual([]);

      release();
      await advance();
      expect(signal.get()).toEqual(kind.value(second));
      expect(reader.values.at(-1)).toEqual(kind.value(second));
      expect(reader.values).not.toContain(undefined);
    });
  });

  it("gives undefined when a client without a namespace gets one", async () => {
    const { client, signal, reader } = await loaded(kinds.table!, { namespace: undefined });
    second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(signal.get()).toBeUndefined();
    expect(reader.values).toEqual([undefined]);
  });

  it("gives no rows when the read of the new namespace fails before it is sent", async () => {
    let fail = false;
    const { client, signal, reader } = await loaded(kinds.table!, {
      plugins: [{
        name: "test-lookup",
        runsOn: ["client"],
        beforeQuery: (_context: unknown, query: unknown) => {
          if (fail) throw new Error("Test lookup failed");
          return query;
        },
      }] as any,
    });
    let rowsAfterSwitch: unknown;
    client.subscribeClient(() => { rowsAfterSwitch = signal.get(); });
    fail = true;
    await client.switchContext({ namespace: "second", sync: second.sync });
    await advance();
    expect(signal.error?.message).toContain("Test lookup failed");
    expect({ rowsAfterSwitch, rowsAfterFailure: signal.get() })
      .toEqual({ rowsAfterSwitch: undefined, rowsAfterFailure: undefined });
    expect(reader.values.filter((value) => value !== undefined)).toEqual([]);
    expect(second.query).not.toHaveBeenCalled();
  });

  it("clears every signal before the first reader hears of the change", async () => {
    const { client, signal } = await loaded(kinds.table!);
    const other = theme(client);
    read(other);
    await advance();
    const seen: unknown[] = [];
    signal.subscribe((value) => {
      if (value === undefined) seen.push([other.get(), other.loading]);
    });
    second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(seen).toEqual([[undefined, true]]);
  });

  it("tells every reader, also after one that throws on undefined", async () => {
    const client = setup(first);
    const signal = notes(client);
    signal.subscribe((rows) => rows.map((row: any) => row.id));
    const reader = read(signal);
    await advance();
    second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(reader.values).toEqual([first.rows, undefined]);
  });

  it("does not run a mapper or a computation on a value that was let go of", async () => {
    const client = setup(first);
    const source = notes(client);
    const mapper = vi.fn((rows: any[]) => rows.length);
    const compute = vi.fn(() => source.get()?.length);
    const mapped = mapSignal(source, mapper);
    const combined = combineSignals([source], compute, {
      equals: (previous, next) => previous!.toFixed() === next!.toFixed(),
    });
    const readers = [read(mapped), read(combined)];
    await advance();
    mapper.mockClear();
    compute.mockClear();

    const release = second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect([mapped.get(), combined.get()]).toEqual([undefined, undefined]);
    expect(readers.map(({ values }) => values.at(-1))).toEqual([undefined, undefined]);
    await advance();
    expect(mapper).not.toHaveBeenCalled();
    expect(compute).not.toHaveBeenCalled();

    release();
    await advance();
    expect(readers.map(({ values }) => values.at(-1))).toEqual([1, 1]);
    expect([mapped.error, combined.error]).toEqual([null, null]);
  });

  it("calls the function of a derived signal when a source gives undefined itself", async () => {
    const client = setup(first);
    const source = notes(client);
    const secondNote = mapSignal(source, (rows: any[] | undefined) => rows?.[1]);
    const mapped = mapSignal(secondNote, (note) => note?.title ?? "none");
    const combined = combineSignals([secondNote], () => secondNote.get()?.title ?? "none");
    const readers = [read(mapped), read(combined)];
    await advance();
    expect(readers.map(({ values }) => values.at(-1))).toEqual(["first", "first"]);

    first.rows.pop();
    await client.table("notes").mutate({ operation: "delete", id: "notes:2" } as any);
    await advance(100);
    expect([mapped.get(), combined.get()]).toEqual(["none", "none"]);
    expect(readers.map(({ values }) => values.at(-1))).toEqual(["none", "none"]);

    await client.switchContext({ namespace: "second", sync: second.sync });
    await advance();
    expect([mapped.get(), combined.get()]).toEqual(["none", "none"]);
    expect(readers.map(({ values }) => values.at(-1))).toEqual(["none", "none"]);
  });

  it("gives undefined from a signal derived while the first read runs", async () => {
    const { client, signal } = await loaded(kinds.table!);
    second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(mapSignal(signal, (rows: any[]) => rows.length).get()).toBeUndefined();
    expect(combineSignals([signal], () => signal.get().length).get()).toBeUndefined();
  });

  it("tells a reader that has only seen a default", async () => {
    const release = first.hold();
    const client = setup(first);
    const signal = client.kv.signal("theme", { defaultValue: "none" });
    const reader = read(signal);
    expect(signal.get()).toBe("none");
    second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(reader.values).toEqual([undefined]);
    release();
  });

  it("stops delivering a value when a reader changes the namespace", async () => {
    const client = setup(first);
    const signal = notes(client);
    let changed: Promise<void> | undefined;
    signal.subscribe((rows) => {
      if (rows?.length === 2) {
        changed ??= client.switchContext({ namespace: "second", sync: { mode: "local-only" } });
      }
    });
    const reader = read(signal);
    await advance();
    await changed;
    expect(client.currentNamespace()).toBe("second");
    expect(reader.values).not.toContainEqual(first.rows);
  });

  it("gives the sync status of the new client", async () => {
    const client = setup(first);
    const signal = client.sync.statusSignal();
    const reader = read(signal);
    await client.switchContext({ namespace: "second", sync: { mode: "local-only" } });
    expect(signal.get()).toMatchObject({ mode: "local-only", status: "ready" });
    expect(reader.values.at(-1)).toMatchObject({ mode: "local-only", status: "ready" });
  });

  it("gives a KV default only once the read of the new namespace settles", async () => {
    const client = setup(first);
    const signal = client.kv.signal("theme", { defaultValue: "none" });
    const reader = read(signal);
    await advance();
    const release = second.hold();
    second.replyWith({ ok: true, result: { data: [], nextCursor: null } });
    await client.switchContext({ namespace: "second", sync: second.sync });
    await advance();
    expect(signal.get()).toBeUndefined();
    release();
    await advance();
    expect(signal.get()).toBe("none");
    expect(reader.values).toEqual(["first", undefined, "none"]);
  });

  it("gives no value from a disposed signal once the namespace changes", async () => {
    const { client, signal } = await loaded(kinds.table!);
    signal.dispose();
    await client.switchContext({ clientId: "other-client" });
    expect(signal.get()).toEqual(first.rows);
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(signal.get()).toBeUndefined();
  });

  it("calls the function of a derived signal once the new namespace answers without a value", async () => {
    const client = setup(first);
    const source = theme(client);
    const mapped = mapSignal(source, (value) => value ?? "none");
    const combined = combineSignals([source], () => source.get() ?? "none");
    const readers = [read(mapped), read(combined)];
    await advance();
    second.replyWith({ ok: true, result: { data: [{ id: "kv:theme" }], nextCursor: null } });
    await client.switchContext({ namespace: "second", sync: second.sync });
    await advance();
    expect(source.get()).toBeUndefined();
    expect([mapped.get(), combined.get()]).toEqual(["none", "none"]);
    expect(readers.map(({ values }) => values)).toEqual([
      ["first", undefined, "none"], ["none", "first", undefined, "none"],
    ]);
  });

  it("gives no result of a function that changes the namespace itself", async () => {
    const client = setup(first);
    const source = notes(client);
    const change = <T>(result: T) => {
      if (source.get()?.length === 2) {
        void client.switchContext({ namespace: "second", sync: { mode: "local-only" } });
      }
      return result;
    };
    const readers = [
      read(mapSignal(source, (rows: any[] | undefined) => change(rows?.length))),
      read(combineSignals([source], () => change(source.get()?.length))),
    ];
    await advance();
    expect(client.currentNamespace()).toBe("second");
    for (const { values } of readers) expect(values).not.toContain(2);
  });

  it("tells the reader of a combined signal whose source has no value yet", async () => {
    const release = first.hold();
    const client = setup(first);
    const source = notes(client);
    const reader = read(combineSignals([source], () => source.get() ?? "saved copy"));
    expect(reader.values).toEqual(["saved copy"]);
    second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    expect(reader.values).toEqual(["saved copy", undefined]);
    release();
  });

  it("keeps a KV default when the namespace stays the same during the first read", async () => {
    first.hold();
    const client = setup(first);
    const signal = client.kv.signal("theme", { defaultValue: "none" });
    const reader = read(signal);
    const release = second.hold();
    await client.switchContext({ clientId: "other-client", namespace: "first", sync: second.sync });
    expect(signal.get()).toBe("none");
    release();
    await advance();
    expect(signal.get()).toBe("second");
    expect(reader.values).not.toContain(undefined);
  });

  it("gives one signal for the same relation query, however it is written", () => {
    const relation = setup(first).table("tags").relation("notes");
    expect(relation.signal("tags:1", {})).toBe(relation.signal("tags:1"));
    expect(relation.signal("tags:1", { limit: 1, select: ["title"] }))
      .toBe(relation.signal("tags:1", { select: ["title"], limit: 1 }));
  });

  it("gives no status derived by a function that changes the namespace itself", async () => {
    const client = setup(first);
    const status = client.sync.statusSignal();
    const change = () => {
      const { mode } = status.get();
      if (mode === "sync") {
        void client.switchContext({ namespace: "second", sync: { mode: "local-only" } });
      }
      return mode;
    };
    expect(mapSignal(status, change).get()).not.toBe("sync");
    await client.switchContext({ namespace: "first", sync: first.sync });
    expect(combineSignals([status], change).get()).not.toBe("sync");
    for (const derive of [() => mapSignal(status, change), () => combineSignals([status], change)]) {
      await client.switchContext({ namespace: "first", sync: first.sync });
      const { values } = read(derive());
      await advance();
      expect(values).not.toContain("sync");
      expect(values.at(-1)).toBe("local-only");
    }
  });

  it("tells the reader of a combined signal of each change, also after a failed read", async () => {
    const { client, reader } = await loaded(kinds.combined!);
    second.replyWith(READ_FAILED, READ_FAILED);
    await client.switchContext({ namespace: "second", sync: second.sync });
    await advance();
    expect(reader.states.at(-1)).toEqual({ loading: false, error: "Test read failed" });
    const third = fakeServer("third", 3);
    third.hold();
    await client.switchContext({ namespace: "third", sync: third.sync });
    expect(reader.states.at(-1)).toEqual({ loading: true, error: undefined });
  });

  it("does not compare a combined value with one of the earlier namespace", async () => {
    const client = setup(first);
    const status = client.sync.statusSignal();
    const { values } = read(combineSignals([status], () => status.get(), {
      equals: (previous, next) => previous?.pendingChanges === next.pendingChanges,
    }));
    await advance();
    expect(values.at(-1)).toMatchObject({ mode: "sync" });
    await client.switchContext({ namespace: "second", sync: { mode: "local-only" } });
    await advance();
    expect(values.at(-1)).toMatchObject({ mode: "local-only" });
  });

  it("derives from a read that finishes after the last reader has gone", async () => {
    const { client, signal, reader } = await loaded(kinds.table!);
    reader.close();
    const combined = combineSignals([signal], () => signal.get()?.length);
    read(combined);
    const release = second.hold();
    await client.switchContext({ namespace: "second", sync: second.sync });
    await advance();
    combined.dispose();
    release();
    await advance();
    expect(signal.get()).toEqual(second.rows);
    expect(mapSignal(signal, (rows: any[]) => rows.length).get()).toBe(1);
    expect(combineSignals([signal], () => signal.get().length).get()).toBe(1);
  });
});

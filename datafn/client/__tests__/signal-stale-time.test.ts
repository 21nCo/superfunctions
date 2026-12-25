/**
 * `cache.staleTimeMs`: a reader that returns to a live query while its last
 * read is still fresh gets the cached result without a request, unless a
 * local write may have changed it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatafnClient, type DatafnClientConfig } from "../src/client.js";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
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
    ["a silent write", (c) => c.table("note").mutate(insert({ silent: true }))],
    ["a transaction", (c) => c.transact({ steps: [] })],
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

  it("a write to an unrelated resource causes none", async () => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    await client.table("other").mutate(insert());
    await settle();
    expect((await comeBack(list)).requests).toBe(0);
  });

  it("a write that lands during a read still causes one", async () => {
    const client = createClient();
    const list = client.table("note").signal({ sort: ["label"] }, fresh);
    await visit(list);
    let answer!: () => void;
    vi.mocked(DefaultHttpTransport.prototype.query).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ok: true, result: { data: [], nextCursor: null } } as any);
        }),
    );
    const reading = (list as any).raw.refresh();
    await settle();
    await client.table("tag").mutate(insert());
    answer();
    await reading;
    expect((await comeBack(list)).requests).toBe(1);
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

describe("staleTimeMs above idleTtlMs", () => {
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

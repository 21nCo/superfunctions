import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KV_RESOURCE_NAME, type DatafnPlugin } from "@datafn/core";
import { createDatafnClient, MemoryStorageAdapter, type DatafnClientConfig } from "../src/index.js";

const schema = {
  resources: [{
    name: "task",
    version: 1,
    fields: [
      { name: "title", type: "string", required: false },
      { name: "status", type: "string", required: false },
    ],
  }],
  relations: [{ from: "task", to: "task", type: "many-many", relation: "links", inverse: "linkedBy" }],
} as const;

const pauseMs = 100;
const mutation = (operation: string, extra: Record<string, unknown> = {}) =>
  ({ resource: "task", version: 1, operation, id: "task:a", ...extra });
const edit = (record: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  mutation("merge", { record, debounceKey: "typing", debounceMs: pauseMs, ...extra });

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const advanceWindow = () => vi.advanceTimersByTimeAsync(pauseMs);
const succeeded = { ok: true, result: { ok: true } };
const hook = (hooks: Partial<DatafnPlugin>): DatafnPlugin => ({ name: "test-hook", runsOn: ["client"], ...hooks });

describe("direct-mode debounced writes", () => {
  let client: ReturnType<typeof createDatafnClient<typeof schema>>;
  let send: ReturnType<typeof vi.fn>;
  let transact: ReturnType<typeof vi.fn>;
  let rows: Map<string, Record<string, unknown>>;
  let events: unknown[];

  const stubPage = (visibilityState = "visible") => {
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState });
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    const hide = () => {
      document.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    };
    return { window, document, hide };
  };
  const create = (overrides: Partial<DatafnClientConfig<typeof schema>> = {}) => {
    client = createDatafnClient({
      schema,
      clientId: "test-client",
      sync: { mode: "sync", remoteAdapter: { mutation: send, transact, query: vi.fn() } as any },
      ...overrides,
    });
    client.subscribe((event) => events.push(event), { type: ["mutation_applied", "mutation_rejected"] });
  };

  const createHttp = (fetch: typeof globalThis.fetch) =>
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch } } });

  function apply(write: any) {
    if (write.operation === "delete") rows.delete(write.id);
    if (write.operation === "merge" || write.operation === "replace") {
      rows.set(write.id, { ...rows.get(write.id), ...write.record });
    }
    return { ok: true, mutationId: "test-save", affectedIds: [write.id] };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    rows = new Map();
    events = [];
    send = vi.fn(async (write) => ({ ok: true, result: Array.isArray(write) ? write.map(apply) : apply(write) }));
    transact = vi.fn(async () => succeeded);
  });

  afterEach(async () => {
    await client?.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("joins 30 edits and settles all callers after one answer and one event", async () => {
    const inFlight = deferred();
    const applyWrite = send.getMockImplementation()!;
    send.mockImplementationOnce(async (write) => { await inFlight.wait; return applyWrite(write); });
    create();
    const done = vi.fn();
    const context = { editor: "test-editor" };
    const edits = Array.from({ length: 30 }, (_, index) =>
      client.mutate(edit(index % 2 ? { title: `title-${index}` } : { status: `status-${index}` }, { context })).then(done),
    );
    await vi.advanceTimersByTimeAsync(pauseMs - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      record: { title: "title-29", status: "status-28" },
    }));
    expect(done).not.toHaveBeenCalled();
    inFlight.release();
    await Promise.all(edits);
    expect(done).toHaveBeenCalledTimes(30);
    expect(events).toMatchObject([{ type: "mutation_applied", record: { title: "title-29", status: "status-28" } }]);
  });

  it("starts immediate sends independently while the client holds nothing", async () => {
    const running = deferred();
    const ordinary = send.getMockImplementation()!;
    send.mockImplementationOnce(async (write) => { await running.wait; return ordinary(write); });
    create();
    const first = client.mutate(mutation("replace", { record: { title: "running" } }));
    const second = client.mutate(mutation("delete", { id: "task:b" }));
    await settle();
    const callsWhileWaiting = send.mock.calls.length;
    running.release();
    await Promise.all([first, second]);
    expect(callsWhileWaiting).toBe(2);
  });

  it("sends an app transaction as soon as the held merge answers", async () => {
    const running = deferred();
    const ordinary = send.getMockImplementation()!;
    send.mockImplementationOnce(async (write) => { await running.wait; return ordinary(write); });
    create();
    const held = client.mutate(edit({ title: "held" }));
    const transaction = client.transact({ atomic: true, steps: [mutation("delete")] });
    await settle();
    const sendsBeforeAnswer = [send.mock.calls.length, transact.mock.calls.length];
    running.release();
    await Promise.all([held, transaction]);
    expect(sendsBeforeAnswer).toEqual([1, 0]);
    expect(transact).toHaveBeenCalledTimes(1);
  });

  it("sends a ready transaction while a later mutation is still preparing", async () => {
    const running = deferred();
    const preparing = deferred();
    transact.mockImplementationOnce(async () => { await running.wait; return succeeded; });
    create({ searchProvider: {
      name: "test-search",
      initialize: () => preparing.wait,
      search: async () => [],
      updateIndices: async () => {},
    } });
    const transaction = { atomic: true, steps: [mutation("delete")] };
    const first = client.transact(transaction);
    await settle();
    const drain = client.flush();
    const second = client.transact(transaction);
    const later = client.mutate(mutation("delete"));
    await settle();
    running.release();
    await settle();
    const transactionsBeforePreparation = transact.mock.calls.length;
    preparing.release();
    await Promise.all([first, second, later, drain]);
    expect(transactionsBeforePreparation).toBe(2);
  });

  it("keeps the full debounce deadline when it exceeds the timer limit", async () => {
    create();
    const maxDelay = 2_147_483_647;
    const timer = vi.spyOn(globalThis, "setTimeout");
    const held = client.mutate(edit({ title: "eventually" }, { debounceMs: maxDelay + pauseMs }));
    await settle();
    const scheduled = timer.mock.calls[0]?.[1];
    timer.mockRestore();
    expect(scheduled).toBe(maxDelay);
    await vi.advanceTimersByTimeAsync(maxDelay + pauseMs - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await held;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the newest fields when two keys interleave on one record", async () => {
    create();
    const writes = [
      client.mutate(edit({ title: "old", status: "first" })),
      client.mutate(edit({ title: "middle" }, { debounceKey: "second" })),
      client.mutate(edit({ title: "new" })),
      client.mutate(edit({ status: "last" })),
    ];
    await advanceWindow();
    await Promise.all(writes);
    expect(send.mock.calls.map(([write]) => write.record)).toEqual([
      { title: "old", status: "first" }, { title: "middle" }, { title: "new", status: "last" },
    ]);
    expect(rows.get("task:a")).toEqual({ title: "new", status: "last" });
  });

  it("flushes a held edit before relating to the record it creates", async () => {
    create();
    const held = client.mutate(edit({ title: "new" }));
    const link = client.mutate(mutation("relate", { id: "task:b", relations: { links: ["task:a"] } }));
    await Promise.all([held, link]);
    expect(send.mock.calls.map(([write]) => write.operation)).toEqual(["merge", "relate"]);
  });

  it.each(["beforeMutation", "afterMutation"] as const)("sends each edit immediately in order with a client %s hook", async (name) => {
    const observed = vi.fn();
    create({ plugins: [hook({ [name]: observed })] });
    const first = edit({ title: "first" });
    const second = edit({ title: "second" });
    await Promise.all([client.mutate(first), client.mutate(second)]);
    expect(send.mock.calls).toEqual([[first], [second]]);
    expect(observed).toHaveBeenCalledTimes(2);
  });

  it("keeps draining when a compatible-looking edit has invalid context", async () => {
    create();
    const held = client.mutate(edit({ title: "valid" }, { context: { editor: "test" } }));
    await settle();
    const invalid = expect(client.mutate(edit({ title: "invalid" }, { context: { value: BigInt(1) } })))
      .rejects.toMatchObject({ code: "DFQL_INVALID" });
    const malformed = expect(client.mutate({ operation: "delete", id: "task:a" }))
      .rejects.toMatchObject({ code: "DFQL_INVALID" });
    await Promise.all([invalid, malformed]);
    expect(send).not.toHaveBeenCalled();
    await advanceWindow();
    await held;
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.get("task:a")).toEqual({ title: "valid" });
  });

  it("keeps a refused batch ahead of the delete while its individual retries finish", async () => {
    const ordinary = send.getMockImplementation()!;
    const refused = deferred();
    const refusal = { ok: false, error: { code: "DFQL_INVALID", message: "Invalid record" } };
    send.mockImplementation(async (write) => {
      if (Array.isArray(write)) await refused.wait;
      return Array.isArray(write) || write.id === "task:invalid" ? refusal : ordinary(write);
    });
    create();
    const held = client.mutate(edit({ title: "held" }, { id: "task:held" }));
    const entry = mutation("merge", { retryIndividual: true, record: { title: "retry" } });
    const batch = client.mutate([entry, mutation("merge", { id: "task:invalid" })]);
    const remove = client.task.delete("task:a");
    await settle();
    entry.id = "task:changed";
    refused.release();
    await Promise.all([held, batch, remove]);
    expect(send.mock.calls.map(([write]) => Array.isArray(write) ? "batch" : write.operation)).toEqual([
      "merge", "batch", "merge", "merge", "delete",
    ]);
    expect(send.mock.calls[2][0].id).toBe("task:a");
    expect(rows.has("task:a")).toBe(false);
    expect(rows.has("task:changed")).toBe(false);
  });

  it("copies nested values while the edit is held", async () => {
    create();
    const doc = { text: "saved" };
    const held = client.mutate(edit({ doc }));
    await settle();
    doc.text = "unsaved";
    await client.flush();
    await held;
    expect(rows.get("task:a")).toEqual({ doc: { text: "saved" } });
  });

  it("sends raw KV value patches separately", async () => {
    create();
    await Promise.all([
      client.mutate(edit({ value: { a: 1 } }, { resource: KV_RESOURCE_NAME })),
      client.mutate(edit({ value: { b: 2 } }, { resource: KV_RESOURCE_NAME })),
    ]);
    expect(send.mock.calls.map(([write]) => write.record)).toEqual([{ value: { a: 1 } }, { value: { b: 2 } }]);
  });

  it("drains a running save and accepts more writes while switching to offline storage", async () => {
    const running = deferred();
    const ordinary = send.getMockImplementation()!;
    send.mockImplementationOnce(async (write) => { await running.wait; return ordinary(write); });
    create();
    const first = client.mutate(edit({ title: "running" }));
    await advanceWindow();
    const held = client.mutate(edit({ status: "held" }));
    const storage = new MemoryStorageAdapter();
    const switchDone = client.switchContext({ storage, sync: { mode: "local-only", offlinability: true } });
    const remove = client.task.delete("task:a");
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    running.release();
    await Promise.all([first, held, switchDone, remove]);
    expect(send.mock.calls.map(([write]) => write.operation)).toEqual(["merge", "merge", "delete"]);
    expect(rows.has("task:a")).toBe(false);
    await client.mutate(mutation("merge", { id: "task:offline", record: { title: "offline" } }));
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("sends a recordless merge separately and preserves its refusal", async () => {
    create();
    send.mockResolvedValueOnce(succeeded).mockResolvedValueOnce({
      ok: false, error: { code: "DFQL_INVALID", message: "Record required" },
    });
    const held = client.mutate(edit({ title: "valid" }));
    const refused = expect(client.mutate(edit({}, { record: undefined }))).rejects.toMatchObject({ code: "DFQL_INVALID" });
    await Promise.all([held, refused]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([{ if: { status: "open" } }, { clientId: "test-explicit-client" }, { mutationId: "test-explicit-save" }, { silent: true }])(
    "keeps edits independent when options differ (%j)", async (options) => {
      create();
      const held = client.mutate(edit({ title: "held" }));
      const separate = client.mutate(edit({ title: "separate" }, options));
      await client.flush();
      await Promise.all([held, separate]);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["flush", "destroy"] as const)("%s sends the held write once without waiting for the window", async (method) => {
    create();
    const held = client.mutate(edit({ title: "last" }));
    await client[method]();
    await held;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["pagehide", "last", true],
    ["visibilitychange", "last", true],
    ["pagehide", "🙂".repeat(17_000), false],
  ] as const)("uses one HTTP request when %s releases an idle hold", async (event, title, keepalive) => {
    const { window, hide } = stubPage();
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      const writes = JSON.parse(init.body as string);
      return Response.json({ ok: true, result: Array.isArray(writes) ? writes.map(apply) : apply(writes) });
    });
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch: fetch as typeof globalThis.fetch } } });
    const held = client.mutate(edit({ title }));
    await settle();
    if (event === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else hide();
    await held;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].keepalive === true).toBe(keepalive);
    expect(JSON.parse(fetch.mock.calls[0][1].body as string).operation).toBe("merge");
    expect(rows.get("task:a")).toEqual({ title });
  });

  it.each([
    [false, false, false], [true, false, false], [false, true, false], [false, false, true],
  ])("orders writes on page hide (visible again=%s, explicit batch=%s, stays open=%s)", async (visibleAgain, explicitBatch, staysOpen) => {
    const { window, document, hide } = stubPage();
    const running = deferred();
    const heldAnswer = deferred();
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      const writes = JSON.parse(init.body as string);
      if (!Array.isArray(writes)) {
        if (writes.record?.status === "held" && explicitBatch) await heldAnswer.wait;
        else await running.wait;
        return Response.json({ ok: true, result: apply(writes) });
      }
      return Response.json({ ok: true, result: Array.isArray(writes) ? writes.map(apply) : apply(writes) });
    });
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch: fetch as typeof globalThis.fetch } } });
    const first = client.mutate(edit({ title: "running" }));
    await advanceWindow();
    const held = client.mutate(edit({ status: "held" }));
    const remove = explicitBatch ? client.mutate([mutation("delete")]) : client.task.delete("task:a");
    await settle();
    if (!staysOpen) window.dispatchEvent(new Event("pagehide"));
    hide();
    const callsBeforeAnswer = fetch.mock.calls.length;
    if (visibleAgain) {
      document.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    }
    running.release();
    await settle();
    const callsBeforeHeldAnswer = fetch.mock.calls.length;
    heldAnswer.release();
    await Promise.all([first, held, remove]);
    expect(callsBeforeAnswer).toBe(1);
    const following = fetch.mock.calls.slice(1).map(([, init]) => ({
      body: JSON.parse(init.body as string),
      keepalive: init.keepalive === true,
    }));
    if (explicitBatch) expect(callsBeforeHeldAnswer).toBe(2);
    expect(following).toMatchObject(explicitBatch ? [
      { body: { operation: "merge" }, keepalive: true },
      { body: [{ operation: "delete" }], keepalive: true },
    ] : visibleAgain || staysOpen ? [
      { body: { operation: "merge" }, keepalive: staysOpen },
      { body: { operation: "delete" }, keepalive: staysOpen },
    ] : [{ body: [{ operation: "merge" }, { operation: "delete" }], keepalive: true }]);
    expect(rows.has("task:a")).toBe(false);
  });

  it("sends an edit saved by an app handler after an idle tab becomes hidden", async () => {
    const { document, hide } = stubPage();
    create();
    const held = deferred();
    document.addEventListener("visibilitychange", () => {
      void client.mutate(edit({ title: "hidden autosave" })).then(held.release);
    }, { once: true });
    hide();
    await settle();
    const sentWhileHidden = send.mock.calls.length;
    await client.flush();
    await held.wait;
    expect(sentWhileHidden).toBe(1);
  });

  it("uses keepalive when an earlier pagehide handler destroys the client", async () => {
    const { window, hide } = stubPage();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(succeeded));
    let destroying: Promise<void> | undefined;
    window.addEventListener("pagehide", () => { destroying = client.destroy(); }, { once: true });
    createHttp(fetch);
    const held = client.mutate(edit({ title: "before destroy" }));
    await settle();
    const beforeHide = fetch.mock.calls.length;
    window.dispatchEvent(new Event("pagehide"));
    hide();
    await Promise.all([held, destroying]);
    expect(beforeHide).toBe(0);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ keepalive: true }));
  });

  it("uses keepalive to retry the individual writes of a refused closing batch", async () => {
    const { window, hide } = stubPage();
    const running = deferred();
    const batchAnswer = deferred();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      if (Array.isArray(payload)) {
        await batchAnswer.wait;
        return Response.json({
          ok: false, error: { code: "DFQL_INVALID", message: "Test batch refusal" },
        }, { status: 400 });
      }
      if (payload.id === "task:prior") await running.wait;
      return Response.json({ ok: true, result: apply(payload) });
    });
    createHttp(fetch);
    const prior = client.mutate(edit({ title: "running" }, { id: "task:prior" }));
    await advanceWindow();
    const batch = client.mutate([
      edit({ title: "one" }, { id: "task:one", retryIndividual: true }),
      edit({ title: "two" }, { id: "task:two" }),
    ]);
    await settle();
    const beforeHide = fetch.mock.calls.length;
    window.dispatchEvent(new Event("pagehide"));
    hide();
    running.release();
    await settle();
    batchAnswer.release();
    const [, result] = await Promise.all([prior, batch]);
    expect(beforeHide).toBe(1);
    expect(result).toMatchObject({ ok: true, results: [{ ok: true }, { ok: true }] });
    expect(fetch.mock.calls.map(([, init]) => [JSON.parse(String(init?.body)), init?.keepalive === true])).toMatchObject([
      [{ id: "task:prior" }, false],
      [[{ id: "task:one" }, { id: "task:two" }], true],
      [{ id: "task:one" }, true],
      [{ id: "task:two" }, true],
    ]);
  });

  it("uses keepalive immediately when the client starts in a hidden tab", async () => {
    stubPage("hidden");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(succeeded));
    createHttp(fetch);
    const held = client.mutate(edit({ title: "hidden at startup" }));
    await settle();
    const beforeTimer = fetch.mock.calls.length;
    await advanceWindow();
    await held;
    expect(beforeTimer).toBe(1);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ keepalive: true }));
  });

  it("joins adjacent edits after the first write in a page-close batch", async () => {
    const { window } = stubPage();
    const running = deferred();
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      const writes = JSON.parse(init.body as string);
      await running.wait;
      return Response.json({ ok: true, result: Array.isArray(writes) ? writes.map(apply) : apply(writes) });
    });
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch: fetch as typeof globalThis.fetch } } });
    const first = client.mutate(edit({ title: "running" }));
    await advanceWindow();
    const remove = client.task.delete("task:a");
    const left = client.mutate(edit({ title: "new" }, { id: "task:b" }));
    const right = client.mutate(edit({ status: "open" }, { id: "task:b" }));
    await settle();
    window.dispatchEvent(new Event("pagehide"));
    running.release();
    await Promise.all([first, remove, left, right]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [, close] = fetch.mock.calls;
    expect(close[1].keepalive).toBe(true);
    expect(JSON.parse(close[1].body as string)).toMatchObject([
      { operation: "delete", id: "task:a" },
      { operation: "merge", id: "task:b", record: { title: "new", status: "open" } },
    ]);
    expect(rows.get("task:b")).toEqual({ title: "new", status: "open" });
  });

  it.each([false, true])("refreshes an expired login (callback writes=%s)", async (callbackWrites) => {
    const { hide } = stubPage();
    const fetch = vi.fn(async (_url, _init: RequestInit) => Response.json(succeeded));
    fetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: "UNAUTHORIZED", message: "Expired login" },
    }, { status: 401 }));
    const onUnauthorized = vi.fn(async () => {
      if (callbackWrites) await client.task.delete("task:expired");
      return "retry" as const;
    });
    create({
      directWriteDebounce: callbackWrites ? false : undefined,
      sync: {
        mode: "sync", remote: "https://test.invalid/datafn",
        http: { fetch: fetch as typeof globalThis.fetch, auth: { onUnauthorized } },
      },
    });
    const held = client.mutate(edit({ title: "after refresh" }));
    await settle();
    if (!callbackWrites) hide();
    await held;
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([, init]) => [
      JSON.parse(init.body as string).operation, init.keepalive === true,
    ])).toEqual(callbackWrites
      ? [["merge", false], ["delete", false], ["merge", false]]
      : [["merge", true], ["merge", true]]);
  });

  it("reports a valid write's refused answer when the hidden tab sends it in a batch", async () => {
    const { window } = stubPage();
    const running = deferred();
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      const writes = JSON.parse(init.body as string);
      if (!Array.isArray(writes)) {
        await running.wait;
        return Response.json({ ok: true, result: apply(writes) });
      }
      return Response.json({ ok: true, result: writes.map((write) => write.operation === "delete"
        ? { ok: false, errors: [{ code: "CONFLICT", message: "Guard failed", path: "if" }] }
        : apply(write)) });
    });
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch: fetch as typeof globalThis.fetch } } });
    const first = client.mutate(edit({ title: "running" }));
    await advanceWindow();
    const held = client.mutate(edit({ status: "held" }));
    const refused = expect(client.task.delete("task:a")).rejects.toMatchObject({ code: "CONFLICT", details: { path: "if" } });
    await settle();
    window.dispatchEvent(new Event("pagehide"));
    running.release();
    await Promise.all([first, held, refused]);
    expect(rows.get("task:a")).toMatchObject({ title: "running", status: "held" });
  });

  it("sends recordless writes alone and caps the remaining HTTP batches at 500", async () => {
    const { window } = stubPage();
    const running = deferred();
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      const writes = JSON.parse(init.body as string);
      if (Array.isArray(writes)) return Response.json({ ok: true, result: writes.map(apply) });
      if (writes.record?.title === "running") await running.wait;
      if (!writes.resource || writes.operation === "insert" || writes.operation === "replace") {
        return Response.json({ ok: false, error: { code: "DFQL_INVALID", message: "Record required" } }, { status: 400 });
      }
      return Response.json({ ok: true, result: apply(writes) });
    });
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch: fetch as typeof globalThis.fetch } } });
    const first = client.mutate(edit({ title: "running" }));
    await advanceWindow();
    const held = client.mutate(edit({ status: "held" }));
    const invalid = Promise.allSettled([
      client.mutate(mutation("replace")), client.mutate(mutation("insert")),
      client.mutate({ operation: "delete", version: 1, id: "task:malformed" }),
    ]);
    const deletes = Promise.all(Array.from({ length: 501 }, (_, index) => client.task.delete(`task:${index}`)));
    await settle();
    window.dispatchEvent(new Event("pagehide"));
    running.release();
    await Promise.all([first, held, deletes]);
    expect((await invalid).map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(options.body as string)).map((body) =>
      Array.isArray(body) ? body.length : body.operation,
    )).toEqual(["merge", "merge", "replace", "insert", 500, "delete"]);
  });
});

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

  const stubPage = () => {
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    return { window, document };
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
    const before = vi.fn((_ctx, write) => {
      expect(write).not.toHaveProperty("mutationId");
      return write;
    });
    const after = vi.fn();
    create({ plugins: [hook({ beforeMutation: before, afterMutation: after })] });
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
    expect(before).toHaveBeenCalledTimes(30);
    expect(after).toHaveBeenCalledTimes(30);
    expect(after.mock.calls[0][1].record).toEqual({ status: "status-0" });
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

  it("flushes an edit with an async hook before relating to its new record", async () => {
    const preparing = deferred();
    const ordinary = send.getMockImplementation()!;
    send.mockImplementation(async (write) => {
      if (write.operation === "relate") expect(rows.has("task:a")).toBe(true);
      return ordinary(write);
    });
    create({ plugins: [hook({
      async beforeMutation(_ctx, write) {
        if ((write as { operation: string }).operation === "merge") await preparing.wait;
        return write;
      },
    })] });
    const held = client.mutate(edit({ title: "new" }));
    const link = client.mutate(mutation("relate", { id: "task:b", relations: { links: ["task:a"] } }));
    await settle();
    const callsWhilePreparing = send.mock.calls.length;
    preparing.release();
    await Promise.all([held, link]);
    expect(callsWhilePreparing).toBe(0);
    expect(send.mock.calls.map(([write]) => write.operation)).toEqual(["merge", "relate"]);
  });

  it("allows a write to the destination during a move hook, and orders one after preparation", async () => {
    const moved = deferred();
    create({ plugins: [hook({
      async beforeMutation(_ctx, input) {
        const write = input as { operation: string };
        if (write.operation !== "merge") return write;
        await moved.wait;
        return { ...write, id: "task:b" };
      },
    })] });
    const held = client.mutate(edit({ title: "moved" }));
    await client.mutate(mutation("delete", { id: "task:b" }));
    expect(send.mock.calls.map(([write]) => write.operation)).toEqual(["delete"]);
    moved.release();
    await settle();
    const remove = client.mutate(mutation("delete", { id: "task:b" }));
    await Promise.all([held, remove]);
    expect(send.mock.calls.map(([write]) => [write.operation, write.id])).toEqual([
      ["delete", "task:b"], ["merge", "task:b"], ["delete", "task:b"],
    ]);
    expect(rows.has("task:b")).toBe(false);
  });

  it("lets a prerequisite after-hook flush while the outer hook is waiting", async () => {
    create({ plugins: [hook({
      async beforeMutation(_ctx, input) {
        const write = input as { operation: string; id: string };
        if (write.operation === "merge" && write.id === "task:a") {
          await Promise.resolve();
          await client.mutate(mutation("replace", { id: "task:b", record: { title: "prerequisite" } }));
        }
        return write;
      },
      async afterMutation(_ctx, input) {
        if ((input as { id: string }).id === "task:b") await client.flush();
      },
    })] });
    const held = client.mutate(edit({ title: "outer" }));
    const remove = client.task.delete("task:a");
    await Promise.all([held, remove]);
    expect(send.mock.calls.map(([write]) => [write.operation, write.id])).toEqual([
      ["replace", "task:b"], ["merge", "task:a"], ["delete", "task:a"],
    ]);
  });

  it("flushes a held edit while the next matching hook awaits a prerequisite", async () => {
    create({ plugins: [hook({
      async beforeMutation(_ctx, input) {
        const write = input as { record?: { title?: string } };
        if (write.record?.title === "needs prerequisite") {
          await client.mutate(mutation("replace", { id: "task:b", record: { title: "done" } }));
        }
        return write;
      },
    })] });
    const held = client.mutate(edit({ title: "first" }));
    await settle();
    const waiting = client.mutate(edit({ title: "needs prerequisite" }));
    await Promise.all([held, waiting, client.flush()]);
    expect(send.mock.calls.map(([write]) => [write.operation, write.id])).toEqual([
      ["merge", "task:a"], ["replace", "task:b"], ["merge", "task:a"],
    ]);
  });

  it("keeps a later delete behind a prepared batch waiting on an earlier hook", async () => {
    const preparing = deferred();
    create({ plugins: [hook({
      async beforeMutation(_ctx, write) {
        if ((write as { id: string }).id === "task:a") await preparing.wait;
        return write;
      },
    })] });
    const first = client.mutate(edit({ title: "earlier" }));
    const batch = client.mutate([mutation("delete"), mutation("merge", { id: "task:b", record: { title: "new" } })]);
    const remove = client.task.delete("task:b");
    await settle();
    const callsWhilePreparing = send.mock.calls.length;
    preparing.release();
    await Promise.all([first, batch, remove]);
    expect(callsWhilePreparing).toBe(0);
    expect(rows.has("task:b")).toBe(false);
  });

  it("keeps a shared relation target and a transactional read behind a preparing edit", async () => {
    const preparing = deferred();
    create({ plugins: [hook({
      async beforeMutation(_ctx, write) {
        if ((write as { operation: string }).operation === "merge") await preparing.wait;
        return write;
      },
    })] });
    const held = client.mutate(edit({ title: "parent" }));
    const link = (id: string) => client.mutate(mutation("relate", { id, relations: { links: [{ $ref: "task:child" }] } }));
    const first = link("task:a");
    const second = link("task:b");
    const read = client.transact({ steps: [{ query: { resource: "task", version: 1, filters: { id: "task:a" } } }] });
    await settle();
    const beforeParent = [send.mock.calls.length, transact.mock.calls.length];
    preparing.release();
    await Promise.all([held, first, second, read]);
    expect(beforeParent).toEqual([0, 0]);
    expect(send.mock.calls.map(([write]) => write.id)).toEqual(["task:a", "task:a", "task:b"]);
  });

  it("keeps draining when a compatible-looking edit has invalid context", async () => {
    create();
    const held = client.mutate(edit({ title: "valid" }, { context: { editor: "test" } }));
    await settle();
    const invalid = expect(client.mutate(edit({ title: "invalid" }, { context: { value: BigInt(1) } })))
      .rejects.toMatchObject({ code: "DFQL_INVALID" });
    await Promise.all([held, invalid, client.flush()]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.get("task:a")).toEqual({ title: "valid" });
  });

  it("lets an after-mutation hook flush once the write has its answer", async () => {
    const after = vi.fn(async () => client.flush());
    create({ plugins: [hook({ afterMutation: after })] });
    const held = client.mutate(edit({ title: "last" }));
    await client.flush();
    await held;
    expect(after).toHaveBeenCalledTimes(1);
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

  it("uses the server answer for the event before an after-hook changes its copy", async () => {
    create({ plugins: [hook({
      afterMutation(_ctx, _write, outcome) { Object.assign(outcome as object, { ok: false }); },
    })] });
    const call = client.mutate(edit({ title: "saved" }));
    await client.flush();
    expect(await call).toMatchObject({ ok: false });
    expect(events).toMatchObject([{ type: "mutation_applied" }]);
  });

  it.each([{ if: { status: "open" } }, { clientId: "test-explicit-client" }, { mutationId: "test-explicit-save" }, { silent: true }])(
    "keeps edits independent when options differ after hooks (%j)", async (options) => {
      create({ plugins: [hook({
        beforeMutation(_ctx, input) {
          const write = input as ReturnType<typeof edit>;
          expect(write).not.toHaveProperty("mutationId");
          return write.record.title === "separate" ? { ...write, ...options } : write;
        },
      })] });
      const held = client.mutate(edit({ title: "held" }));
      const separate = client.mutate(edit({ title: "separate" }));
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
    const { window, document } = stubPage();
    const fetch = vi.fn(async (_url, init: RequestInit) => {
      const writes = JSON.parse(init.body as string);
      return Response.json({ ok: true, result: Array.isArray(writes) ? writes.map(apply) : apply(writes) });
    });
    create({ sync: { mode: "sync", remote: "https://test.invalid/datafn", http: { fetch: fetch as typeof globalThis.fetch } } });
    const held = client.mutate(edit({ title }));
    await settle();
    (event === "pagehide" ? window : document).dispatchEvent(new Event(event));
    await held;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].keepalive === true).toBe(keepalive);
    expect(JSON.parse(fetch.mock.calls[0][1].body as string).operation).toBe("merge");
    expect(rows.get("task:a")).toEqual({ title });
  });

  it.each([
    [false, false, false], [true, false, false], [false, true, false], [false, false, true],
  ])("orders writes on page hide (visible again=%s, explicit batch=%s, stays open=%s)", async (visibleAgain, explicitBatch, staysOpen) => {
    const { window, document } = stubPage();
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
    (staysOpen ? document : window).dispatchEvent(new Event(staysOpen ? "visibilitychange" : "pagehide"));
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

  it("refreshes an expired login and retries the held save when the tab is hidden", async () => {
    const { document } = stubPage();
    const fetch = vi.fn(async (_url, _init: RequestInit) => Response.json(succeeded));
    fetch.mockResolvedValueOnce(Response.json({
      ok: false, error: { code: "UNAUTHORIZED", message: "Expired login" },
    }, { status: 401 }));
    const onUnauthorized = vi.fn(async () => "retry" as const);
    create({ sync: {
      mode: "sync", remote: "https://test.invalid/datafn",
      http: { fetch: fetch as typeof globalThis.fetch, auth: { onUnauthorized } },
    } });
    const held = client.mutate(edit({ title: "after refresh" }));
    await settle();
    document.dispatchEvent(new Event("visibilitychange"));
    await held;
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls.map(([, init]) => init.keepalive)).toEqual([true, true]);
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
    )).toEqual(["merge", "merge", "replace", "insert", "delete", 500, "delete"]);
  });
});

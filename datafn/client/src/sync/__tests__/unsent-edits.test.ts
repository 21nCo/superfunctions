import { afterEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import type { DatafnSchema } from "@datafn/core";
import { IndexedDbStorageAdapter } from "../../adapters/indexedDbStorage.js";
import { MemoryStorageAdapter } from "../../adapters/memoryStorage.js";
import { EventBus } from "../../events/bus.js";
import { createDatafnSyncStatusController } from "../status.js";
import type { DatafnStorageAdapter } from "../../storage.js";
import { SyncEngine } from "../engine.js";
import { DefaultHttpTransport } from "../../transport/http.js";

const HOUR = 60 * 60 * 1000;
const now = Date.parse("2027-01-10T00:00:00Z");
const clientId = "test-client";
const schema: DatafnSchema = {
  version: 1,
  resources: [{ name: "task", version: 1, fields: [{ name: "title", type: "string", required: false }] }],
};
let databases = 0;
const make = {
  memory: () => new MemoryStorageAdapter(["task"]) as DatafnStorageAdapter,
  IndexedDB: () => IndexedDbStorageAdapter.create({ dbName: `test-unsent-${++databases}`, schema }) as DatafnStorageAdapter,
};

const engines: SyncEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

async function setup(kind: keyof typeof make, clock = { now }) {
  const storage = make[kind]();
  const push = vi.fn(async (payload: { mutations: Array<{ mutationId: string }> }) =>
    ({ ok: true, result: { ok: true, applied: payload.mutations.map(({ mutationId }) => mutationId) } }));
  const query = vi.fn().mockResolvedValue({ ok: true, result: { data: [{ id: "task:1", title: "server copy" }] } });
  const engine = new SyncEngine(storage, { push, query } as never, new EventBus(), clientId, schema, {
    pushMaxRetries: 0, pushRetryBackoff: { baseDelayMs: 20, jitterMs: 0 },
  }, [], () => clock.now);
  vi.spyOn(engine, "pullNow").mockResolvedValue();
  engines.push(engine);
  /** `sentAt: undefined` leaves the mark off, as an entry queued by an older client has none. */
  const enqueue = async (age: number, sentAt?: number | null, mutationId = "test-edit") => {
    await storage.upsertRecord("task", { id: "task:1", title: "local edit" });
    await storage.changelogAppend({
      clientId, mutationId, timestampMs: clock.now - age,
      mutation: { clientId, resource: "task", version: 1, operation: "merge", id: "task:1", record: { id: "task:1", title: "local edit" } },
      ...(sentAt !== undefined && { sentAt }),
    } as never);
  };
  const sentIds = () => push.mock.calls.flatMap(([payload]) => payload.mutations.map(({ mutationId }) => mutationId));
  return { storage, push, query, engine, enqueue, sentIds, clock };
}

describe.each(Object.keys(make) as Array<keyof typeof make>)("unsent offline edits on %s storage", (kind) => {
  it("sends an edit that was never sent after reconnecting, however old it is", async () => {
    const { storage, engine, enqueue, sentIds, query } = await setup(kind);
    await enqueue(13 * HOUR, null);
    await engine.processPush();
    expect(sentIds()).toEqual(["test-edit"]);
    expect(query).not.toHaveBeenCalled();
    expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "local edit" });
    expect((await storage.changelogList({ includeDeferred: true })).filter((entry) => !entry.settled)).toEqual([]);
  });

  it("keeps an edit that was never sent while the retry age passes without a connection", async () => {
    const { storage, engine, enqueue, sentIds, clock } = await setup(kind);
    await enqueue(HOUR, null);
    clock.now = now + 30 * HOUR;
    await engine.processPush();
    expect(sentIds()).toEqual(["test-edit"]);
    expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "local edit" });
  });

  it("stores when an edit was first sent before the request leaves, and expires it by age from then", async () => {
    const { storage, push, engine, enqueue, clock } = await setup(kind);
    await enqueue(2 * HOUR, null);
    push.mockRejectedValueOnce(new Error("lost acknowledgement"));
    await engine.processPush();
    const [sent] = await storage.changelogList({ includeDeferred: true });
    expect(sent.sentAt).toBe(now);
    expect(sent.settled).toBeFalsy();
    // Its age counts from the first send, not from when it was written.
    clock.now = now + 11 * HOUR;
    expect(await engine.listHeldEdits()).toEqual([]);
    clock.now = now + 13 * HOUR;
    push.mockClear();
    await engine.processPush();
    expect(push).not.toHaveBeenCalled();
    // Expired, so repair replaces its row with the server copy and clears it.
    expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "server copy" });
    expect((await storage.changelogList({ includeDeferred: true })).filter((entry) => !entry.settled)).toEqual([]);
  });

  it("resends an edit with no sent mark that is younger than the retry age", async () => {
    const { storage, engine, enqueue, sentIds } = await setup(kind);
    await enqueue(HOUR);
    await engine.processPush();
    expect(sentIds()).toEqual(["test-edit"]);
    expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "local edit" });
  });

  it("keeps expiring by queued age on an adapter that cannot store the sent mark", async () => {
    const { storage, engine, enqueue, push } = await setup(kind);
    (storage as { changelogUpdate?: unknown }).changelogUpdate = undefined;
    await enqueue(13 * HOUR, null);
    await engine.processPush();
    expect(push).not.toHaveBeenCalled();
    expect((await storage.changelogList({ includeDeferred: true })).filter((entry) => !entry.settled && !entry.repairPending)).toEqual([]);
  });

  it("does not mark an edit as sent when the request fails before it leaves", async () => {
    const { storage, engine, enqueue, clock } = await setup(kind);
    const fetchSpy = vi.fn();
    const transport = new DefaultHttpTransport("https://example.test", {
      fetch: fetchSpy as never, auth: { getRequestHeaders: async () => { throw new Error("token refresh failed"); } } as never,
    });
    (engine as unknown as { remote: unknown }).remote = transport;
    await enqueue(HOUR, null);
    await engine.processPush();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await storage.changelogList({ includeDeferred: true }))[0].sentAt).toBeNull();
    clock.now = now + 30 * HOUR;
    await engine.processPush();
    expect((await storage.changelogList({ includeDeferred: true })).filter((entry) => !entry.repairPending && !entry.settled)).toHaveLength(1);
  });

  it("keeps an older client's edit bounded by its queued time when the new client sends it", async () => {
    const { storage, push, engine, enqueue, clock, sentIds } = await setup(kind);
    await enqueue(11 * HOUR);
    push.mockRejectedValue(new Error("lost acknowledgement"));
    await engine.processPush();
    expect(sentIds()).toEqual(["test-edit"]);
    // The first send by this client does not restart the clock, so it is held at the queued-time limit.
    expect((await storage.changelogList({ includeDeferred: true }))[0].sentAt).toBeUndefined();
    clock.now = now + 2 * HOUR;
    push.mockClear();
    await engine.processPush();
    expect(push).not.toHaveBeenCalled();
    expect(await engine.listHeldEdits()).toEqual([expect.objectContaining({ mutationId: "test-edit" })]);
    expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "local edit" });
  });

  it("does not report held edits for an adapter that cannot store the sent mark", async () => {
    const { storage, enqueue, clock } = await setup(kind);
    (storage as { changelogUpdate?: unknown }).changelogUpdate = undefined;
    await enqueue(13 * HOUR);
    const controller = createDatafnSyncStatusController({ mode: "sync", storage, getTimestamp: () => clock.now });
    expect(await controller.refreshStatus()).toMatchObject({ needsReview: 0 });
    controller.dispose();
  });

  describe("an edit with no sent mark that is older than the retry age", () => {
    it("is kept, not sent, and listed as needing review", async () => {
      const { storage, push, engine, enqueue } = await setup(kind);
      await enqueue(13 * HOUR);
      await engine.processPush();
      await engine.processPush();
      expect(push).not.toHaveBeenCalled();
      expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "local edit" });
      const journal = await storage.changelogList({ includeDeferred: true });
      expect(journal).toEqual([expect.objectContaining({ mutationId: "test-edit" })]);
      expect(journal[0].settled).toBeFalsy();
      expect(journal[0].repairPending).toBeFalsy();
      expect(await engine.listHeldEdits()).toEqual([expect.objectContaining({ mutationId: "test-edit" })]);
    });

    it("shows in the status count", async () => {
      const { storage, enqueue, clock } = await setup(kind);
      await enqueue(13 * HOUR);
      await enqueue(HOUR, null, "test-never-sent");
      const controller = createDatafnSyncStatusController({ mode: "sync", storage, getTimestamp: () => clock.now });
      expect(await controller.refreshStatus()).toMatchObject({ pendingChanges: 2, needsReview: 1 });
      controller.dispose();
    });

    it("holds later edits to the same record behind it and lets independent edits send", async () => {
      const { storage, engine, enqueue, sentIds } = await setup(kind);
      await enqueue(13 * HOUR);
      await storage.changelogAppend({
        clientId, mutationId: "test-same-record", timestampMs: now, sentAt: null,
        mutation: { clientId, resource: "task", version: 1, operation: "merge", id: "task:1", record: { id: "task:1", title: "next" } },
      } as never);
      await storage.changelogAppend({
        clientId, mutationId: "test-other-record", timestampMs: now, sentAt: null,
        mutation: { clientId, resource: "task", version: 1, operation: "merge", id: "task:2", record: { id: "task:2", title: "other" } },
      } as never);
      await engine.processPush();
      expect(sentIds()).toEqual(["test-other-record"]);
    });

    it("rejects an unknown action without touching the journal", async () => {
      const { engine, enqueue } = await setup(kind);
      await enqueue(13 * HOUR);
      await expect(engine.resolveHeldEdits("retry" as never)).rejects.toThrow("Unknown held edit action");
      expect(await engine.listHeldEdits()).toHaveLength(1);
    });

    it("is sent when the app resends it, and then counts its age from that send", async () => {
      const { storage, engine, enqueue, sentIds } = await setup(kind);
      await enqueue(13 * HOUR);
      expect(await engine.resolveHeldEdits("send", ["test-other"])).toBe(0);
      expect(await engine.resolveHeldEdits("send")).toBe(1);
      await vi.waitFor(() => expect(sentIds()).toEqual(["test-edit"]));
      expect(await engine.listHeldEdits()).toEqual([]);
      expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "local edit" });
    });

    it("is dropped when the app discards it, and the server copy replaces its rows", async () => {
      const { storage, push, query, engine, enqueue } = await setup(kind);
      await enqueue(13 * HOUR);
      expect(await engine.resolveHeldEdits("discard")).toBe(1);
      await vi.waitFor(async () => expect(await storage.getRecord("task", "task:1")).toMatchObject({ title: "server copy" }));
      expect(push).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalled();
      expect(await engine.listHeldEdits()).toEqual([]);
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import type { DatafnSchema } from "@datafn/core";
import { IndexedDbStorageAdapter } from "../src/adapters/indexedDbStorage.js";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
import { createDatafnClient, type DatafnClient } from "../src/client.js";
import type { DatafnStorageAdapter } from "../src/storage.js";
import { SyncEngine } from "../src/sync/engine.js";
import { EventBus } from "../src/events/bus.js";
import type { DatafnRemoteAdapter } from "../src/client.js";
import { handleOfflineMutation } from "../src/offline/mutate.js";

const start = Date.parse("2027-01-10T00:00:00Z");
const maxAge = 1_000;
const schema: DatafnSchema = {
  version: 1,
  resources: [
    { name: "task", version: 1, fields: [{ name: "title", type: "string" }, { name: "projectId", type: "string", nullable: true }] },
    { name: "project", version: 1, fields: [{ name: "name", type: "string" }] },
    { name: "label", version: 1, fields: [{ name: "name", type: "string" }] },
  ],
  relations: [
    { from: "task", to: "project", type: "many-one", relation: "project", inverse: "tasks", fkField: "projectId", onDelete: "restrict" },
  ],
};

let databases = 0;
const make = {
  memory: () => new MemoryStorageAdapter() as DatafnStorageAdapter,
  IndexedDB: () => IndexedDbStorageAdapter.create({ dbName: `test-repair-cases-${++databases}`, schema }) as DatafnStorageAdapter,
};
const kinds = Object.keys(make) as Array<keyof typeof make>;

const clients: DatafnClient<DatafnSchema>[] = [];
async function setup(kind: keyof typeof make, clock = { now: start }) {
  const target = make[kind]();
  const sent: Array<Record<string, unknown>> = [];
  const push = vi.fn(async (payload: { mutations: Array<{ mutationId: string }> }) => {
    sent.push(...payload.mutations);
    return { ok: true, result: { ok: true, applied: payload.mutations.map(({ mutationId }) => mutationId) } };
  });
  const remote = {
    push, query: vi.fn().mockResolvedValue({ ok: true, result: { data: [] } }),
    clone: vi.fn(), pull: vi.fn().mockResolvedValue({ ok: true, result: { ok: true, records: {}, deleted: {}, cursors: {} } }),
  };
  const client = createDatafnClient({
    schema, storage: target, clientId: "test-client", getTimestamp: () => clock.now,
    sync: { mode: "sync", offlinability: true, pushMaxAgeMs: maxAge, remoteAdapter: remote as unknown as DatafnRemoteAdapter },
  });
  clients.push(client as never);
  for (const resource of ["task", "project", "label"]) {
    await target.setHydrationState(resource, "hydrating");
    await target.setHydrationState(resource, "ready");
  }
  return { target, client, push, sent, clock, remote };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.destroy().catch(() => {});
  vi.useRealTimers();
});

describe.each(kinds)("offline repair cases on %s storage", (kind) => {
  it("keeps the original send deadline of a refused mutation ID after outbox cleanup", async () => {
    const { target, client, sent, clock } = await setup(kind);
    const edit = { resource: "task", operation: "merge", id: "task:retry", mutationId: "test-retry-id", record: { title: "retry" } };
    const merge = target.mergeRecord.bind(target);
    target.mergeRecord = async (resource, id) => {
      await target.getRecord(resource, id);
      throw new Error("test optimistic write refused");
    };
    await expect(client.mutate(edit)).rejects.toThrow("test optimistic write refused");
    target.mergeRecord = merge;

    // An unrelated write is sent and its settled entry is cleaned up behind the refusal.
    clock.now = start + 300;
    await client.mutate({ resource: "task", operation: "merge", id: "task:other", mutationId: "test-other-id", record: { title: "other" } });
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-other-id"]));
    await vi.waitFor(async () => expect((await target.changelogList({ includeDeferred: true })).map(({ mutationId }) => mutationId)).toEqual(["test-retry-id"]));

    clock.now = start + 600;
    await client.mutate(edit);
    const [retried] = await target.changelogList({ includeDeferred: true });
    expect(retried).toMatchObject({ mutationId: "test-retry-id", timestampMs: start, staging: false });
    expect(retried.settled).toBeFalsy();
  });

  it("never sends a retry of a refused mutation ID after its original deadline", async () => {
    const { target, client, sent, clock } = await setup(kind);
    const edit = { resource: "task", operation: "merge", id: "task:late", mutationId: "test-late-id", record: { title: "late" } };
    const merge = target.mergeRecord.bind(target);
    target.mergeRecord = async (resource, id) => {
      await target.getRecord(resource, id);
      throw new Error("test optimistic write refused");
    };
    await expect(client.mutate(edit)).rejects.toThrow("test optimistic write refused");
    target.mergeRecord = merge;
    clock.now = start + 300;
    await client.mutate({ resource: "task", operation: "merge", id: "task:other", mutationId: "test-other-id", record: { title: "other" } });
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    clock.now = start + maxAge + 500;
    await client.mutate(edit);
    await client.sync.schedulePush();
    await vi.waitFor(async () => expect(await target.changelogList({ includeDeferred: true })).toEqual([
      expect.objectContaining({ mutationId: "test-late-id", repairPending: true }),
    ]));
    expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-other-id"]);
  });
});

describe.each(kinds)("outbox fences on %s storage", (kind) => {
  it("holds a restricted parent delete behind an expired foreign-key clear and lets independent edits send", async () => {
    const { target, client, sent, clock } = await setup(kind);
    await target.upsertRecord("project", { id: "project:1", name: "parent" });
    await target.upsertRecord("project", { id: "project:2", name: "other parent" });
    await target.upsertRecord("task", { id: "task:1", title: "child", projectId: "project:1" });
    await client.mutate({ resource: "task", operation: "merge", id: "task:1", mutationId: "test-clear-fk", record: { projectId: null } });
    expect(await target.changelogList()).toEqual([expect.objectContaining({ unlinks: [JSON.stringify(["project", "project:1"])] })]);

    clock.now = start + maxAge + 100;
    await client.mutate({ resource: "project", operation: "delete", id: "project:1", mutationId: "test-delete-parent" });
    await client.mutate({ resource: "label", operation: "merge", id: "label:1", mutationId: "test-independent", record: { name: "independent" } });
    await client.mutate({ resource: "project", operation: "delete", id: "project:2", mutationId: "test-delete-other-parent" });
    await client.sync.schedulePush();
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-independent", "test-delete-other-parent"]));
    const journal = await target.changelogList({ includeDeferred: true });
    expect(journal.find(({ mutationId }) => mutationId === "test-clear-fk")).toMatchObject({ repairPending: true });
    const held = journal.find(({ mutationId }) => mutationId === "test-delete-parent");
    expect(held).toBeDefined();
    expect(held!.settled).toBeFalsy();
  });
});

describe.each(kinds)("outbox status on %s storage", (kind) => {
  it("counts deferred and repair-pending edits as pending and caps the count", async () => {
    const { target, client, clock } = await setup(kind);
    await client.mutate({ resource: "task", operation: "merge", id: "task:deferred", record: { title: "typing" }, debounceKey: "task:deferred", debounceMs: 60_000 });
    const status = await client.sync.refreshStatus();
    expect(status.pendingChanges).toBe(1);

    const settled = await target.changelogAppend({ clientId: "test-client", mutationId: "test-settled", mutation: { resource: "task", id: "task:s", operation: "merge" }, timestampMs: start });
    await target.changelogUpdate!([{ seq: settled.seq, settled: true }]);
    const refused = await target.changelogAppend({ clientId: "test-client", mutationId: "test-refused", mutation: { resource: "task", id: "task:r", operation: "merge" }, timestampMs: start - 10 });
    await target.changelogUpdate!([{ seq: refused.seq, repairPending: true }]);
    expect((await client.sync.refreshStatus()).pendingChanges).toBe(2);
    void clock;
  });
});

describe.each(kinds)("bound storage wrappers on %s storage", (kind) => {
  it("keeps an entry unsendable until its optimistic record is committed", async () => {
    const { target, client } = await setup(kind);
    const update = target.changelogUpdate!.bind(target);
    const committedAtRelease: Array<boolean> = [];
    // A wrapper bound to the live adapter writes the journal outside the scoped copy.
    target.changelogUpdate = async (updates) => {
      if (updates.some((entry) => entry.staging === false)) {
        committedAtRelease.push((await target.getRecord("task", "task:bound")) !== null);
      }
      await update(updates);
    };

    await client.mutate({ resource: "task", operation: "merge", id: "task:bound", record: { title: "bound" } });

    expect(committedAtRelease).toEqual([true]);
    expect(await target.changelogList({ includeDeferred: true })).toEqual([expect.objectContaining({ staging: false })]);
  });

  it("does not leave an orphan staging entry when a wrapper persists the row and then rejects the append", async () => {
    const { target, client, sent } = await setup(kind);
    const append = target.changelogAppend.bind(target);
    let rejectNext = true;
    target.changelogAppend = async (entry, options) => {
      const persisted = await append(entry, options);
      if (rejectNext) { rejectNext = false; throw new Error("test append rejected after persistence"); }
      return persisted;
    };
    const record = { resource: "task", operation: "merge", id: "task:orphan" };

    await expect(client.mutate({ ...record, mutationId: "test-orphan", record: { title: "first" } })).rejects.toThrow("test append rejected");
    expect((await target.changelogList({ includeDeferred: true })).filter(({ staging, settled }) => staging && !settled)).toEqual([]);

    await client.mutate({ ...record, mutationId: "test-after-orphan", record: { title: "second" } });
    await client.sync.schedulePush();
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-after-orphan"]));
  });

  it("does not retain repair work when a pull changes an unrelated record during a refused write", async () => {
    const { target, client, remote, sent } = await setup(kind);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    target.mergeRecord = async () => {
      await gate;
      throw new Error("test scoped write refused");
    };
    remote.pull.mockResolvedValue({ ok: true, result: {
      ok: true, records: { label: [{ id: "label:pulled", name: "pulled" }] }, deleted: {}, cursors: { label: "1" },
    } });

    const refused = client.mutate({ resource: "task", operation: "merge", id: "task:refused", mutationId: "test-refused", record: { title: "refused" } });
    await vi.waitFor(async () => expect(await target.changelogList({ includeDeferred: true })).toHaveLength(1));
    const pulling = client.sync.pull({ clientId: "test-client", cursors: { label: "0" }, tables: ["label"] });
    // An unlocked pull would apply now, while the refused write is still in its scope.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await expect(refused).rejects.toThrow("test scoped write refused");
    await pulling;
    expect(await target.getRecord("label", "label:pulled")).toMatchObject({ name: "pulled" });

    const [refusal] = await target.changelogList({ includeDeferred: true });
    expect(refusal.repairPending).toBeFalsy();
    expect(refusal).toMatchObject({ settled: true });
    target.mergeRecord = Object.getPrototypeOf(target).mergeRecord;
    await client.mutate({ resource: "task", operation: "merge", id: "task:refused", mutationId: "test-later", record: { title: "later" } });
    await client.sync.schedulePush();
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-later"]));
  });

  it("reports the repair requirement when a retry reuses a repair-only entry", async () => {
    const { target, client, sent } = await setup(kind);
    const edit = { resource: "task", operation: "merge", id: "task:partial", mutationId: "test-partial", record: { title: "partial" } };
    const merge = target.mergeRecord.bind(target);
    target.mergeRecord = async (resource, id, partial, options) => {
      await merge(resource, id, partial, options);
      throw new Error("test write rejected after changing the record");
    };
    await expect(client.mutate(edit)).rejects.toThrow("test write rejected");
    target.mergeRecord = merge;
    const [kept] = await target.changelogList({ includeDeferred: true });
    // Only the memory adapter reports live writes, so only it retains repair work here.
    const repairOnly = kept.repairPending === true;

    const retried = await client.mutate(edit).then((result) => result, (error) => error);

    if (repairOnly) expect(retried).toMatchObject({ code: "CONFLICT" });
    else expect(retried).toMatchObject({ ok: true });
    await client.sync.schedulePush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.map(({ mutationId }) => mutationId)).toEqual(repairOnly ? [] : ["test-partial"]);
  });
});

describe.each(kinds)("storage lifetime on %s storage", (kind) => {
  const taskMutation = (id: string, mutationId: string) => ({
    clientId: "test-client", mutationId, timestampMs: start,
    mutation: { clientId: "test-client", resource: "task", version: 1, operation: "merge", id, record: { title: "queued" } },
  });

  it("does not settle a replacement entry after a local clear reuses its sequence and mutation ID", async () => {
    const target = make[kind]();
    let reply!: (response: unknown) => void;
    const push = vi.fn(() => new Promise((resolve) => { reply = resolve; }));
    const engine = new SyncEngine(target, { push, query: vi.fn() } as unknown as DatafnRemoteAdapter, new EventBus(), "test-client", schema,
      { pushMaxAgeMs: 60_000 }, [], () => start);
    try {
      await target.changelogAppend(taskMutation("task:1", "test-reused-id"));
      const sending = engine.processPush();
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
      await engine.clearLocalStorage();
      await target.changelogAppend(taskMutation("task:1", "test-reused-id"));
      reply({ ok: true, result: { ok: true, applied: ["test-reused-id"] } });
      await sending;
      expect(await target.changelogList()).toEqual([expect.objectContaining({ mutationId: "test-reused-id" })]);
      expect((await target.changelogList())[0].settled).toBeFalsy();
    } finally {
      engine.stop();
    }
  });

  it("drops a debounced edit when the client is cleared and publishes no success for it", async () => {
    const { target, client } = await setup(kind);
    const applied = vi.fn();
    client.subscribe(applied);
    await client.mutate({ resource: "task", operation: "merge", id: "task:typing", record: { title: "typing" }, debounceKey: "task:typing", debounceMs: 30 });
    expect(await target.changelogList({ includeDeferred: true })).toHaveLength(1);

    await client.clear();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(await target.changelogList({ includeDeferred: true })).toEqual([]);
    expect(applied).not.toHaveBeenCalledWith(expect.objectContaining({ type: "mutation_applied" }));
  });

  it("keeps shared storage open until the last client using it is destroyed", async () => {
    const target = make[kind]();
    const close = vi.spyOn(target, "close");
    const build = (clientId: string) => createDatafnClient({
      schema, storage: target, clientId, sync: { mode: "sync", offlinability: true, remoteAdapter: { push: vi.fn(), query: vi.fn() } as never },
    });
    const first = build("test-first");
    const second = build("test-second");
    await first.destroy();
    expect(close).not.toHaveBeenCalled();
    await second.destroy();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not close storage that a newer client takes while the older client's close is pending", async () => {
    const target = make[kind]();
    await target.setHydrationState("task", "hydrating");
    await target.setHydrationState("task", "ready");
    const close = vi.spyOn(target, "close");
    let reply!: (response: unknown) => void;
    const push = vi.fn(() => new Promise((resolve) => { reply = resolve; }));
    const build = (clientId: string) => createDatafnClient({
      schema, storage: target, clientId,
      sync: { mode: "sync", offlinability: true, remoteAdapter: { push, query: vi.fn() } as never },
    });
    const older = build("test-older");
    await older.mutate({ resource: "task", operation: "merge", id: "task:1", record: { title: "queued" } });
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    await older.destroy();
    const newer = build("test-newer");
    reply({ ok: true, result: { ok: true, applied: [] } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(close).not.toHaveBeenCalled();
    await newer.destroy();
  });
});

describe.each(kinds)("callback isolation on %s storage", (kind) => {
  it("lets a debounced KV write run a hook that writes again without blocking the queue or teardown", async () => {
    const target = make[kind]();
    let nested = 0;
    const holder: { client?: DatafnClient<DatafnSchema> } = {};
    const client = createDatafnClient({
      schema, storage: target, clientId: "test-hooks",
      sync: { mode: "sync", offlinability: true, remoteAdapter: { push: vi.fn(), query: vi.fn() } as never },
      plugins: [{
        name: "test-nested-write", runsOn: ["client"],
        async afterMutation() {
          if (nested++ > 0) return;
          await holder.client!.mutate({ resource: "task", operation: "merge", id: "task:nested", record: { title: "nested" }, debounceKey: "nested", debounceMs: 10 });
        },
      }],
    } as never);
    holder.client = client as never;
    for (const resource of ["task", "project", "label", "kv"]) {
      await target.setHydrationState(resource, "hydrating");
      await target.setHydrationState(resource, "ready");
    }

    const result = await Promise.race([
      client.kv.set("hooked", 1, { debounceMs: 10 }),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 1_000)),
    ]);
    expect(result).toEqual({ ok: true, key: "hooked" });
    await vi.waitFor(async () => expect(await target.getRecord("task", "task:nested")).toMatchObject({ title: "nested" }));
    const destroyed = await Promise.race([
      client.destroy().then(() => "destroyed"),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 1_000)),
    ]);
    expect(destroyed).toBe("destroyed");
  });
});

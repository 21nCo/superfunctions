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
import { markSent } from "../src/sync/__tests__/sentOfflineMutation.js";
import { detachedByRelate, detachedParents } from "../src/sync/outboxOrdering.js";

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
  memory: (_for?: DatafnSchema) => new MemoryStorageAdapter() as DatafnStorageAdapter,
  IndexedDB: (forSchema: DatafnSchema = schema) => IndexedDbStorageAdapter.create({ dbName: `test-repair-cases-${++databases}`, schema: forSchema }) as DatafnStorageAdapter,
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

/** Makes the live adapter refuse the next optimistic merge, as a failing storage wrapper would. */
function refuseMerges(target: DatafnStorageAdapter) {
  const merge = target.mergeRecord.bind(target);
  target.mergeRecord = async (resource, id) => {
    await target.getRecord(resource, id);
    throw new Error("test optimistic write refused");
  };
  return () => { target.mergeRecord = merge; };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.destroy().catch(() => {});
  vi.useRealTimers();
});

describe.each(kinds)("offline repair cases on %s storage", (kind) => {
  it("keeps the original send deadline of a refused mutation ID after outbox cleanup", async () => {
    const { target, client, sent, clock } = await setup(kind);
    const edit = { resource: "task", operation: "merge", id: "task:retry", mutationId: "test-retry-id", record: { title: "retry" } };
    const restore = refuseMerges(target);
    await expect(client.mutate(edit)).rejects.toThrow("test optimistic write refused");
    restore();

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
    const restore = refuseMerges(target);
    await expect(client.mutate(edit)).rejects.toThrow("test optimistic write refused");
    restore();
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
    await markSent(target);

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
    const rejection = expect(refused).rejects.toThrow("test scoped write refused");
    let pulling!: Promise<unknown>;
    try {
      await vi.waitFor(async () => expect(await target.changelogList({ includeDeferred: true })).toHaveLength(1));
      pulling = client.sync.pull({ clientId: "test-client", cursors: { label: "0" }, tables: ["label"] });
      // An unlocked pull would apply now, while the refused write is still in its scope.
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      // The gated write ends, so a failed assertion cannot leave teardown waiting behind it.
      release();
    }
    await rejection;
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

  it("keeps a committed edit as repair work when releasing its staging fails", async () => {
    const { target, client, remote } = await setup(kind);
    remote.query.mockImplementation(() => new Promise(() => {}));
    const update = target.changelogUpdate!.bind(target);
    let failures = 2;
    target.changelogUpdate = async (updates) => {
      if (failures > 0 && updates.some((entry) => entry.staging === false)) { failures--; throw new Error("test release failed"); }
      return update(updates);
    };

    await expect(client.mutate({ resource: "task", operation: "merge", id: "task:released", mutationId: "test-release", record: { title: "x" } }))
      .rejects.toThrow("test release failed");

    expect(await target.getRecord("task", "task:released")).toMatchObject({ title: "x" });
    expect(await target.changelogList({ includeDeferred: true })).toEqual([
      expect.objectContaining({ mutationId: "test-release", repairPending: true, staging: false }),
    ]);
  });

  it("does not settle a committed edit when the repair marker cannot be stored either", async () => {
    const { target, client } = await setup(kind);
    const update = target.changelogUpdate!.bind(target);
    target.changelogUpdate = async (updates) => {
      if (updates.some((entry) => entry.staging === false)) throw new Error("test update failed");
      return update(updates);
    };

    await expect(client.mutate({ resource: "task", operation: "merge", id: "task:stuck", mutationId: "test-stuck", record: { title: "x" } }))
      .rejects.toThrow("test update failed");

    const [entry] = await target.changelogList({ includeDeferred: true });
    expect(entry).toMatchObject({ mutationId: "test-stuck", staging: true });
    expect(entry.settled).toBeFalsy();
  });

  it.each(["local-first", "fallback after a failed remote write"] as const)("starts a pass for repair work a failed release leaves behind (%s), with no push interval", async (path) => {
    const { target, client, remote } = await setup(kind);
    if (path !== "local-first") {
      // The table is not hydrated, so the write goes to the server first and falls back offline.
      await target.clearAll();
      remote.mutation = vi.fn().mockRejectedValue(Object.assign(new Error("offline"), { code: "TRANSPORT_ERROR" }));
    }
    const update = target.changelogUpdate!.bind(target);
    let failures = 2;
    target.changelogUpdate = async (updates) => {
      if (failures > 0 && updates.some((entry) => entry.staging === false)) { failures--; throw new Error("test release failed"); }
      return update(updates);
    };
    remote.clone.mockImplementation(async ({ page: { table } }: { page: { table: string } }) => ({
      ok: true, result: { ok: true, completePage: true, data: { [table]: [] }, cursors: { [table]: "1" }, next: { [table]: null } },
    }));

    await expect(client.mutate({ resource: "task", operation: "merge", id: "task:idle", mutationId: "test-idle", record: { title: "x" } }))
      .rejects.toThrow("test release failed");

    await vi.waitFor(async () => expect(await target.changelogList({ includeDeferred: true })).toEqual([]));
    expect(await target.getRecord("task", "task:idle")).toBeNull();
  });

  it("publishes an edit after one failed staging release", async () => {
    const { target, client } = await setup(kind);
    const update = target.changelogUpdate!.bind(target);
    let failures = 1;
    target.changelogUpdate = async (updates) => {
      if (failures > 0 && updates.some((entry) => entry.staging === false)) { failures--; throw new Error("test release failed"); }
      return update(updates);
    };

    await client.mutate({ resource: "task", operation: "merge", id: "task:released", mutationId: "test-release", record: { title: "x" } });

    expect((await target.changelogList({ includeDeferred: true }))[0]).toMatchObject({ mutationId: "test-release", staging: false });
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

const orderingSchema: DatafnSchema = {
  version: 1,
  resources: [
    { name: "project", version: 1, fields: [{ name: "name", type: "string" }] },
    { name: "task", version: 1, fields: [{ name: "title", type: "string" }, { name: "projectId", type: "string", nullable: true }] },
    { name: "item", version: 1, fields: [{ name: "title", type: "string" }, { name: "projectId", type: "string", nullable: true, default: "project:1" }] },
    { name: "thread", version: 1, fields: [{ name: "name", type: "string" }] },
    { name: "comment", version: 1, fields: [{ name: "body", type: "string" }, { name: "threadId", type: "string", nullable: true }] },
  ],
  relations: [
    { from: "task", to: "project", type: "many-one", relation: "project", inverse: "tasks", fkField: "projectId", onDelete: "cascade" },
    { from: "item", to: "project", type: "many-one", relation: "project", inverse: "items", fkField: "projectId", onDelete: "cascade" },
    { from: "comment", to: "thread", type: "many-one", relation: "thread", inverse: "comments", fkField: "threadId", onDelete: "restrict" },
  ],
};

async function setupOrdering(storageKind: keyof typeof make, clock = { now: start }) {
  const target = make[storageKind](orderingSchema);
  const sent: Array<Record<string, unknown>> = [];
  const push = vi.fn(async (payload: { mutations: Array<{ mutationId: string }> }) => {
    sent.push(...payload.mutations);
    return { ok: true, result: { ok: true, applied: payload.mutations.map(({ mutationId }) => mutationId) } };
  });
  const client = createDatafnClient({
    schema: orderingSchema, storage: target, clientId: "test-client", getTimestamp: () => clock.now,
    sync: { mode: "sync", offlinability: true, pushMaxAgeMs: maxAge, remoteAdapter: { push, query: vi.fn(), clone: vi.fn(), pull: vi.fn() } as never },
  });
  clients.push(client as never);
  for (const resource of ["task", "item", "project", "thread", "comment", "kv"]) {
    await target.setHydrationState(resource, "hydrating");
    await target.setHydrationState(resource, "ready");
  }
  return { target, client, push, sent, clock };
}

describe.each(kinds)("outbox ordering on %s storage", (kind) => {
  const append = (storage: DatafnStorageAdapter, mutationId: string, mutation: Record<string, unknown>, age = 0, extra: Record<string, unknown> = {}) =>
    storage.changelogAppend({
      clientId: "test-client", mutationId, timestampMs: start - age, ...extra,
      mutation: { clientId: "test-client", version: 1, operation: "merge", ...mutation },
    });
  const engineFor = (storage: DatafnStorageAdapter, remote: Record<string, unknown>, plugins: unknown[] = [], config: Record<string, unknown> = {}) => {
    const engine = new SyncEngine(storage, remote as unknown as DatafnRemoteAdapter, new EventBus(), "test-client", orderingSchema,
      { pushMaxAgeMs: maxAge, pushMaxRetries: 0, ...config } as never, plugins as never, () => start);
    engines.push(engine);
    return engine;
  };
  const engines: SyncEngine[] = [];
  afterEach(() => { for (const engine of engines.splice(0)) engine.stop(); });
  const sentIds = (push: ReturnType<typeof vi.fn>) => push.mock.calls.flatMap(([payload]) =>
    (payload as { mutations: Array<{ mutationId: string }> }).mutations.map(({ mutationId }) => mutationId));

  it("acknowledges only the mutations a beforeSync hook let travel", async () => {
    const storage = make[kind](orderingSchema);
    await append(storage, "test-sent", { resource: "thread", id: "thread:a", record: { name: "a" } });
    await append(storage, "test-withheld", { resource: "thread", id: "thread:b", record: { name: "b" } });
    const push = vi.fn(async () => ({ ok: true, result: { ok: true } }));
    const engine = engineFor(storage, { push }, [{
      name: "test-withhold", runsOn: ["client"],
      beforeSync: (_ctx: unknown, phase: string, payload: { mutations: unknown[] }) =>
        phase === "push" ? { ...payload, mutations: payload.mutations.slice(0, 1) } : payload,
    }]);

    await engine.processPush();

    expect(sentIds(push)).toEqual(["test-sent"]);
    expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(["test-withheld"]);
  });

  it("restores the regular push interval after a backoff pass finds nothing eligible", async () => {
    const storage = make[kind](orderingSchema);
    await append(storage, "test-failing", { resource: "thread", id: "thread:a", record: { name: "a" } }, 0, { timestampMs: start });
    const push = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ok: true, result: { ok: true } });
    const engine = engineFor(storage, { push }, [], {
      pushInterval: 20, pushMaxAgeMs: 60_000, pushRetryBackoff: { baseDelayMs: 5, jitterMs: 0 }, pushIntervalBackoff: { jitterMs: 0 },
    });
    await engine.processPush();
    expect(push).toHaveBeenCalledTimes(1);

    // The edit disappears (for example a peer sent it), so the backoff pass has nothing to do.
    const passes = vi.spyOn(engine, "processPush");
    await storage.changelogAck({ throughSeq: (await storage.changelogList())[0].seq });
    await vi.waitFor(() => expect(passes).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await append(storage, "test-later", { resource: "thread", id: "thread:b", record: { name: "b" } }, 0, { timestampMs: start });
    await vi.waitFor(() => expect(sentIds(push)).toContain("test-later"), { timeout: 2_000 });
  });

  it("reads independent delete targets together", async () => {
    const storage = make[kind](orderingSchema);
    for (const id of ["thread:a", "thread:b", "thread:c"]) await append(storage, `test-delete-${id}`, { resource: "thread", id, operation: "delete" });
    let active = 0;
    let peak = 0;
    const getRecord = storage.getRecord.bind(storage);
    storage.getRecord = async (resource, id) => {
      active++;
      peak = Math.max(peak, active);
      try { await new Promise((resolve) => setTimeout(resolve, 5)); return await getRecord(resource, id); } finally { active--; }
    };
    const engine = engineFor(storage, { push: vi.fn(async () => ({ ok: true, result: { ok: true } })) });

    await engine.processPush();

    expect(peak).toBeGreaterThan(1);
  });

  it("holds an edit to a locally cascaded child behind a withheld delete and sends an unrelated one", async () => {
    const { target, client, sent, clock } = await setupOrdering(kind);
    await target.upsertRecord("project", { id: "project:1", name: "parent" });
    await target.upsertRecord("task", { id: "task:1", title: "child", projectId: "project:1" });
    await client.mutate({ resource: "project", operation: "delete", id: "project:1", mutationId: "test-delete-parent" });
    expect(await target.changelogList()).toEqual([expect.objectContaining({ cascades: [JSON.stringify(["task", "task:1"])] })]);
    await markSent(target);

    clock.now = start + maxAge + 100;
    await client.mutate({ resource: "task", operation: "merge", id: "task:1", mutationId: "test-edit-child", record: { title: "edited" } });
    await client.mutate({ resource: "thread", operation: "merge", id: "thread:1", mutationId: "test-unrelated", record: { name: "unrelated" } });
    await client.sync.schedulePush();
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-unrelated"]));
    const held = (await target.changelogList({ includeDeferred: true })).find(({ mutationId }) => mutationId === "test-edit-child");
    expect(held?.settled).toBeFalsy();
  });

  it("does not hold an edit whose foreign key value matches a repaired record of an unrelated resource", async () => {
    const storage = make[kind](orderingSchema);
    await append(storage, "test-expired-project", { resource: "project", id: "shared:1", record: { name: "expired" } }, maxAge + 10);
    await append(storage, "test-comment", { resource: "comment", id: "comment:1", record: { body: "hi", threadId: "shared:1" } });
    const push = vi.fn(async () => ({ ok: true, result: { ok: true } }));
    const engine = engineFor(storage, { push, clone: vi.fn(), query: vi.fn() });

    await engine.processPush();

    expect(sentIds(push)).toEqual(["test-comment"]);
  });

  it("orders a merge by its creation default only when it will create the row", async () => {
    const storage = make[kind](orderingSchema);
    await storage.upsertRecord("item", { id: "item:existing", title: "existing", projectId: null });
    await append(storage, "test-expired-project", { resource: "project", id: "project:1", record: { name: "expired" } }, maxAge + 10);
    await append(storage, "test-merge-existing", { resource: "item", id: "item:existing", record: { title: "renamed" } }, 0, { creates: false });
    await append(storage, "test-merge-creating", { resource: "item", id: "item:created", record: { title: "created" } }, 0, { creates: true });
    const push = vi.fn(async () => ({ ok: true, result: { ok: true } }));
    const engine = engineFor(storage, { push, clone: vi.fn(), query: vi.fn() });

    await engine.processPush();

    expect(sentIds(push)).toEqual(["test-merge-existing"]);
  });

  it("does not request a pull while handling an expired or cutoff-refused edit, before or after a restart", async () => {
    const storage = make[kind](orderingSchema);
    await append(storage, "test-expired", { resource: "thread", id: "thread:a", record: { name: "a" } }, maxAge + 10);
    await append(storage, "test-refused", { resource: "thread", id: "thread:b", record: { name: "b" } });
    const push = vi.fn(async () => ({ ok: true, result: { ok: false, applied: [], errors: [{
      mutationId: "test-refused", code: "CONFLICT", retryable: false,
      message: "Legacy mutation receipt is beyond the attribution cutoff (legacy-receipt-cutoff)",
    }] } }));
    const remote = { push, query: vi.fn(async () => ({ ok: true, result: { data: [] } })), clone: vi.fn(), pull: vi.fn() };
    const original = engineFor(storage, remote);
    const originalPull = vi.spyOn(original, "pullNow").mockResolvedValue();
    await original.processPush();
    original.stop();
    const restarted = engineFor(storage, remote);
    const restartedPull = vi.spyOn(restarted, "pullNow").mockResolvedValue();
    await restarted.processPush();

    expect(originalPull).not.toHaveBeenCalled();
    expect(restartedPull).not.toHaveBeenCalled();
    expect(remote.pull).not.toHaveBeenCalled();
  });

});

describe.each(kinds)("queries before repair on %s storage", (kind) => {
  it("shows the server's rows to limited and unlimited queries alike while an edit waits for repair", async () => {
    const { target, client, remote } = await setup(kind);
    // While a table is hydrating its queries read the server and overlay local changes.
    await target.setHydrationState("task", "hydrating");
    await target.upsertRecord("task", { id: "task:1", title: "refused optimistic edit" });
    await target.upsertRecord("task", { id: "task:ghost", title: "created by an expired edit" });
    for (const [mutationId, id] of [["test-refused", "task:1"], ["test-ghost", "task:ghost"]]) {
      const entry = await target.changelogAppend({
        clientId: "test-client", mutationId, timestampMs: start - maxAge,
        mutation: { clientId: "test-client", resource: "task", version: 1, operation: "merge", id, record: { title: "x" } },
      });
      await target.changelogUpdate!([{ seq: entry.seq, repairPending: true }]);
    }
    remote.query.mockResolvedValue({ ok: true, result: { data: [{ id: "task:1", title: "server" }] } });

    const unlimited = await client.query({ resource: "task", version: 1, filters: {} } as never);
    const limited = await client.query({ resource: "task", version: 1, filters: {}, limit: 10 } as never);

    const rows = (result: unknown) => ((result as { data?: unknown[] }).data ?? result) as Array<{ id: string; title: string }>;
    expect(rows(unlimited)).toEqual([{ id: "task:1", title: "server" }]);
    expect(rows(limited)).toEqual(rows(unlimited));
  });
});

describe("memory storage scale", () => {
  it("applies a large batch of optimistic writes without copying the table or journal per write", async () => {
    const storage = new MemoryStorageAdapter(["task"]);
    const taskSchema: DatafnSchema = { version: 1, resources: [{ name: "task", version: 1, fields: [{ name: "title", type: "string" }] }] };
    const began = performance.now();
    for (let index = 0; index < 20_000; index++) {
      await handleOfflineMutation(storage, taskSchema, {
        resource: "task", version: 1, operation: "merge", id: `task:${index}`, clientId: "test-client",
        mutationId: `test-${index}`, record: { title: "x" },
      }, start);
    }
    // Copying per write took many seconds at this size.
    expect(performance.now() - began).toBeLessThan(4_000);
    expect(await storage.countRecords("task")).toBe(20_000);
    expect((await storage.changelogList({ limit: 0xffffffff })).length).toBe(20_000);
  }, 20_000);
});

describe.each(kinds)("custom adapters without a journal update on %s storage", (kind) => {
  it("does not resend a repaired edit after a restart", async () => {
    const target = make[kind](orderingSchema);
    // An adapter that only appends, lists and acknowledges its journal.
    const legacy = new Proxy(target, {
      get(live, property) {
        if (["changelogUpdate", "changelogPruneSettled", "withSyncLock", "withOptimisticTransaction", "changelogTail", "changelogLastSeq"].includes(String(property))) return undefined;
        const value = Reflect.get(live, property, live);
        return typeof value === "function" ? value.bind(live) : value;
      },
    }) as DatafnStorageAdapter;
    await target.changelogAppend({
      clientId: "test-client", mutationId: "test-expired", timestampMs: start - maxAge - 10, sentAt: start - maxAge - 10,
      mutation: { clientId: "test-client", resource: "thread", version: 1, operation: "merge", id: "thread:a", record: { name: "optimistic" } },
    });
    await target.upsertRecord("thread", { id: "thread:a", name: "optimistic" });
    const push = vi.fn(async () => ({ ok: true, result: { ok: true } }));
    const clone = vi.fn(async ({ page: { table } }: { page: { table: string } }) => ({
      ok: true, result: { ok: true, completePage: true, cursors: { [table]: "1" }, next: { [table]: null },
        data: { [table]: table === "thread" ? [{ id: "thread:a", name: "server" }] : [] } },
    }));
    const run = async () => {
      const engine = new SyncEngine(legacy, { push, clone } as unknown as DatafnRemoteAdapter, new EventBus(), "test-client", orderingSchema,
        { pushMaxAgeMs: maxAge } as never, [], () => start);
      try { await engine.processPush(); } finally { engine.stop(); }
    };

    await run();
    await run();

    expect(push).not.toHaveBeenCalled();
    expect(await target.getRecord("thread", "thread:a")).toMatchObject({ name: "server" });
    expect(await target.changelogList({ includeDeferred: true })).toEqual([]);
  });
});

describe("detached parents", () => {
  it("counts a field a replace leaves out as cleared", () => {
    const keys = detachedParents(orderingSchema, { resource: "task", operation: "replace", id: "task:1", record: { title: "x" } },
      { id: "task:1", title: "old", projectId: "project:1" });
    expect(keys).toEqual([JSON.stringify(["project", "project:1"])]);
    expect(detachedParents(orderingSchema, { resource: "task", operation: "merge", id: "task:1", record: { title: "x" } },
      { id: "task:1", title: "old", projectId: "project:1" })).toEqual([]);
  });
});

describe.each(kinds)("repair follow-through on %s storage", (kind) => {
  it("holds a merge that creates its row behind the repair of its default parent and sends one that updates", async () => {
    const { target, client, sent, clock } = await setupOrdering(kind);
    await target.upsertRecord("item", { id: "item:existing", title: "old", projectId: null });
    await client.mutate({ resource: "project", operation: "merge", id: "project:1", mutationId: "test-create-parent", record: { name: "parent" } });
    await markSent(target);
    clock.now = start + maxAge + 100;
    await client.mutate({ resource: "item", operation: "merge", id: "item:existing", mutationId: "test-update-item", record: { title: "new" } });
    await client.mutate({ resource: "item", operation: "merge", id: "item:created", mutationId: "test-create-item", record: { title: "fresh" } });
    await client.sync.schedulePush();
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-update-item"]));
  });

  it("sends an edit that waited for a repair once the repair is done, without another trigger", async () => {
    const storage = make[kind](orderingSchema);
    await storage.upsertRecord("thread", { id: "thread:a", name: "optimistic" });
    for (const [mutationId, age, name] of [["test-expired", maxAge + 10, "expired"], ["test-waiting", 0, "waiting"]] as const) {
      await storage.changelogAppend({
        clientId: "test-client", mutationId, timestampMs: start - age, ...(age > 0 && { sentAt: start - age }),
        mutation: { clientId: "test-client", resource: "thread", version: 1, operation: "merge", id: "thread:a", record: { name } },
      });
    }
    const push = vi.fn(async () => ({ ok: true, result: { ok: true } }));
    const clone = vi.fn(async ({ page: { table } }: { page: { table: string } }) => ({
      ok: true, result: { ok: true, completePage: true, cursors: { [table]: "1" }, next: { [table]: null },
        data: { [table]: table === "thread" ? [{ id: "thread:a", name: "server" }] : [] } },
    }));
    const engine = new SyncEngine(storage, { push, clone } as unknown as DatafnRemoteAdapter, new EventBus(), "test-client", orderingSchema,
      { pushMaxAgeMs: maxAge } as never, [], () => start);
    try {
      await engine.processPush();
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
      expect(push.mock.calls[0][0]).toMatchObject({ mutations: [expect.objectContaining({ mutationId: "test-waiting" })] });
    } finally {
      engine.stop();
    }
  });

  it("answers a debounced KV write that a clear discarded with a failure", async () => {
    const { client } = await setupOrdering(kind);
    const writing = client.kv.set("typing", "x", { debounceMs: 10_000 });
    await client.clear();
    expect(await writing).toMatchObject({ ok: false });
  });

});

describe("a merge retried after its optimistic write committed", () => {
  it("is still recorded as creating its record", async () => {
    const { OptimisticTransactionCommittedError } = await import("../src/storage.js");
    // The adapter commits the write and then reports that the transaction can be retried.
    class RetryingStorage extends MemoryStorageAdapter {
      override get hasWrappedOptimisticMethods() { return true; }
      override async withOptimisticTransaction<T>(work: (storage: DatafnStorageAdapter) => Promise<T>): Promise<T> {
        await work(this);
        throw new OptimisticTransactionCommittedError(new Error("test commit reported late"), true);
      }
    }
    const storage = new RetryingStorage();
    await handleOfflineMutation(storage, orderingSchema, {
      resource: "item", version: 1, operation: "merge", id: "item:new", clientId: "test-client", mutationId: "test-retried", record: { title: "created" },
    }, start);

    expect(await storage.changelogList()).toEqual([expect.objectContaining({ mutationId: "test-retried", creates: true })]);
  });
});

describe.each(kinds)("former parents and retries on %s storage", (kind) => {
  it("holds the delete of a record's former parent behind an expired reparenting relate", async () => {
    const { target, client, sent, clock } = await setupOrdering(kind);
    await target.upsertRecord("project", { id: "project:a", name: "former" });
    await target.upsertRecord("project", { id: "project:b", name: "new" });
    await target.upsertRecord("task", { id: "task:1", title: "child", projectId: "project:a" });
    await client.mutate({ resource: "task", operation: "relate", id: "task:1", mutationId: "test-reparent", relations: { project: "project:b" } });
    expect(await target.changelogList()).toEqual([expect.objectContaining({ unlinks: [JSON.stringify(["project", "project:a"])] })]);
    await markSent(target);

    clock.now = start + maxAge + 100;
    await client.mutate({ resource: "task", operation: "relate", id: "task:1", mutationId: "test-reparent-again", relations: { project: "project:b" } });
    await client.mutate({ resource: "project", operation: "delete", id: "project:a", mutationId: "test-delete-former" });
    await client.mutate({ resource: "thread", operation: "merge", id: "thread:1", mutationId: "test-independent", record: { name: "independent" } });
    await client.sync.schedulePush();
    await vi.waitFor(() => expect(sent.map(({ mutationId }) => mutationId)).toEqual(["test-independent"]));
  });

  it("keeps the creation outcome of an unsent merge when the same mutation ID is retried", async () => {
    const target = make[kind](orderingSchema);
    const merge = () => handleOfflineMutation(target, orderingSchema, {
      resource: "item", version: 1, operation: "merge", id: "item:new", clientId: "test-client", mutationId: "test-same-id", record: { title: "created" },
    }, start);

    await merge();
    await merge();

    expect(await target.changelogList()).toEqual([expect.objectContaining({ mutationId: "test-same-id", creates: true })]);
  });
});

describe("former parents of reparenting relates", () => {
  const oneMany: DatafnSchema = {
    version: 1,
    resources: [
      { name: "owner", version: 1, fields: [{ name: "name", type: "string" }] },
      { name: "pet", version: 1, fields: [{ name: "ownerId", type: "string", nullable: true }] },
    ],
    relations: [{ from: "owner", to: "pet", type: "one-many", relation: "pets", inverse: "owner", fkField: "ownerId", onDelete: "cascade" }],
  };
  const rows: Record<string, Record<string, unknown>> = { "pet:1": { id: "pet:1", ownerId: "owner:a" } };
  const getRecord = async (_resource: string, id: string) => rows[id] ?? null;

  it.each([
    ["the parent side moves the child", { resource: "owner", id: "owner:b", operation: "relate", relations: { pets: "pet:1" } }],
    ["the child side names its new parent", { resource: "pet", id: "pet:1", operation: "relate", relations: { owner: "owner:b" } }],
  ] as const)("records the former parent when %s", async (_name, mutation) => {
    expect(await detachedByRelate(oneMany, mutation as unknown as Record<string, unknown>, getRecord)).toEqual([JSON.stringify(["owner", "owner:a"])]);
  });
});

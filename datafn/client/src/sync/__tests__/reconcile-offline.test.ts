import type { DatafnSchema } from "@datafn/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { IndexedDbStorageAdapter } from "../../adapters/indexedDbStorage.js";
import { MemoryStorageAdapter } from "../../adapters/memoryStorage.js";
import type { DatafnRemoteAdapter } from "../../client.js";
import { EventBus } from "../../events/bus.js";
import { handleOfflineMutation } from "../../offline/mutate.js";
import { buildSearchIndexFingerprint, deriveSearchProviderResources, getSearchIndexMarkerState, markSearchIndexCurrent } from "../../searchIndex.js";
import type { DatafnStorageAdapter } from "../../storage.js";
import { SyncEngine } from "../engine.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const clientId = "test-offline-client";
const time = Date.parse("2027-01-10T00:00:00Z");
const maxAge = 1_000;
const join = "join_projects_labels_labels";
const project = { id: "project:1" };
const task = { id: "task:1", projectId: project.id };
const label = { id: "label:1" };
const edge = { from: project.id, to: label.id, fromResource: "projects", toResource: "labels" };
const relationSchema: DatafnSchema = {
  resources: [
    { name: "projects", version: 1, fields: [] },
    { name: "tasks", version: 1, fields: [{ name: "projectId", type: "string", required: true }] },
    { name: "labels", version: 1, fields: [] },
  ],
  relations: [
    { from: "tasks", to: "projects", type: "many-one", relation: "project", inverse: "tasks", fkField: "projectId", onDelete: "cascade" },
    { from: "projects", to: "labels", type: "many-many", relation: "labels", inverse: "projects", onDelete: { from: "detach" } },
  ],
};
const titleSchema: DatafnSchema = {
  resources: [{
    name: "projects", version: 1, fields: [{ name: "title", type: "string", required: false }, { name: "note", type: "string", required: false }],
  }],
};

let databases = 0;
const adapters = {
  memory: (tables: string[]) => new MemoryStorageAdapter(tables),
  indexeddb: (tables: string[], schema: DatafnSchema) => IndexedDbStorageAdapter.create({
    dbName: `test-repair-${++databases}`, schema,
  }) as DatafnStorageAdapter,
} as const;

const engines: SyncEngine[] = [];
function createEngine(
  storage: DatafnStorageAdapter, remote: unknown, schema: DatafnSchema,
  config: Record<string, unknown> = {}, searchProvider?: unknown,
) {
  const engine = new SyncEngine(storage, remote as DatafnRemoteAdapter, new EventBus(), clientId, schema,
    { pushMaxAgeMs: maxAge, ...config } as never, [], () => time, searchProvider as never);
  engines.push(engine);
  return engine;
}

function snapshotRemote<T extends Record<string, Record<string, unknown>[]>>(
  records: () => T, options: { cursor?: () => string; extraCursors?: () => Record<string, string>; joins?: Record<string, unknown[]>; pageSize?: number } = {},
) {
  return vi.fn(async ({ page: { table, afterId } }: { page: { table: keyof T & string; afterId: string | null } }) => {
    const rows = [...(records()[table] ?? [])].sort((left, right) => String(left.id).localeCompare(String(right.id)))
      .filter((row) => afterId === null || String(row.id) > afterId);
    const size = options.pageSize ?? 100;
    const page = rows.slice(0, size);
    return {
      ok: true, result: {
        ok: true, completePage: true, data: { [table]: page },
        cursors: { [table]: options.cursor?.() ?? "10", ...options.extraCursors?.() },
        next: { [table]: rows.length > size ? page[page.length - 1].id : null },
        ...(table === "projects" && options.joins ? { joins: options.joins } : {}),
      },
    };
  });
}

/** The authoritative read for a repaired record that has no related resources. */
function queryRemote(rows: () => Record<string, unknown>[]) {
  return vi.fn(async ({ filters }: { filters: { id: { eq: string } } }) => ({
    ok: true, result: { data: rows().filter((row) => row.id === filters.id.eq) },
  }));
}

afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

describe.each(Object.entries(adapters))("repairing offline changes on %s storage", (_name, create) => {
  const relationTables = ["projects", "tasks", "labels", join];
  const seed = async (storage: DatafnStorageAdapter, records: Record<string, Record<string, unknown>[]>) => {
    for (const [table, rows] of Object.entries(records)) for (const row of rows) await storage.upsertRecord(table, row);
  };

  it.each(["delete", "relate"] as const)("repairs related records and joins after an expired %s", async (operation) => {
    const storage = create(relationTables, relationSchema);
    const records = { projects: [project], tasks: [task], labels: [label] };
    await seed(storage, records);
    await storage.setCursor("projects", "9");
    const expectedJoins = operation === "delete" ? [edge] : [];
    await storage.setJoinRows(join, expectedJoins);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation, id: project.id, clientId,
      mutationId: "test-expired", ...(operation === "relate" ? { relations: { labels: label.id } } : {}),
    }, time - maxAge);
    if (operation === "delete") {
      expect(await storage.getRecord("tasks", task.id)).toBeNull();
      expect(await storage.listJoinRows(join)).toEqual([]);
    } else {
      expect(await storage.listJoinRows(join)).toEqual([expect.objectContaining({ from: project.id, to: label.id })]);
      await handleOfflineMutation(storage, relationSchema, {
        resource: "projects", version: 1, operation: "modifyRelation", id: project.id, clientId,
        mutationId: "test-younger", relations: { labels: label.id },
      }, time);
    }

    const push = vi.fn();
    const clone = snapshotRemote(() => records, { joins: { [join]: expectedJoins } });
    const events = new EventBus();
    const applied = vi.fn();
    events.subscribe(applied, { type: "sync_applied" });
    const engine = new SyncEngine(storage, { push, clone } as unknown as DatafnRemoteAdapter,
      events, clientId, relationSchema, { pushMaxAgeMs: maxAge }, [], () => time);
    engines.push(engine);

    await engine.processPush();

    expect(push).not.toHaveBeenCalled();
    expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(
      operation === "relate" ? ["test-younger"] : [],
    );
    expect(await storage.getRecord("projects", project.id)).toEqual(project);
    expect(await storage.getRecord("tasks", task.id)).toEqual(task);
    expect((await storage.listJoinRows(join)).map(({ from, to }) => ({ from, to }))).toEqual(
      expectedJoins.map(({ from, to }) => ({ from, to })),
    );
    expect(await storage.getCursor("projects")).toBe("9");
    expect(applied).toHaveBeenCalledWith(expect.objectContaining({
      context: { phase: "reconcile", resources: expect.arrayContaining(
        operation === "delete" ? ["projects", "tasks", "labels"] : ["projects", "labels"],
      ) },
    }));
  });

  it("replays a fresh delete through the opposite endpoint of a restored join", async () => {
    const schema: DatafnSchema = {
      ...relationSchema,
      relations: [relationSchema.relations![0], { ...relationSchema.relations![1], onDelete: "detach" }],
    };
    const storage = create(relationTables, schema);
    const records = { projects: [project], tasks: [task], labels: [label] };
    await seed(storage, records);
    await storage.setJoinRows(join, [edge]);
    for (const [resource, id, mutationId, timestampMs] of [
      ["projects", project.id, "test-expired-project-delete", time - maxAge],
      ["labels", label.id, "test-fresh-label-delete", time],
    ] as const) {
      await handleOfflineMutation(storage, schema, {
        resource, version: 1, operation: "delete", id, clientId, mutationId,
      }, timestampMs);
    }
    const engine = createEngine(storage, { clone: snapshotRemote(() => records, { joins: { [join]: [edge] } }) }, schema);

    await engine.processPush();

    expect(await storage.getRecord("projects", project.id)).toEqual(project);
    expect(await storage.getRecord("tasks", task.id)).toEqual(task);
    expect(await storage.getRecord("labels", label.id)).toBeNull();
    expect(await storage.listJoinRows(join)).toEqual([]);
  });

  it("replays a younger inverse foreign-key edit to a repaired record", async () => {
    const storage = create(relationTables, relationSchema);
    const records = { projects: [project], tasks: [{ id: task.id, projectId: null }], labels: [label] };
    await seed(storage, records);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "tasks", version: 1, operation: "merge", id: task.id, clientId,
      mutationId: "test-expired-task-merge", record: {},
    }, time - maxAge);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "relate", id: project.id, clientId,
      mutationId: "test-younger-inverse-relate", relations: { tasks: task.id },
    }, time);
    const engine = createEngine(storage, { clone: snapshotRemote(() => records) }, relationSchema);

    await engine.processPush();

    expect(await storage.getRecord("tasks", task.id)).toMatchObject({ projectId: project.id });
    expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(["test-younger-inverse-relate"]);
  });

  it("repairs a refused change the same way through a public pull and the internal repair read", async () => {
    const final = async (usePublicPull: boolean) => {
      const storage = create(["projects"], titleSchema);
      await storage.upsertRecord("projects", { id: project.id, title: "server" });
      await handleOfflineMutation(storage, titleSchema, {
        resource: "projects", version: 1, operation: "merge", id: project.id, clientId,
        mutationId: "test-refused", record: { title: "optimistic" },
      }, time - maxAge);
      const pull = vi.fn(async () => ({ ok: true, result: {
        ok: true, records: { projects: [{ id: project.id, title: "server" }] }, deleted: {}, cursors: { projects: "10" },
      } }));
      const remote = { pull, query: queryRemote(() => [{ id: project.id, title: "server" }]) };
      const engine = createEngine(storage, remote, titleSchema);
      if (usePublicPull) {
        const { createSyncFacade } = await import("../../sync.js");
        const facade = createSyncFacade(remote as unknown as DatafnRemoteAdapter, storage, undefined, [], titleSchema,
          new EventBus(), () => time, undefined, engine.withLocalWrite.bind(engine));
        await facade.pull({ clientId, cursors: { projects: "0" }, tables: ["projects"] });
        expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server" });
      }
      await engine.processPush();
      return { rows: await storage.listRecords("projects"), outbox: await storage.changelogList() };
    };

    const internal = await final(false);
    expect(internal.rows).toEqual([{ id: project.id, title: "server" }]);
    expect(await final(true)).toEqual(internal);
  });

  it("retries a paginated repair when the server moves to a new checkpoint between pages", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(relationTables, relationSchema);
    const rows = Array.from({ length: 101 }, (_, index) => ({ id: `project:${String(index).padStart(3, "0")}` }));
    const records: Record<string, Record<string, unknown>[]> = { projects: rows, tasks: [{ ...task, projectId: rows[1].id }], labels: [label] };
    await seed(storage, { projects: rows, tasks: [task], labels: [label] });
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "merge", id: "project:extra", clientId, mutationId: "test-expired-insert", record: {},
    }, time - maxAge);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "delete", id: rows[0].id, clientId, mutationId: "test-expired",
    }, time - maxAge);
    let cursor = 10;
    const inner = snapshotRemote(() => records, { cursor: () => String(cursor) });
    let pagedReads = 0;
    const clone = vi.fn(async (payload: { page: { table: string; afterId: string | null; limit: number } }) => {
      if (payload.page.table === "projects" && payload.page.afterId !== null && pagedReads++ === 0) cursor++;
      return inner(payload as never);
    });
    const engine = createEngine(storage, { clone }, relationSchema);

    await engine.processPush();
    // The mixed read was discarded: nothing was applied and the repair is still queued.
    expect(await storage.getRecord("projects", "project:extra")).not.toBeNull();
    expect((await storage.changelogList()).map(({ repairPending }) => repairPending)).toEqual([true, true]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect(await storage.changelogList()).toEqual([]));
    expect(await storage.getRecord("projects", "project:extra")).toBeNull();
    expect((await storage.listRecords("projects")).length).toBe(101);
    expect(await storage.getRecord("tasks", task.id)).toEqual({ ...task, projectId: rows[1].id });
    expect(await storage.getRecord("labels", label.id)).toEqual(label);
  });

  it("retries a repair read when only a many-to-many edge moves between pages", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(relationTables, relationSchema);
    const records = { projects: [project], tasks: [task], labels: [label] };
    await seed(storage, records);
    await storage.setJoinRows(join, [edge]);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "unrelate", id: project.id, clientId, mutationId: "test-expired",
      relations: { labels: label.id },
    }, time - maxAge);
    // Another client removes the edge after the first scans and before the final look.
    let reads = 0;
    const clone = snapshotRemote(() => records, {
      joins: { [join]: [edge] }, extraCursors: () => ({ [join]: reads++ < 3 ? "5" : "6" }),
    });
    const engine = createEngine(storage, { clone }, relationSchema);

    await engine.processPush();
    expect((await storage.changelogList()).map(({ repairPending }) => repairPending)).toEqual([true]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect(await storage.changelogList()).toEqual([]));
  });

  it("keeps a local row that no edit and no server copy explains", async () => {
    const storage = create(relationTables, relationSchema);
    const records = { projects: [project], tasks: [task], labels: [label] };
    await seed(storage, records);
    await storage.upsertRecord("labels", { id: "label:imported" });
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: {},
    }, time - maxAge);
    const engine = createEngine(storage, { clone: snapshotRemote(() => records) }, relationSchema);

    await engine.processPush();

    expect(await storage.changelogList()).toEqual([]);
    expect(await storage.getRecord("labels", "label:imported")).toEqual({ id: "label:imported" });
  });

  it("retries a repair read when a pull moves a cursor without changing a row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "B" });
    await storage.setCursor("projects", "1");
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "B" },
    }, time - maxAge);
    const reading = deferred<void>();
    const release = deferred<void>();
    let reads = 0;
    const query = vi.fn(async () => {
      const stale = reads++ === 0;
      if (stale) { reading.resolve(); await release.promise; }
      return { ok: true, result: { data: [{ id: project.id, title: stale ? "A" : "B" }] } };
    });
    const engine = createEngine(storage, { query }, titleSchema);

    const repairing = engine.processPush();
    await reading.promise;
    await storage.setCursor("projects", "2");
    release.resolve();
    await repairing;
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "B" });
    expect(await storage.changelogList()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect(await storage.changelogList()).toEqual([]));
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("repairs an entry that expires while the engine is idle, with no push interval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "server" });
    let now = time;
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expiring", record: { title: "optimistic" },
    }, time - maxAge + 100);
    const query = queryRemote(() => [{ id: project.id, title: "server" }]);
    const engine = new SyncEngine(storage, { query, push: vi.fn(async () => { throw new Error("offline"); }) } as unknown as DatafnRemoteAdapter,
      new EventBus(), clientId, titleSchema, { pushMaxAgeMs: maxAge, pushMaxRetries: 0 }, [], () => now);
    engines.push(engine);
    await engine.processPush();
    expect(query).not.toHaveBeenCalled();

    now = time + 200;
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(async () => expect(await storage.changelogList()).toEqual([]));
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server" });
  });

  it("keeps a repair pending when replaying a younger edit fails in storage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "server" });
    const edit = (mutationId: string, record: Record<string, unknown>, timestampMs: number) => handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId, record,
    }, timestampMs);
    await edit("test-expired", { title: "expired" }, time - maxAge);
    await edit("test-younger", { note: "younger" }, time);
    const merge = storage.mergeRecord.bind(storage);
    let failed = false;
    storage.mergeRecord = async (...args) => {
      if (!failed) { failed = true; throw new Error("test storage failure"); }
      return merge(...args);
    };
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);

    await engine.processPush();
    expect((await storage.changelogList()).map(({ repairPending }) => repairPending)).toEqual([true, undefined]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(["test-younger"]));
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server", note: "younger" });
  });

  it("discards a snapshot requested before a repair finished", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const reply = deferred<unknown>();
    const pull = vi.fn(() => reply.promise);
    const remote = { pull, query: queryRemote(() => [{ id: project.id, title: "repaired" }]) };
    const engine = createEngine(storage, remote, titleSchema);
    const { createSyncFacade } = await import("../../sync.js");
    const facade = createSyncFacade(remote as unknown as DatafnRemoteAdapter, storage, undefined, [], titleSchema,
      new EventBus(), () => time, undefined, engine.withLocalWrite.bind(engine), engine.repairEpoch);

    const pulling = facade.pull({ clientId, cursors: { projects: "0" }, tables: ["projects"] });
    const settled = pulling.then(() => "applied", (error) => error.code);
    await vi.waitFor(() => expect(pull).toHaveBeenCalled());
    await engine.processPush();
    reply.resolve({ ok: true, result: { ok: true, records: { projects: [{ id: project.id, title: "older" }] }, deleted: {}, cursors: { projects: "1" } } });

    expect(await settled).toBe("CONFLICT");
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "repaired" });
  });

  it("keeps an imported edge that shares an endpoint with an expired relation edit", async () => {
    const storage = create(relationTables, relationSchema);
    const records = { projects: [project], tasks: [task], labels: [label, { id: "label:2" }] };
    await seed(storage, records);
    await storage.setJoinRows(join, [edge]);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "relate", id: project.id, clientId, mutationId: "test-expired",
      relations: { labels: "label:2" },
    }, time - maxAge);
    const engine = createEngine(storage, { clone: snapshotRemote(() => records, { joins: { [join]: [edge] } }) }, relationSchema);

    await engine.processPush();

    expect(await storage.changelogList()).toEqual([]);
    expect((await storage.listJoinRows(join)).map(({ from, to }) => `${from}>${to}`)).toEqual([`${project.id}>${label.id}`]);
  });

  it("keeps an imported edge of another relation between the same two records", async () => {
    const tagsStore = "join_projects_tags_labels";
    const twoRelations: DatafnSchema = {
      ...relationSchema,
      relations: [...relationSchema.relations!, {
        from: "projects", to: "labels", type: "many-many", relation: "tags", inverse: "taggedProjects", onDelete: { from: "detach" },
      }],
    };
    const storage = create([...relationTables, tagsStore], twoRelations);
    const records = { projects: [project], tasks: [task], labels: [label] };
    await seed(storage, records);
    await storage.setJoinRows(tagsStore, [{ ...edge }]);
    await handleOfflineMutation(storage, twoRelations, {
      resource: "projects", version: 1, operation: "relate", id: project.id, clientId, mutationId: "test-expired",
      relations: { labels: label.id },
    }, time - maxAge);
    const engine = createEngine(storage, { clone: snapshotRemote(() => records, { joins: { [join]: [], [tagsStore]: [] } }) }, twoRelations);

    await engine.processPush();

    expect(await storage.changelogList()).toEqual([]);
    expect(await storage.listJoinRows(join)).toEqual([]);
    expect((await storage.listJoinRows(tagsStore)).map(({ from, to }) => `${from}>${to}`)).toEqual([`${project.id}>${label.id}`]);
  });

  it("keeps the reverse edge of a self-relation when an expired edit wrote the forward one", async () => {
    const people: DatafnSchema = {
      resources: [{ name: "people", version: 1, fields: [] }],
      relations: [{ from: "people", to: "people", type: "many-many", relation: "follows", inverse: "followers", onDelete: { from: "detach" } }],
    };
    const store = "join_people_follows_people";
    const storage = create(["people", store], people);
    const records = { people: [{ id: "person:a" }, { id: "person:b" }] };
    await seed(storage, records);
    await storage.setJoinRows(store, [{ from: "person:b", to: "person:a", fromResource: "people", toResource: "people" }]);
    await handleOfflineMutation(storage, people, {
      resource: "people", version: 1, operation: "relate", id: "person:a", clientId, mutationId: "test-expired",
      relations: { follows: "person:b" },
    }, time - maxAge);
    expect((await storage.listJoinRows(store)).map(({ from, to }) => `${from}>${to}`).sort()).toEqual(["person:a>person:b", "person:b>person:a"]);
    const engine = createEngine(storage, { clone: snapshotRemote(() => records, { joins: { [store]: [] } }) }, people);

    await engine.processPush();

    expect(await storage.changelogList()).toEqual([]);
    expect((await storage.listJoinRows(store)).map(({ from, to }) => `${from}>${to}`)).toEqual(["person:b>person:a"]);
  });

  it("does not let an older snapshot pass when the shared repair epoch cannot be read", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const getCursor = storage.getCursor.bind(storage);
    storage.getCursor = async (key) => {
      if (key === "__datafn_repair_epoch__") throw new Error("test epoch read failed");
      return getCursor(key);
    };
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);

    await engine.processPush();

    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "optimistic" });
    expect((await storage.changelogList()).map(({ repairPending }) => repairPending)).toEqual([true]);
    await expect(engine.repairEpoch()).rejects.toThrow("test epoch read failed");
  });

  it("rejects snapshots until a repair whose completion mark failed has finished", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const setCursor = storage.setCursor.bind(storage);
    let writes = 0;
    storage.setCursor = async (key, value) => {
      if (key === "__datafn_repair_epoch__" && ++writes === 2) throw new Error("test completion mark failed");
      return setCursor(key, value);
    };
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);
    const otherClient = createEngine(storage, {}, titleSchema);

    await engine.processPush();
    // The rows are written but the repair is not marked done: a snapshot read now must not apply.
    expect(await storage.changelogList()).toHaveLength(1);
    expect(await otherClient.repairEpoch()).toMatch(/^busy:/);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect(await storage.changelogList()).toEqual([]));
    expect(await otherClient.repairEpoch()).not.toMatch(/^busy:/);
  });

  it("resumes an interrupted repair on start before the initial sync reads", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    // A repair stopped after marking itself as applying, so every snapshot would be refused.
    await storage.changelogUpdate!([{ seq: (await storage.changelogList())[0].seq, repairPending: true }]);
    await storage.setCursor("__datafn_repair_epoch__", "1");
    const clone = vi.fn(async () => ({ ok: true, result: { ok: true, data: { projects: [{ id: project.id, title: "server" }] }, cursors: { projects: "1" }, joins: {} } }));
    const engine = createEngine(storage, { clone, pull: vi.fn(), query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);

    await engine.start();

    expect(await storage.changelogList()).toEqual([]);
    expect(await engine.repairEpoch()).not.toMatch(/^busy:/);
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server" });
  });

  it("clears a stale applying marker when nothing waits for repair", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.setCursor("__datafn_repair_epoch__", "3");
    const engine = createEngine(storage, {}, titleSchema);
    await (engine as unknown as { settleRepairs(): Promise<void> }).settleRepairs();
    expect(await engine.repairEpoch()).not.toMatch(/^busy:/);
  });

  it("asks again after a second, not at once, while a repair is marked as applying", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.setHydrationState("projects", "hydrating");
    await storage.setHydrationState("projects", "ready");
    await storage.setCursor("projects", "1");
    const pull = vi.fn(async () => {
      // A repair starts while the request is out.
      await storage.setCursor("__datafn_repair_epoch__", "1");
      return { ok: true, result: { ok: true, records: { projects: [{ id: project.id, title: "page" }] }, deleted: {}, cursors: { projects: "2" } } };
    });
    const engine = createEngine(storage, { pull }, titleSchema);
    const otherClient = createEngine(storage, {}, titleSchema);
    void otherClient;

    await engine.pullNow();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(pull.mock.calls.length).toBeLessThanOrEqual(2);
    expect(await storage.getRecord("projects", project.id)).toBeNull();
  });

  it("does not leave snapshots blocked when a repair keeps failing after it marked itself as applying", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    const edit = (mutationId: string, record: Record<string, unknown>, timestampMs: number) => handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId, record,
    }, timestampMs);
    await edit("test-expired", { title: "optimistic" }, time - maxAge);
    await edit("test-younger", { note: "younger" }, time);
    const merge = storage.mergeRecord.bind(storage);
    let replaying = false;
    storage.mergeRecord = async (...args) => {
      if (replaying) throw new Error("test storage failure on every replay");
      return merge(...args);
    };
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);
    const otherClient = createEngine(storage, {}, titleSchema);
    replaying = true;

    await engine.processPush();
    await vi.advanceTimersByTimeAsync(1_000);
    await engine.stop();

    expect(await otherClient.repairEpoch()).not.toMatch(/^busy:/);
    expect((await storage.changelogList()).map(({ repairPending }) => repairPending)).toEqual([true, undefined]);
  });

  it("does not ask for a pull after sync is stopped while a repair is marked as applying", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.setHydrationState("projects", "hydrating");
    await storage.setHydrationState("projects", "ready");
    await storage.setCursor("projects", "1");
    const pull = vi.fn(async () => {
      await storage.setCursor("__datafn_repair_epoch__", "1");
      return { ok: true, result: { ok: true, records: {}, deleted: {}, cursors: { projects: "2" } } };
    });
    const engine = createEngine(storage, { pull }, titleSchema);

    await engine.pullNow();
    engine.stop();
    const calls = pull.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1_300));

    expect(pull.mock.calls.length).toBe(calls);
  });

  it("starts after a repair whose first attempt failed and ignores a slow search index", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    await storage.changelogUpdate!([{ seq: (await storage.changelogList())[0].seq, repairPending: true }]);
    await storage.setCursor("__datafn_repair_epoch__", "1");
    let reads = 0;
    const query = vi.fn(async () => {
      if (reads++ === 0) throw new Error("test first read failed");
      return { ok: true, result: { data: [{ id: project.id, title: "server" }] } };
    });
    const clone = vi.fn(async () => ({ ok: true, result: { ok: true, data: { projects: [{ id: project.id, title: "server" }] }, cursors: { projects: "1" }, joins: {} } }));
    const provider = { name: "provider", search: vi.fn(), searchAll: vi.fn(), updateIndices: vi.fn(() => new Promise(() => {})) };
    const searchSchema: DatafnSchema = { resources: [{ ...titleSchema.resources[0], indices: { search: ["title"] } }] };
    const engine = createEngine(storage, { clone, pull: vi.fn(), query }, searchSchema, { skipCloneIndexing: true }, provider);

    await expect(Promise.race([engine.start().then(() => "started"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 4_000))])).resolves.toBe("started");

    expect(await storage.changelogList()).toEqual([]);
  }, 10_000);

  it("does not ask for a pull when sync stops while the request is out and a repair is applying", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.setHydrationState("projects", "hydrating");
    await storage.setHydrationState("projects", "ready");
    await storage.setCursor("projects", "1");
    const reply = deferred<unknown>();
    const pull = vi.fn(() => reply.promise);
    const engine = createEngine(storage, { pull }, titleSchema);

    const pulling = engine.pullNow();
    await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1));
    engine.stop();
    await storage.setCursor("__datafn_repair_epoch__", "1");
    reply.resolve({ ok: true, result: { ok: true, records: {}, deleted: {}, cursors: { projects: "2" } } });
    await pulling;
    await new Promise((resolve) => setTimeout(resolve, 1_300));

    expect(pull).toHaveBeenCalledTimes(1);
  });

  it("starts although the repair's search index update stalls behind the initial sync's own", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    await storage.changelogUpdate!([{ seq: (await storage.changelogList())[0].seq, repairPending: true }]);
    await storage.setCursor("__datafn_repair_epoch__", "1");
    const clone = vi.fn(async () => ({ ok: true, result: { ok: true, data: { projects: [{ id: "project:2", title: "cloned" }] }, cursors: { projects: "1" }, joins: {} } }));
    // The server no longer has the repaired row, so the repair removes it and updates the index for the removal.
    const query = queryRemote(() => []);
    const provider = {
      name: "provider", search: vi.fn(), searchAll: vi.fn(),
      updateIndices: vi.fn(({ operation }: { operation: string }) => operation === "delete" ? new Promise(() => {}) : Promise.resolve()),
    };
    const searchSchema: DatafnSchema = { resources: [{ ...titleSchema.resources[0], indices: { search: ["title"] } }] };
    const engine = createEngine(storage, { clone, pull: vi.fn(), query }, searchSchema, {}, provider);

    await expect(Promise.race([engine.start().then(() => "started"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 3_000))])).resolves.toBe("started");

    expect(await storage.getRecord("projects", project.id)).toBeNull();
    expect(await storage.getRecord("projects", "project:2")).toMatchObject({ title: "cloned" });
  }, 10_000);

  it("leaves a repaired index marked as not current until its update has finished", async () => {
    const searchSchema: DatafnSchema = { resources: [{ ...titleSchema.resources[0], indices: { search: ["title"] } }] };
    const storage = create(["projects"], searchSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, searchSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const release = deferred<void>();
    const entered = deferred<void>();
    const provider = { name: "provider", search: vi.fn(), searchAll: vi.fn(), updateIndices: vi.fn(async () => { entered.resolve(); await release.promise; }) };
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, searchSchema, {}, provider);
    const [resource] = deriveSearchProviderResources(searchSchema);
    const fingerprint = buildSearchIndexFingerprint({ providerName: provider.name, resource });
    await markSearchIndexCurrent({ storage, resource: "projects", fingerprint });

    const repairing = engine.processPush();
    await entered.promise;
    // The rows are repaired and the index is not yet: a reload now must rebuild it.
    expect(await getSearchIndexMarkerState({ storage, resource: "projects" })).toEqual({ exists: false });
    release.resolve();
    await repairing;

    expect(await getSearchIndexMarkerState({ storage, resource: "projects" })).toMatchObject({ exists: true, fingerprint });
  });

  it("lets only the current start flush the repair indexing it deferred", async () => {
    const searchSchema: DatafnSchema = { resources: [{ ...titleSchema.resources[0], indices: { search: ["title"] } }] };
    const storage = create(["projects"], searchSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, searchSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    await storage.changelogUpdate!([{ seq: (await storage.changelogList())[0].seq, repairPending: true }]);
    await storage.setCursor("__datafn_repair_epoch__", "1");
    const page = { ok: true, result: { ok: true, data: { projects: [{ id: "project:2", title: "cloned" }] }, cursors: { projects: "1" }, joins: {} } };
    const replies = [deferred<unknown>(), deferred<unknown>()];
    const clone = vi.fn(() => replies[clone.mock.calls.length - 1].promise);
    const provider = {
      name: "provider", search: vi.fn(), searchAll: vi.fn(),
      updateIndices: vi.fn(({ operation }: { operation: string }) => operation === "delete" ? new Promise(() => {}) : Promise.resolve()),
    };
    const engine = createEngine(storage, { clone, pull: vi.fn(), query: queryRemote(() => []) }, searchSchema, {}, provider);

    const first = engine.start().then(() => "started", () => "failed");
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(1));
    engine.stop();
    const second = engine.start().then(() => "started", () => "failed");
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(2));
    // The superseded start fails while the current one still waits for its clone.
    replies[0].reject(new Error("test request failed"));
    expect(await first).toBe("failed");
    replies[1].resolve(page);

    await expect(Promise.race([second, new Promise((resolve) => setTimeout(() => resolve("waiting"), 3_000))])).resolves.toBe("started");
  }, 10_000);

  it("changes the snapshot token when another client clears the storage", async () => {
    const storage = create(["projects"], titleSchema);
    const engine = createEngine(storage, {}, titleSchema);
    const otherClient = createEngine(storage, {}, titleSchema);
    const before = await engine.repairEpoch();

    await otherClient.clearLocalStorage();

    expect(await engine.repairEpoch()).not.toBe(before);
  });

  it("does not go on to the initial sync when sync is stopped during the repair wait", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    await storage.changelogUpdate!([{ seq: (await storage.changelogList())[0].seq, repairPending: true }]);
    await storage.setCursor("__datafn_repair_epoch__", "1");
    const reply = deferred<unknown>();
    const query = vi.fn(() => reply.promise);
    const clone = vi.fn(async () => ({ ok: true, result: { ok: true, data: { projects: [] }, cursors: { projects: "1" }, joins: {} } }));
    const engine = createEngine(storage, { clone, pull: vi.fn(), query }, titleSchema);

    const starting = engine.start();
    await vi.waitFor(() => expect(query).toHaveBeenCalled());
    engine.stop();
    reply.resolve({ ok: true, result: { data: [{ id: project.id, title: "server" }] } });
    await starting;

    expect(clone).not.toHaveBeenCalled();
  });

  it("ends a snapshot that began while a repair was applying", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);
    const otherClient = createEngine(storage, {}, titleSchema);
    let during: string | undefined;
    const upsert = storage.upsertRecord.bind(storage);
    // Another client reads the epoch while this repair is writing its rows.
    storage.upsertRecord = async (resource, row) => {
      during ??= await otherClient.repairEpoch();
      return upsert(resource, row);
    };

    await engine.processPush();

    expect(during).toBeDefined();
    expect(await otherClient.repairEpoch()).not.toBe(during);
  });

  it("repairs nothing when the shared repair epoch cannot be stored", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const setCursor = storage.setCursor.bind(storage);
    storage.setCursor = async (key, value) => {
      if (key === "__datafn_repair_epoch__") throw new Error("test epoch write failed");
      return setCursor(key, value);
    };
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema);

    await engine.processPush();

    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "optimistic" });
    expect((await storage.changelogList()).map(({ repairPending }) => repairPending)).toEqual([true]);
  });

  it("reads an initial clone again when another client repairs while it is in flight", async () => {
    const storage = create(["projects"], titleSchema);
    const replies = [deferred<unknown>(), deferred<unknown>()];
    const clone = vi.fn(() => replies[clone.mock.calls.length - 1].promise);
    const engine = createEngine(storage, { clone }, titleSchema);
    const cloning = (engine as unknown as { cloneResources(tables: string[]): Promise<void> }).cloneResources(["projects"]);
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(1));
    await storage.setCursor("__datafn_repair_epoch__", "8");
    const page = { ok: true, result: { ok: true, data: { projects: [{ id: project.id, title: "page" }] }, cursors: { projects: "1" }, joins: {} } };
    replies[0].resolve(page);
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(2));
    replies[1].resolve(page);
    await cloning;

    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "page" });
  });

  it("restores a child a deleted parent cascaded over after the relation left the schema", async () => {
    const noRelations: DatafnSchema = { resources: relationSchema.resources };
    const storage = create(["projects", "tasks", "labels"], noRelations);
    const server = [{ id: task.id, projectId: project.id }];
    await storage.changelogAppend({
      clientId, mutationId: "test-expired", timestampMs: time - maxAge,
      mutation: { clientId, resource: "projects", version: 1, operation: "delete", id: project.id },
      cascades: [JSON.stringify(["tasks", task.id])],
    });
    const query = vi.fn(async ({ resource, filters }: { resource: string; filters: { id: { eq: string } } }) => ({
      ok: true, result: { data: (resource === "projects" ? [project] : server).filter((row) => row.id === filters.id.eq) },
    }));
    const engine = createEngine(storage, { query }, noRelations);

    await engine.processPush();

    expect(await storage.getRecord("projects", project.id)).toEqual(project);
    expect(await storage.getRecord("tasks", task.id)).toEqual(server[0]);
  });

  it("does not repair an entry while another client's send of it is in flight", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-sending", record: { title: "optimistic" },
    }, time - maxAge + 500);
    const sendReply = deferred<unknown>();
    const push = vi.fn(() => sendReply.promise);
    const sending = createEngine(storage, { push }, titleSchema, { pushMaxAgeMs: maxAge });
    const other = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) }, titleSchema, { pushMaxAgeMs: maxAge });
    const sent = sending.processPush();
    let repairing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(push).toHaveBeenCalled());
      const [entry] = await storage.changelogList();
      await storage.changelogUpdate!([{ seq: entry.seq, repairPending: true }]);

      repairing = (other as unknown as { settleRepairs(): Promise<void> }).settleRepairs();
      const outcome = await Promise.race([repairing.then(() => "repaired"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 100))]);

      expect(outcome).toBe("waiting");
      expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "optimistic" });
    } finally {
      // The send ends, so neither engine is left holding the outbox lock.
      sendReply.resolve({ ok: true, result: { ok: true, applied: [] } });
      await sent;
      await repairing;
    }
  });

  it("keeps a clone page read before another client's repair from overwriting it", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "optimistic" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: { title: "optimistic" },
    }, time - maxAge);
    const reply = deferred<unknown>();
    const fresh = { ok: true, result: { ok: true, data: { projects: [{ id: project.id, title: "repaired" }] }, cursors: { projects: "2" }, joins: {} } };
    const clone = vi.fn().mockImplementationOnce(() => reply.promise).mockResolvedValue(fresh);
    const cloning = createEngine(storage, { clone }, titleSchema);
    const repairer = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "repaired" }]) }, titleSchema);
    const cloned = (cloning as unknown as { cloneResources(tables: string[]): Promise<void> }).cloneResources(["projects"]).then(() => "cloned", () => "refused");
    await vi.waitFor(() => expect((cloning as unknown as { cloneStarts: Map<string, number> }).cloneStarts.get("projects")).toBe(1));
    // The page request is out, so the clone has taken its epoch.
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(1));

    await repairer.processPush();
    reply.resolve({ ok: true, result: { ok: true, data: { projects: [{ id: project.id, title: "older page" }] }, cursors: { projects: "1" }, joins: {} } });

    expect(await cloned).toBe("cloned");
    // The stale page was dropped and the table read again.
    expect(clone).toHaveBeenCalledTimes(2);
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "repaired" });
  });

  it("keeps a local edge that no queued edit could have created", async () => {
    const storage = create(relationTables, relationSchema);
    const records = { projects: [project], tasks: [task], labels: [label] };
    await seed(storage, records);
    await storage.setJoinRows(join, [edge]);
    await handleOfflineMutation(storage, relationSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId: "test-expired", record: {},
    }, time - maxAge);
    const engine = createEngine(storage, { clone: snapshotRemote(() => records, { joins: { [join]: [] } }) }, relationSchema);

    await engine.processPush();

    expect(await storage.changelogList()).toEqual([]);
    expect((await storage.listJoinRows(join)).map(({ from, to }) => ({ from, to }))).toEqual([{ from: edge.from, to: edge.to }]);
  });

  it("retries a repair read when a local write lands during it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "server" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId,
      mutationId: "test-expired", record: { title: "expired" },
    }, time - maxAge);
    const reading = deferred<void>();
    const release = deferred<void>();
    let reads = 0;
    const query = vi.fn(async () => {
      if (reads++ === 0) { reading.resolve(); await release.promise; }
      return { ok: true, result: { data: [{ id: project.id, title: "server" }] } };
    });
    const engine = createEngine(storage, { query }, titleSchema);

    const repairing = engine.processPush();
    await reading.promise;
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId,
      mutationId: "test-fresh", record: { note: "typed while reading" },
    }, time);
    release.resolve();
    await repairing;
    expect(query).toHaveBeenCalledTimes(1);
    expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(["test-expired", "test-fresh"]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(["test-fresh"]));
    expect(query).toHaveBeenCalledTimes(2);
    expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server", note: "typed while reading" });
  });

  it("keeps a confirmed later edit and replays an unresolved one after a refused edit", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "confirmed B" });
    const edit = (mutationId: string, record: Record<string, unknown>, timestampMs: number) => handleOfflineMutation(
      storage, titleSchema,
      { resource: "projects", version: 1, operation: "merge", id: project.id, clientId, mutationId, record },
      timestampMs,
    );
    await edit("test-refused-a", { title: "refused A" }, time - maxAge);
    await edit("test-confirmed-b", { title: "confirmed B" }, time - 10);
    await edit("test-unresolved-c", { note: "unresolved C" }, time);
    const entries = await storage.changelogList();
    await storage.changelogUpdate!([
      { seq: entries[0].seq, repairPending: true },
      { seq: entries[1].seq, settled: true },
    ]);
    const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "confirmed B" }]) }, titleSchema);

    await engine.processPush();

    expect(await storage.getRecord("projects", project.id)).toEqual({ id: project.id, title: "confirmed B", note: "unresolved C" });
    expect((await storage.changelogList()).map(({ mutationId }) => mutationId)).toEqual(["test-unresolved-c"]);
  });

  it("drops an unsettled edit written for an older schema version and reports it as rejected", async () => {
    const storage = create(["projects"], titleSchema);
    await storage.upsertRecord("projects", { id: project.id, title: "server" });
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId,
      mutationId: "test-refused", record: { title: "refused" },
    }, time - maxAge);
    await handleOfflineMutation(storage, titleSchema, {
      resource: "projects", version: 1, operation: "merge", id: project.id, clientId,
      mutationId: "test-old-schema", record: { note: "old schema" },
    }, time);
    const newerSchema: DatafnSchema = { resources: [{ ...titleSchema.resources[0], version: 2 }] };
    const events = new EventBus();
    const rejected = vi.fn();
    events.subscribe(rejected, { type: "mutation_rejected" });
    const engine = new SyncEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) } as unknown as DatafnRemoteAdapter,
      events, clientId, newerSchema, { pushMaxAgeMs: maxAge }, [], () => time);
    engines.push(engine);

    await engine.processPush();

    expect(await storage.getRecord("projects", project.id)).toEqual({ id: project.id, title: "server" });
    expect(await storage.changelogList()).toEqual([]);
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ mutationId: "test-old-schema", resource: "projects" }));
  });

  describe("search indexing", () => {
    const searchSchema: DatafnSchema = {
      resources: [{ ...titleSchema.resources[0], indices: { search: ["title"] } }],
    };
    const prepare = async (updateIndices: () => Promise<void>) => {
      const storage = create(["projects"], searchSchema);
      await storage.upsertRecord("projects", { id: project.id, title: "server" });
      await handleOfflineMutation(storage, searchSchema, {
        resource: "projects", version: 1, operation: "merge", id: project.id, clientId,
        mutationId: "test-refused", record: { title: "refused" },
      }, time - maxAge);
      const provider = { name: "provider", search: vi.fn(), searchAll: vi.fn(), updateIndices: vi.fn(updateIndices) };
      const engine = createEngine(storage, { query: queryRemote(() => [{ id: project.id, title: "server" }]) },
        searchSchema, {}, provider);
      const [resource] = deriveSearchProviderResources(searchSchema);
      const fingerprint = buildSearchIndexFingerprint({ providerName: provider.name, resource });
      await markSearchIndexCurrent({ storage, resource: "projects", fingerprint });
      return { storage, provider, engine };
    };

    it("does not hold the storage locks while the provider is blocked", async () => {
      const entered = deferred<void>();
      const release = deferred<void>();
      const { storage, provider, engine } = await prepare(async () => { entered.resolve(); await release.promise; });

      const repairing = engine.processPush();
      await entered.promise;
      // Storage is already repaired, and a local write completes while the provider blocks.
      expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server" });
      await engine.withLocalWrite(async () => storage.upsertRecord("projects", { id: "project:2", title: "concurrent" }));
      expect(await storage.getRecord("projects", "project:2")).not.toBeNull();
      release.resolve();
      await repairing;
      expect(provider.updateIndices).toHaveBeenCalledWith(expect.objectContaining({ resource: "projects" }));
    });

    it("marks the index incomplete when the provider throws", async () => {
      const { storage, engine } = await prepare(async () => { throw new Error("search offline"); });

      await engine.processPush();

      expect(await storage.getRecord("projects", project.id)).toMatchObject({ title: "server" });
      expect(await storage.changelogList()).toEqual([]);
      expect(await getSearchIndexMarkerState({ storage, resource: "projects" })).toEqual({ exists: false });
    });
  });
});

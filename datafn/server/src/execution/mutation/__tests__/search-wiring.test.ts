import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { createDatafnServer } from "../../../server.js";
import { createMemoryIndexedDirectoryStore, memoryAdapter } from "@superfunctions/db/adapters";
import type { DatafnPlugin, DatafnSchema } from "../../../core-types.js";
import type { SearchProvider } from "../../../search-provider.js";
import { createMemorySearchProvider } from "../../../testing.js";
import { datafnMultiRegionPlugin } from "../../../plugins/multi-region.js";
import { REVISIONS_TABLE } from "../../revisions.js";

const schema: DatafnSchema = {
  version: 1,
  resources: [
    {
      name: "tasks",
      version: 1,
      fields: [
        { name: "title", type: "string", required: true },
        { name: "status", type: "string", required: false },
      ],
    },
  ],
  relations: [],
};

function makeProvider(overrides: Partial<SearchProvider> = {}): SearchProvider {
  return {
    name: "mock",
    search: vi.fn().mockResolvedValue([]),
    searchAll: vi.fn().mockResolvedValue([]),
    updateIndices: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function expectUnversionedIndexCall(provider: SearchProvider) {
  const [call] = vi.mocked(provider.updateIndices).mock.calls[0];
  expect(call.records[0]).not.toHaveProperty("revision");
  expect(call).not.toHaveProperty("revisions");
}

async function expectSearchConvergence(
  provider: SearchProvider,
  resource: string,
  obsoleteTitle: string,
  currentTitle: string,
  expectedIds: readonly string[],
) {
  await expect(provider.search({ resource, query: obsoleteTitle })).resolves.toEqual([]);
  await expect(provider.search({ resource, query: currentTitle })).resolves.toEqual(expectedIds);
}

async function postMutation(server: any, body: object, endpoint = "mutation"): Promise<any> {
  const req = new Request(`http://localhost/datafn/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await server.router.handle(req);
  return res.json();
}

describe("TV-HOOK-001: search index updated on successful insert mutation", () => {
  let server: any;
  let db: any;
  let provider: SearchProvider;

  beforeEach(async () => {
    db = memoryAdapter();
    await db.initialize();
    provider = makeProvider();
    server = await createDatafnServer({ allowUnknownResources: true, schema, database: db, searchProvider: provider });
  });

  it("calls updateIndices with upsert on successful insert", async () => {
    await postMutation(server, {
      resource: "tasks",
      version: "1",
      clientId: "c1",
      mutationId: "m1",
      operation: "insert",
      id: "task-1",
      record: { title: "New Task", status: "active" },
    });

    expect(provider.updateIndices).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "tasks", operation: "upsert" }),
    );
    expectUnversionedIndexCall(provider);
  });

  it("calls updateIndices with upsert on successful merge", async () => {
    await db.create({ model: "tasks", data: { id: "task-2", title: "Old" }, namespace: "datafn" });

    await postMutation(server, {
      resource: "tasks",
      version: "1",
      clientId: "c1",
      mutationId: "m2",
      operation: "merge",
      id: "task-2",
      record: { title: "New Title" },
    });

    expect(provider.updateIndices).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "tasks", operation: "upsert" }),
    );
  });
});

describe("TV-HOOK-002: search index updated on successful delete mutation", () => {
  let server: any;
  let db: any;
  let provider: SearchProvider;

  beforeEach(async () => {
    db = memoryAdapter();
    await db.initialize();
    await db.create({ model: "tasks", data: { id: "task-del", title: "To Delete" }, namespace: "datafn" });
    provider = makeProvider();
    server = await createDatafnServer({ allowUnknownResources: true, schema, database: db, searchProvider: provider });
  });

  it("calls updateIndices with delete on successful delete mutation", async () => {
    await postMutation(server, {
      resource: "tasks",
      version: "1",
      clientId: "c2",
      mutationId: "m-del",
      operation: "delete",
      id: "task-del",
    });

    expect(provider.updateIndices).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "tasks", operation: "delete" }),
    );
    expectUnversionedIndexCall(provider);
  });
});

describe("fail-soft: search index errors do not fail mutations", () => {
  it("mutation succeeds even if updateIndices throws", async () => {
    const db = memoryAdapter();
    await db.initialize();
    const provider = makeProvider({
      updateIndices: vi.fn().mockRejectedValue(new Error("Search provider down")),
    });
    const server = await createDatafnServer({ allowUnknownResources: true, schema, database: db, searchProvider: provider });

    const body = await postMutation(server, {
      resource: "tasks",
      version: "1",
      clientId: "c3",
      mutationId: "m-fail",
      operation: "insert",
      id: "task-safe",
      record: { title: "Safe Insert" },
    });

    expect(body.ok).toBe(true);
    expect(body.result.ok).toBe(true);

    const record = await db.findOne({
      model: "tasks",
      where: [{ field: "id", operator: "eq", value: "task-safe" }],
      namespace: "datafn",
    });
    expect(record).toBeTruthy();
  });
});

describe("TV-NOPROV-001: no searchProvider configured — mutations work normally", () => {
  it("insert works without search provider", async () => {
    const db = memoryAdapter();
    await db.initialize();
    const server = await createDatafnServer({ allowUnknownResources: true, schema, database: db });

    const body = await postMutation(server, {
      resource: "tasks",
      version: "1",
      clientId: "c4",
      mutationId: "m-noprov",
      operation: "insert",
      id: "task-np",
      record: { title: "No Provider" },
    });

    expect(body.ok).toBe(true);
    expect(body.result.ok).toBe(true);
  });
});

describe("TV-INIT-001: searchProvider.initialize is called on server startup", () => {
  it("calls initialize on startup with resource list", async () => {
    const db = memoryAdapter();
    await db.initialize();
    const provider = makeProvider({ initialize: vi.fn().mockResolvedValue(undefined) });
    const schemaWithIndices: DatafnSchema = {
      ...schema,
      resources: schema.resources.map((resource) => ({
        ...resource,
        indices: { search: ["title"] },
      })),
    };

    await createDatafnServer({
      allowUnknownResources: true,
      schema: schemaWithIndices,
      database: db,
      searchProvider: provider,
    });

    expect(provider.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: expect.arrayContaining([
          expect.objectContaining({ name: "tasks", searchFields: ["title"] }),
        ]),
      }),
    );
  });

  it("fails startup if initialize throws", async () => {
    const db = memoryAdapter();
    await db.initialize();
    const provider = makeProvider({ initialize: vi.fn().mockRejectedValue(new Error("Init error")) });

    await expect(
      createDatafnServer({ allowUnknownResources: true, schema, database: db, searchProvider: provider }),
    ).rejects.toThrow("Search provider initialization failed");
  });

  it("excludes resources without indices.search from initialize payload", async () => {
    const db = memoryAdapter();
    await db.initialize();
    const schemaWithIndices: DatafnSchema = {
      version: 1,
      resources: [
        {
          name: "tasks",
          version: 1,
          fields: [{ name: "title", type: "string", required: true }],
          indices: { search: ["title"] },
        },
        {
          name: "notes",
          version: 1,
          fields: [{ name: "body", type: "string", required: false }],
        },
      ],
      relations: [],
    };
    const init = vi.fn().mockResolvedValue(undefined);
    const provider = makeProvider({ initialize: init });

    await createDatafnServer({
      allowUnknownResources: true,
      schema: schemaWithIndices,
      database: db,
      searchProvider: provider,
    });

    expect(init).toHaveBeenCalledWith({
      resources: [{ name: "tasks", searchFields: ["title"] }],
    });
  });
});

describe("TV-DISP-001: searchProvider.dispose is called on server.close()", () => {
  it("calls dispose when server is closed", async () => {
    const db = memoryAdapter();
    await db.initialize();
    const provider = makeProvider({ dispose: vi.fn().mockResolvedValue(undefined) });
    const server = await createDatafnServer({ allowUnknownResources: true, schema, database: db, searchProvider: provider });

    await server.close();

    expect(provider.dispose).toHaveBeenCalledTimes(1);
  });
});

function pause() {
  let reached!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { reached = resolve; });
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  return {
    paused,
    resume,
    wait() {
      reached();
      return resumed;
    },
  };
}

async function whilePaused(
  gate: ReturnType<typeof pause>,
  pending: Promise<number | undefined>,
  during: () => Promise<void>,
  revision: number | undefined,
) {
  try {
    const paused = await Promise.race([gate.paused.then(() => true), pending.then(() => false)]);
    expect(paused).toBe(true);
    await during();
  } finally {
    gate.resume();
    expect(await pending).toBe(revision);
  }
}

async function openMemorySearchServer(
  database: ReturnType<typeof memoryAdapter>,
  schema: DatafnSchema,
  enabled = true,
  plugins: DatafnPlugin[] = [],
) {
  const provider = createMemorySearchProvider();
  const updateIndices = vi.fn(provider.updateIndices);
  const server = await createDatafnServer({
    allowUnknownResources: true,
    schema,
    database,
    plugins,
    revisions: { enabled },
    searchProvider: { ...provider, updateIndices },
  });
  return { server, provider, updateIndices };
}

it.each([true, false])("preserves an application revision field with revisions enabled=%s", async (enabled) => {
  const database = memoryAdapter();
  await database.initialize();
  const resource = "tasks";
  const whereRevisionIsData: DatafnSchema = {
    ...schema,
    resources: schema.resources.map((definition) => ({
      ...definition,
      fields: [...definition.fields, { name: "revision", type: "string", required: true }],
    })),
  };
  const { server, provider, updateIndices } = await openMemorySearchServer(database, whereRevisionIsData, enabled);
  try {
    const id = "application-task";
    const body = await postMutation(server, {
      resource, id, version: "1", operation: "insert",
      record: { title: "Document", revision: "Final draft" },
    });
    expect(body.result.ok).toBe(true);
    const [call] = updateIndices.mock.calls[0];
    expect(call.records).toMatchObject([{ id, revision: "Final draft" }]);
    expect(call.revisions).toEqual(enabled ? { [id]: 1 } : undefined);
    await expect(provider.search({ resource, query: "draft", fields: ["revision"] })).resolves.toEqual([id]);
  } finally {
    await server.close();
  }
});

it("uses the configured region for versioned index upserts and deletes", async () => {
  const database = memoryAdapter();
  await database.initialize();
  const regionId = "eu";
  const regionalPlugin = datafnMultiRegionPlugin({ regionId, directory: createMemoryIndexedDirectoryStore() });
  const { server, provider, updateIndices } = await openMemorySearchServer(database, schema, true, [regionalPlugin]);
  try {
    const resource = "tasks";
    const id = "regional-task";
    const title = "Regional task";
    const mutation = { resource, id, version: "1" };
    const search = { resource, query: title, regionFilter: [regionId] };
    expect((await postMutation(server, { ...mutation, operation: "insert", record: { title } })).result)
      .toMatchObject({ ok: true, rev: 1 });
    await expect(provider.search(search)).resolves.toEqual([id]);
    expect((await postMutation(server, { ...mutation, operation: "delete" })).result)
      .toMatchObject({ ok: true, rev: 2 });

    const [upsert, removal] = updateIndices.mock.calls.map(([params]) => params);
    expect(upsert).toMatchObject({ regionId, records: [{ id, __region: regionId }] });
    expect(removal).toMatchObject({ regionId, records: [{ id, __region: regionId }] });
    await provider.updateIndices(upsert);
    await expect(provider.search(search)).resolves.toEqual([]);
  } finally {
    await server.close();
  }
});

describe("committed search revisions", () => {
  const id = "revision-task";
  const resource = "tasks";
  const initial = "Initial title";
  const older = "Earlier title";
  const newer = "Latest title";
  let db: ReturnType<typeof memoryAdapter>;
  let server: Awaited<ReturnType<typeof createDatafnServer>>;
  let provider: SearchProvider;
  let updateIndices: ReturnType<typeof vi.fn<SearchProvider["updateIndices"]>>;
  let nextMutation: number;

  const mutate = async (
    operation: "insert" | "merge" | "delete" | "trash" | "restore",
    title?: string,
    { targetId = id, guard }: { targetId?: string; guard?: object } = {},
  ) => {
    const body = await postMutation(server, {
      resource,
      id: targetId,
      version: "1",
      clientId: "search-client",
      mutationId: String(++nextMutation),
      operation,
      ...(title !== undefined ? { record: { title } } : {}),
      ...(guard ? { if: guard } : {}),
    });
    expect(body.result).toMatchObject({ ok: true });
    return body.result.rev as number | undefined;
  };

  const transact = async (operation: "insert" | "merge" | "delete") => {
    const step = {
      resource, id, operation, version: "1",
      clientId: "search-client", mutationId: String(++nextMutation),
      ...(operation === "delete" ? {} : { record: { title: newer } }),
    };
    const response = await postMutation(server, { atomic: db.capabilities.transactions.supported, steps: [step] }, "transact");
    expect(response.result).toMatchObject({ ok: true, results: [{ ok: true, rev: 3 }] });
    expect(updateIndices).toHaveBeenCalledTimes(1);
  };

  const delayNextDelivery = () => {
    const delivery = pause();
    updateIndices.mockImplementationOnce(async (params) => {
      await delivery.wait();
      await provider.updateIndices(params);
    });
    return delivery;
  };

  beforeEach(async () => {
    const memory = memoryAdapter();
    // Put test pauses outside the memory adapter's operation queue so another
    // request can finish while the first has a revision update in flight.
    db = { ...memory, internal: { ...memory.internal } };
    await db.initialize();
    ({ server, provider, updateIndices } = await openMemorySearchServer(db, {
      ...schema,
      resources: schema.resources.map((definition) => ({ ...definition, capabilities: ["trash"] })),
    }));
    nextMutation = 0;
    expect(await mutate("insert", initial)).toBe(1);
    updateIndices.mockClear();
  });

  afterEach(async () => {
    await server.close();
  });

  it.each([
    { operation: "merge", title: newer, matches: [id] },
    { operation: "delete", title: undefined, matches: [] },
  ] as const)("keeps a newer $operation when the older upsert arrives last", async ({ operation, title, matches }) => {
    const delivery = delayNextDelivery();
    await whilePaused(delivery, mutate("merge", older), async () => {
      expect(await mutate(operation, title)).toBe(3);
    }, 2);

    const [firstCall, secondCall] = updateIndices.mock.calls.map(([params]) => params);
    expect(firstCall.records).toMatchObject([{ id, title: older, revision: 2 }]);
    if (operation === "delete") {
      expect(secondCall).toMatchObject({ operation, revisions: { [id]: 3 } });
    } else {
      expect(secondCall.records).toMatchObject([{ id, title: newer, revision: 3 }]);
    }
    await expectSearchConvergence(provider, resource, older, newer, matches);
  });

  it.each([
    { scenario: "before guarded readback", firstOperation: "merge", laterOperation: "merge" },
    { scenario: "before guarded readback", firstOperation: "merge", laterOperation: "delete" },
    { scenario: "between revision reads", firstOperation: "merge", laterOperation: "merge" },
    { scenario: "between revision reads", firstOperation: "merge", laterOperation: "delete" },
    { scenario: "after split-write assignment", firstOperation: "merge", laterOperation: "merge" },
    { scenario: "after tombstone assignment", firstOperation: "delete", laterOperation: "insert" },
  ] as const)("refreshes a $firstOperation superseded by a /transact $laterOperation $scenario", async (
    { scenario, firstOperation, laterOperation },
  ) => {
    const searchRead = pause();
    if (scenario === "after split-write assignment") {
      db.capabilities.transactions.supported = false;
      const findMany = db.internal.findMany.bind(db.internal);
      vi.spyOn(db.internal, "findMany").mockImplementationOnce(async (...args) => {
        expect(args[0]).toBe(REVISIONS_TABLE);
        await searchRead.wait();
        return findMany(...args);
      });
    } else {
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, options) => {
        const result = await transaction(fn, options);
        if (scenario === "between revision reads") {
          const findOne = db.findOne.bind(db);
          vi.spyOn(db, "findOne").mockImplementationOnce(async (params) => {
            await searchRead.wait();
            return findOne(params);
          });
        } else {
          await searchRead.wait();
        }
        return result;
      });
    }

    const pending = firstOperation === "merge"
      ? mutate("merge", older, { guard: { title: initial } })
      : mutate("delete");
    await whilePaused(searchRead, pending, () => transact(laterOperation), 2);

    const deleted = laterOperation === "delete";
    // The /transact and the superseded mutation each send the newest state.
    expect(updateIndices).toHaveBeenCalledTimes(2);
    for (const [params] of updateIndices.mock.calls) {
      expect(params).toMatchObject({
        operation: deleted ? "delete" : "upsert",
        records: [deleted ? { id } : { id, title: newer, revision: 3 }],
        revisions: { [id]: 3 },
      });
    }
    await expectSearchConvergence(provider, resource, initial, newer, deleted ? [] : [id]);
  });

  it("repairs a missed tombstone on a fresh delete and rejects it after recreation", async () => {
    const delivery = delayNextDelivery();
    await whilePaused(delivery, mutate("delete"), async () => {
      expect(await mutate("delete")).toBeUndefined();
      expect(updateIndices).toHaveBeenCalledTimes(2);
      expect(updateIndices.mock.calls[1][0]).toMatchObject({ operation: "delete", revisions: { [id]: 2 } });
      await expect(provider.search({ resource, query: initial })).resolves.toEqual([]);
      expect(await mutate("insert", newer)).toBe(3);
    }, 2);
    await expect(provider.search({ resource, query: newer })).resolves.toEqual([id]);
  });

  it.each([true, false])("repairs a failed restore delivery on a fresh no-op restore (transactions: %s)", async (transactional) => {
    db.capabilities.transactions.supported = transactional;
    await mutate("trash");
    updateIndices.mockRejectedValueOnce(new Error("Search provider down"));
    expect(await mutate("restore")).toBe(3);
    updateIndices.mockClear();
    expect(await mutate("restore")).toBeUndefined();
    expect(updateIndices.mock.calls[0][0]).toMatchObject({
      records: [{ id, trashedAt: null, revision: 3 }],
      revisions: { [id]: 3 },
    });
  });

  it("delivers a revision-zero delete for an absent legacy record", async () => {
    const legacy = { id: "legacy-task", title: "Legacy title", __ns: "datafn" };
    await provider.updateIndices({ resource, operation: "upsert", records: [legacy] });
    const response = await postMutation(server, { resource, id: legacy.id, version: "1", operation: "delete" });
    expect(response.result).toMatchObject({ ok: true });
    expect(updateIndices).toHaveBeenCalledExactlyOnceWith({
      resource, operation: "delete", records: [{ id: legacy.id, __ns: "datafn" }], revisions: { [legacy.id]: 0 },
    });
    await expect(provider.search({ resource, query: legacy.title })).resolves.toEqual([]);
  });

  it.each([
    { repair: "restore", operation: "upsert", superseding: "delete" },
    { repair: "delete", operation: "delete", superseding: "insert" },
  ] as const)("ignores a delayed legacy $repair after a revision-one $superseding", async (
    { repair, operation, superseding },
  ) => {
    const targetId = "legacy-task";
    if (repair === "restore") {
      await db.create({ model: resource, data: { id: targetId, title: older }, namespace: "datafn" });
    }
    const delivery = delayNextDelivery();
    await whilePaused(delivery, mutate(repair, undefined, { targetId }), async () => {
      expect(await mutate(superseding, superseding === "insert" ? newer : undefined, { targetId })).toBe(1);
    }, undefined);

    expect(updateIndices.mock.calls[0][0]).toMatchObject({
      operation,
      records: [operation === "upsert" ? { id: targetId, title: older, revision: 0 } : { id: targetId }],
      revisions: { [targetId]: 0 },
    });
    await expectSearchConvergence(provider, resource, older, newer, superseding === "insert" ? [targetId] : []);
  });

  it.each(["stale snapshot", "read failure"] as const)(
    "isolates search readback from the mutation transaction on %s",
    async (fault) => {
      const transaction = db.transaction.bind(db);
      const stale = fault === "stale snapshot";
      let committed = false;
      const read = db.findOne.bind(db);
      const searchReadError = new Error("Search read failed");
      vi.spyOn(db, "findOne").mockImplementation((params) => {
        if (!stale && committed && params.model === resource) throw searchReadError;
        return read(params);
      });
      vi.spyOn(db, "transaction").mockImplementationOnce(async (work, options) => {
        const result = await transaction((tx) => work({
          ...tx,
          id: "snapshot-test",
          capabilities: {
            ...tx.capabilities,
            transactions: { ...tx.capabilities.transactions, supported: true },
            operations: { ...tx.capabilities.operations, returning: !stale },
          },
          findOne: stale
            ? vi.fn().mockResolvedValue({ id, title: initial })
            : vi.fn().mockRejectedValue(searchReadError),
        }), options);
        committed = true;
        return result;
      });

      await mutate("merge", newer);
      await expect(read({ model: resource, where: [{ field: "id", operator: "eq", value: id }], namespace: "datafn" }))
        .resolves.toMatchObject({ title: newer });
      if (stale) {
        expect(updateIndices.mock.calls[0][0].records).toMatchObject([{ id, title: newer, revision: 2 }]);
      } else {
        expect(updateIndices).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { fault: "CAS conflict", firstRevision: 3, secondRevision: 2 },
    { fault: "lost acknowledgement", firstRevision: 2, secondRevision: 3 },
  ] as const)("keeps revision and row paired after a nontransactional $fault", async (
    { fault, firstRevision, secondRevision },
  ) => {
    const revisionWrite = pause();
    db.capabilities.transactions.supported = false;
    const update = db.internal.update.bind(db.internal);
    let intercepted = false;
    vi.spyOn(db.internal, "update").mockImplementation(async (table, where, data) => {
      if (table === REVISIONS_TABLE && !intercepted) {
        intercepted = true;
        if (fault === "lost acknowledgement") {
          await update(table, where, data);
          await revisionWrite.wait();
          throw new Error("Test revision acknowledgement lost");
        }
        await revisionWrite.wait();
      }
      return update(table, where, data);
    });
    await whilePaused(revisionWrite, mutate("merge", older), async () => {
      expect(await mutate("merge", newer)).toBe(secondRevision);
    }, firstRevision);
    expect(updateIndices.mock.calls.map(([params]) => params.records)).toMatchObject([
      [{ title: newer, revision: secondRevision }],
      [{ title: newer, revision: 3 }],
    ]);
    await expect(provider.search({ resource, query: newer })).resolves.toEqual([id]);
  });
});

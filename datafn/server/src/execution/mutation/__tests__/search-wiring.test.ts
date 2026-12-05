import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { createDatafnServer } from "../../../server.js";
import { memoryAdapter } from "@superfunctions/db/adapters";
import type { DatafnSchema } from "../../../core-types.js";
import type { SearchProvider } from "../../../search-provider.js";
import { createMemorySearchProvider } from "../../../testing.js";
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
    const [call] = vi.mocked(provider.updateIndices).mock.calls[0];
    expect(call.records[0]).not.toHaveProperty("revision");
    expect(call).not.toHaveProperty("revisions");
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
    const [call] = vi.mocked(provider.updateIndices).mock.calls[0];
    expect(call.records[0]).not.toHaveProperty("revision");
    expect(call).not.toHaveProperty("revisions");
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

async function openMemorySearchServer(database: ReturnType<typeof memoryAdapter>, schema: DatafnSchema, enabled = true) {
  const provider = createMemorySearchProvider();
  const updateIndices = vi.fn(provider.updateIndices);
  const server = await createDatafnServer({
    allowUnknownResources: true,
    schema,
    database,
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

  const mutate = async (operation: "insert" | "merge" | "delete" | "trash" | "restore", title?: string, guard?: object) => {
    const body = await postMutation(server, {
      resource,
      id,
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
    const first = mutate("merge", older);
    try {
      await Promise.race([delivery.paused, first]);
      expect(await mutate(operation, title)).toBe(3);
    } finally {
      delivery.resume();
      expect(await first).toBe(2);
    }

    const [firstCall, secondCall] = updateIndices.mock.calls.map(([params]) => params);
    expect(firstCall.records).toMatchObject([{ id, title: older, revision: 2 }]);
    if (operation === "delete") {
      expect(secondCall).toMatchObject({ operation, revisions: { [id]: 3 } });
    } else {
      expect(secondCall.records).toMatchObject([{ id, title: newer, revision: 3 }]);
    }
    await expect(provider.search({ resource, query: older })).resolves.toEqual([]);
    await expect(provider.search({ resource, query: newer })).resolves.toEqual(matches);
  });

  it.each([
    { when: "before", operation: "merge", expected: "upsert" },
    { when: "before", operation: "delete", expected: "delete" },
    { when: "during", operation: "merge", expected: "upsert" },
  ] as const)("indexes a $operation committed $when a guarded upsert's search read", async ({ when, operation, expected }) => {
    const searchRead = pause();
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, options) => {
      const result = await transaction(fn, options);
      if (when === "before") {
        await searchRead.wait();
      } else {
        const findOne = db.findOne.bind(db);
        vi.spyOn(db, "findOne").mockImplementationOnce(async (params) => {
          await searchRead.wait();
          return findOne(params);
        });
      }
      return result;
    });
    const first = mutate("merge", older, { title: initial });
    try {
      await Promise.race([searchRead.paused, first]);
      expect(updateIndices).not.toHaveBeenCalled();
      if (when === "before") {
        const response = await postMutation(server, { steps: [{
          resource, id, operation, version: "1",
          clientId: "search-client", mutationId: String(++nextMutation),
          ...(operation === "merge" ? { record: { title: newer } } : {}),
        }] }, "transact");
        expect(response.result).toMatchObject({ ok: true });
        expect(updateIndices).not.toHaveBeenCalled();
      } else {
        expect(await mutate(operation, newer)).toBe(3);
      }
    } finally {
      searchRead.resume();
      expect(await first).toBe(2);
    }
    expect(updateIndices).toHaveBeenCalledTimes(1);
    expect(updateIndices.mock.calls[0][0]).toMatchObject({
      operation: expected,
      records: [operation === "merge" ? { id, title: newer, revision: 3 } : { id }],
      revisions: { [id]: 3 },
    });
    await expect(provider.search({ resource, query: initial })).resolves.toEqual([]);
    await expect(provider.search({ resource, query: newer })).resolves.toEqual(operation === "merge" ? [id] : []);
  });

  it("repairs a missed tombstone on a fresh delete and rejects it after recreation", async () => {
    const delivery = delayNextDelivery();
    const first = mutate("delete");
    try {
      await Promise.race([delivery.paused, first]);
      expect(await mutate("delete")).toBeUndefined();
      expect(updateIndices).toHaveBeenCalledTimes(2);
      expect(updateIndices.mock.calls[1][0]).toMatchObject({ operation: "delete", revisions: { [id]: 2 } });
      await expect(provider.search({ resource, query: initial })).resolves.toEqual([]);
      expect(await mutate("insert", newer)).toBe(3);
    } finally {
      delivery.resume();
      expect(await first).toBe(2);
    }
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

  it("delivers an unversioned delete for an absent legacy record", async () => {
    const legacy = { id: "legacy-task", title: "Legacy title", __ns: "datafn" };
    await provider.updateIndices({ resource, operation: "upsert", records: [legacy] });
    const response = await postMutation(server, { resource, id: legacy.id, version: "1", operation: "delete" });
    expect(response.result).toMatchObject({ ok: true });
    expect(updateIndices).toHaveBeenCalledExactlyOnceWith({
      resource, operation: "delete", records: [{ id: legacy.id, __ns: "datafn" }],
    });
    await expect(provider.search({ resource, query: legacy.title })).resolves.toEqual([]);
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
    { fault: "CAS conflict", firstRevision: 3, firstTitle: newer, secondRevision: 2 },
    { fault: "lost acknowledgement", firstRevision: 2, firstTitle: older, secondRevision: 3 },
  ] as const)("keeps revision and row paired after a nontransactional $fault", async (
    { fault, firstRevision, firstTitle, secondRevision },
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
    const first = mutate("merge", older);
    try {
      await Promise.race([revisionWrite.paused, first]);
      expect(await mutate("merge", newer)).toBe(secondRevision);
    } finally {
      revisionWrite.resume();
      expect(await first).toBe(firstRevision);
    }
    expect(updateIndices.mock.calls.map(([params]) => params.records)).toMatchObject([
      [{ title: newer, revision: secondRevision }],
      [{ title: firstTitle, revision: firstRevision }],
    ]);
    await expect(provider.search({ resource, query: newer })).resolves.toEqual([id]);
  });
});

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

async function postMutation(server: any, body: object): Promise<any> {
  const req = new Request("http://localhost/datafn/mutation", {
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

  const mutate = async (operation: "insert" | "merge" | "delete", title?: string, guard?: object) => {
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
    provider = createMemorySearchProvider();
    updateIndices = vi.fn(provider.updateIndices);
    server = await createDatafnServer({
      allowUnknownResources: true,
      schema,
      database: db,
      revisions: { enabled: true },
      searchProvider: { ...provider, updateIndices },
    });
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

  it("keeps the guarded write's own row and revision when a later commit precedes its callback", async () => {
    const afterCommit = pause();
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, options) => {
      const result = await transaction(fn, options);
      await afterCommit.wait();
      return result;
    });
    const first = mutate("merge", older, { title: initial });
    try {
      await Promise.race([afterCommit.paused, first]);
      expect(updateIndices).not.toHaveBeenCalled();
      expect(await mutate("merge", newer)).toBe(3);
    } finally {
      afterCommit.resume();
      expect(await first).toBe(2);
    }
    expect(updateIndices.mock.calls.map(([params]) => params.records)).toMatchObject([
      [{ title: newer, revision: 3 }],
      [{ title: older, revision: 2 }],
    ]);
  });

  it("ignores a delayed tombstone after the record is recreated", async () => {
    const delivery = delayNextDelivery();
    const first = mutate("delete");
    try {
      await Promise.race([delivery.paused, first]);
      expect(await mutate("delete")).toBeUndefined();
      expect(updateIndices).toHaveBeenCalledTimes(1);
      expect(await mutate("insert", newer)).toBe(3);
    } finally {
      delivery.resume();
      expect(await first).toBe(2);
    }
    await expect(provider.search({ resource, query: newer })).resolves.toEqual([id]);
  });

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

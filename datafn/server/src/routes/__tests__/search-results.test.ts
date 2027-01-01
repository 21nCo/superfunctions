/**
 * What POST /datafn/search returns, without a search provider and with one that
 * is configured: the database search answers in both, and the provider is not asked.
 */
import { afterEach, describe, expect, it } from "vitest";
import { memoryAdapter } from "@superfunctions/db/adapters";
import type { IndexedDirectoryStoreAdapter } from "@superfunctions/db";
import type { DatafnSchema } from "../../core-types.js";
import type { SearchProvider } from "../../search-provider.js";
import { datafnMultiRegionPlugin } from "../../plugins/multi-region.js";
import { createDatafnServer } from "../../server.js";

type Row = Record<string, unknown> & { id: string };
type Grant = { resourceNs: string; resourceId: string | null; principalId: string; resourceType?: string };

const GROUP = "org:one";
const OTHER_GROUP = "org:two";
const REGION = "eu";

const schema: DatafnSchema = {
  resources: [
    {
      name: "notes",
      version: 1,
      capabilities: [
        "timestamps", "audit", "trash", "archivable",
        { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } },
      ],
      indices: { base: [], search: ["title", "body"], vector: [] },
      fields: [
        { name: "title", type: "string", required: true },
        { name: "body", type: "string", required: false },
        { name: "internal", type: "string", required: false },
      ],
      permissions: { read: { fields: ["title", "body"] }, write: { fields: ["title", "body", "internal"] } },
    },
    {
      // Without search fields, every text field of the type is searched.
      name: "tasks",
      version: 1,
      capabilities: ["trash", "archivable"],
      fields: [
        { name: "title", type: "string", required: true },
        { name: "internal", type: "string", required: false },
      ],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title", "internal"] } },
    },
    {
      name: "tags",
      version: 1,
      fields: [{ name: "label", type: "string", required: true }],
      permissions: { read: { fields: ["label"] }, write: { fields: ["label"] } },
    },
    {
      name: "books",
      version: 1,
      fields: [
        { name: "title", type: "string", required: true },
        { name: "authorId", type: "string", required: false },
      ],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title", "authorId"] } },
    },
    {
      name: "authors",
      version: 1,
      fields: [{ name: "name", type: "string", required: true }],
      permissions: { read: { fields: ["name"] }, write: { fields: ["name"] } },
    },
    {
      // Its relation keys are not readable.
      name: "links",
      version: 1,
      fields: [{ name: "title", type: "string", required: true }],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title"] } },
    },
    {
      // Not all of its search fields hold text.
      name: "items",
      version: 1,
      indices: { base: [], search: ["title", "price", "labels", "due"], vector: [] },
      fields: [
        { name: "title", type: "string", required: true },
        { name: "price", type: "number", required: false },
        { name: "labels", type: "array", required: false },
        { name: "due", type: "date", required: false },
        { name: "internal", type: "string", required: false },
      ],
      permissions: { read: { fields: ["title", "price", "labels", "due"] }, write: { fields: ["title"] } },
    },
    {
      name: "drafts",
      version: 1,
      fields: [{ name: "title", type: "string", required: true }],
    },
  ],
  relations: [{
    from: "tasks", to: "tags", type: "many-one", relation: "tag", inverse: "tasks", fkField: "tagId",
    inheritsInactive: true,
  }, {
    from: "tags", to: "tags", type: "many-one", relation: "parent", inverse: "children", fkField: "parentId",
  }, {
    from: "books", to: "authors", type: "many-one", relation: "author", inverse: "books", fkField: "authorId",
  }, {
    from: "links", to: ["tags", "authors"], type: "many-one", relation: "target", inverse: "links", fkField: "targetId",
  }, {
    from: "authors", to: "links", type: "one-many", relation: "written", inverse: "writer",
  }],
};

/** Takes records for its index, and fails when it is asked for hits. */
function unaskedProvider(): SearchProvider {
  const fail = async (): Promise<never> => {
    throw new Error("the search provider was asked");
  };
  return { name: "unasked", search: fail, searchAll: fail, updateIndices: async () => undefined };
}

function grantDirectory(grants: Grant[]): IndexedDirectoryStoreAdapter {
  return {
    get: async () => null,
    put: async () => undefined,
    putIfAbsent: async () => ({ inserted: true }),
    update: async (record) => record,
    delete: async () => undefined,
    query: async ({ value }) => ({
      records: grants
        .map((grant, index) => ({ id: `grant:${index}`, resourceType: "notes", resourceRegion: REGION, ...grant }))
        .filter((grant) => value === `${grant.principalId}#${grant.resourceType}`)
        .map((grant) => ({ key: grant.id, value: JSON.stringify(grant), indexes: {} })),
    }),
  };
}

const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

type Mode = "without a provider" | "with a provider";

async function setup(mode: Mode, grants?: Grant[], allowUnknownResources?: boolean) {
  const db = memoryAdapter();
  await db.initialize();
  // The other group's records are stored apart, so that both groups can hold the same id.
  const otherDb = memoryAdapter();
  await otherDb.initialize();
  const findMany = db.findMany.bind(db);
  db.findMany = (params) => (params.namespace === OTHER_GROUP ? otherDb.findMany(params) : findMany(params));
  (db.capabilities.operations as { fulltext?: boolean }).fulltext = true;
  const server = await createDatafnServer<{ user?: string }>({
    schema,
    allowUnknownResources,
    database: db,
    searchProvider: mode === "with a provider" ? unaskedProvider() : undefined,
    plugins: grants ? [datafnMultiRegionPlugin({ regionId: REGION, directory: grantDirectory(grants) })] : [],
    context: async (request) => ({ user: request.headers.get("x-user") ?? undefined }),
    namespaceProvider: { getNamespace: () => GROUP, getActorId: (ctx) => ctx.user },
  });
  servers.push(server);

  const post = async (user: string | undefined, path: string, body: unknown, signal?: AbortSignal) => {
    const response = await server.router.handle(new Request(`http://localhost/datafn/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(user ? { "x-user": user } : {}) },
      body: JSON.stringify(body),
      signal,
    }));
    return { status: response.status, body: (await response.json()) as any };
  };
  let mutations = 0;
  return {
    db,
    server,
    post,
    /** Runs `onRead` with each read of the database from now on, before its rows are returned. */
    onRead(onRead: (params: Parameters<typeof findMany>[0]) => void) {
      const read = db.findMany;
      db.findMany = (async (params: Parameters<typeof findMany>[0]) => {
        const rows = await read(params);
        onRead(params);
        return rows;
      }) as typeof db.findMany;
    },
    /** From now on, each read for which `failure` returns a message fails with it. */
    failReads(failure: (params: Parameters<typeof findMany>[0]) => string | undefined) {
      const read = db.findMany;
      db.findMany = (async (params: Parameters<typeof findMany>[0]) => {
        const message = failure(params);
        if (message) throw new Error(message);
        return read(params);
      }) as typeof db.findMany;
    },
    /** Stores a record as it is. */
    async put(resource: string, record: Row, namespace = GROUP) {
      const store = namespace === OTHER_GROUP ? otherDb : db;
      await store.create({ model: resource, data: { ...record, __ns: namespace }, namespace });
    },
    async mutate(user: string, mutation: Record<string, unknown>) {
      mutations += 1;
      const { body } = await post(user, "mutation", {
        resource: "notes", version: 1, clientId: `client-${user}`, mutationId: `mutation-${mutations}`, ...mutation,
      });
      expect(body).toMatchObject({ ok: true, result: { ok: true } });
    },
    async search(user: string | undefined, body: Record<string, unknown>): Promise<Array<Record<string, any>>> {
      const { status, body: reply } = await post(user, "search", body);
      expect(reply.error).toBeUndefined();
      expect(status).toBe(200);
      return reply.result.results;
    },
    query: (user: string | undefined, body: Record<string, unknown>) =>
      post(user, "query", { resource: "notes", version: 1, ...body }),
  };
}

const ids = (hits: Array<Record<string, any>>) => hits.map((hit) => `${hit.resource}/${hit.id}`).sort();
const share = { id: "n1", shareWith: { principalId: "user:bo", level: "viewer" } };

describe.each(["without a provider", "with a provider"] as const)("search results of the database (%s)", (mode) => {
  describe("records of a private type", () => {
    async function withNote() {
      const app = await setup(mode);
      await app.mutate("ann", { operation: "insert", id: "n1", record: { title: "alpha plan", body: "by ann" } });
      return app;
    }

    it("returns a record to its creator", async () => {
      const app = await withNote();
      expect(await app.search("ann", { query: "alpha" }))
        .toMatchObject([{ resource: "notes", id: "n1", data: { title: "alpha plan", body: "by ann" } }]);
    });

    it.each([
      ["every type", {}],
      ["named types", { resources: ["notes"] }],
      ["a select", { select: ["title", "createdBy"] }],
      ["a filter", { filters: { notes: { createdBy: "ann" } } }],
    ])("follows record access as a query does, with %s", async (_name, options) => {
      const app = await withNote();
      expect(ids(await app.search("bo", { query: "alpha", ...options }))).toEqual([]);
      await app.mutate("ann", { operation: "share", ...share });
      expect(ids(await app.search("bo", { query: "alpha", ...options }))).toEqual(["notes/n1"]);
      await app.mutate("ann", { operation: "unshare", ...share });
      expect(ids(await app.search("bo", { query: "alpha", ...options }))).toEqual([]);
    });

    it("returns none to a request without a user", async () => {
      const app = await withNote();
      await app.put("tags", { id: "g1", label: "alpha" });
      expect(ids(await app.search(undefined, { query: "alpha" }))).toEqual(["tags/g1"]);
    });

    it("returns every record to a member with a grant for the whole type", async () => {
      const app = await withNote();
      await app.db.create({
        model: "__datafn_permissions_global",
        data: {
          id: "scope", resourceType: "notes", resourceNs: GROUP, resourceId: null, principalId: "user:bo",
          level: "viewer", grantKind: "scope", revokedAt: null, __ns: GROUP,
        },
        namespace: GROUP,
      });
      expect((await app.query("bo", {})).body.result.data).toMatchObject([{ id: "n1" }]);
      expect(ids(await app.search("bo", { query: "alpha" }))).toEqual(["notes/n1"]);
    });

    it.runIf(mode === "without a provider")("gives server.search every record of the group", async () => {
      const app = await withNote();
      expect(ids((await app.server.search({ query: "alpha" }, {})).results)).toEqual(["notes/n1"]);
    });

    it("gives executor.search the records of its caller", async () => {
      const app = await withNote();
      const results = async (user: string) =>
        ids((await app.server.executor.search({ query: "alpha" }, { user }) as { results: [] }).results);
      expect(await results("ann")).toEqual(["notes/n1"]);
      expect(await results("bo")).toEqual([]);
    });
  });

  describe("limits", () => {
    it.each([
      ["limit", { limit: 2 }],
      ["limitPerResource", { limitPerResource: 2 }],
      ["limitPerResource under a high limit", { limit: 10_000, limitPerResource: 2 }],
    ])("fills %s with records the caller may read", async (_name, options) => {
      const app = await setup(mode);
      for (let i = 10; i < 40; i++) {
        await app.put("notes", { id: `a${i}`, title: "alpha alpha", createdBy: "ann" });
        await app.put("tasks", { id: `t${i}`, title: "alpha alpha", trashedAt: 1 });
      }
      for (const id of ["z1", "z2", "z3"]) await app.put("notes", { id, title: "alpha", createdBy: "bo" });
      expect(ids(await app.search("bo", { query: "alpha", ...options }))).toEqual(["notes/z1", "notes/z2"]);
    });
  });

  describe("fields", () => {
    const task = { id: "t1", title: "alpha task", internal: "sigma", storageKey: "omega" };

    it.each([
      ["without select", {}, { id: "t1", title: "alpha task" }],
      ["with an empty select", { select: [] }, { id: "t1", title: "alpha task" }],
      ["with select", { select: ["title"] }, { title: "alpha task" }],
    ])("returns the readable fields of the type %s", async (_name, options, data) => {
      const app = await setup(mode);
      await app.put("tasks", task);
      const [hit] = await app.search("ann", { query: "alpha", ...options });
      expect(hit.data).toEqual(data);
    });

    it.each([
      ["select of a withheld field", { select: ["internal"] }, { select: ["internal"] }],
      ["fields with a withheld field", { fields: ["internal"] }, { search: { query: "alpha", fields: ["internal"] } }],
      ["a filter on a withheld field", { filters: { tasks: { internal: "sigma" } } }, { filters: { internal: "sigma" } }],
    ])("refuses %s as a query does", async (_name, search, query) => {
      const app = await setup(mode);
      await app.put("tasks", task);
      const refused = await app.query("ann", { resource: "tasks", ...query });
      expect(refused.body.ok).toBe(false);
      const reply = await app.post("ann", "search", { query: "alpha", resources: ["tasks"], ...search });
      expect(reply.status).toBe(refused.status);
      expect(reply.body.error.code).toBe(refused.body.error.code);
    });

    it("returns and finds nothing by a column the type does not name", async () => {
      const app = await setup(mode);
      await app.put("tasks", task);
      const [hit] = await app.search("ann", { query: "alpha", select: ["title", "storageKey"] });
      expect(hit.data).toEqual({ title: "alpha task" });
      expect(await app.search("ann", { query: "omega", fields: ["storageKey"] })).toEqual([]);
    });

    it("selects a field that only some of the searched types have", async () => {
      const app = await setup(mode);
      await app.put("tasks", { id: "t1", title: "alpha" });
      await app.put("tags", { id: "g1", label: "alpha" });
      const hits = await app.search("ann", { query: "alpha", select: ["label"] });
      expect(hits.map((hit) => [hit.id, hit.data])).toEqual(expect.arrayContaining([["t1", {}], ["g1", { label: "alpha" }]]));
    });

    it.each(["sigma", "omega"])("matches on readable fields only (%s)", async (query) => {
      const app = await setup(mode);
      await app.put("tasks", task);
      await app.put("tags", { id: "g1", label: `${query} tag` });
      expect(ids(await app.search("ann", { query }))).toEqual(["tags/g1"]);
    });

    it("does not filter on a column the type does not name", async () => {
      const app = await setup(mode);
      await app.put("tasks", task);
      expect(ids(await app.search("ann", { query: "alpha", filters: { tasks: { storageKey: "omega" } } }))).toEqual([]);
    });
  });

  describe("filters over a relation whose key cannot be read", () => {
    async function withRelated(hidden: Record<string, unknown> = {}) {
      const app = await setup(mode);
      await app.put("tags", { id: "g1", label: "alpha one" });
      await app.put("tags", { id: "g2", label: "alpha two" });
      await app.put("tasks", { id: "t1", title: "alpha first", tagId: "g1", ...hidden });
      await app.put("tasks", { id: "t2", title: "alpha second", tagId: "g2" });
      await app.put("tasks", { id: "t3", title: "alpha third" });
      await app.put("authors", { id: "a1", name: "alpha ada" });
      await app.put("authors", { id: "a2", name: "alpha eve" });
      await app.put("books", { id: "b1", title: "alpha book", authorId: "a2" });
      await app.put("links", { id: "l1", title: "alpha link", targetId: "a1", targetResource: "authors", writerId: "a2" });
      return app;
    }

    it.each([
      ["tags", { tasks: { $any: { title: "alpha first" } } }, ["g1"]],
      ["tags", { tasks: { $all: { title: "alpha first" } } }, ["g1"]],
      ["tags", { tasks: { $none: { title: "alpha first" } } }, ["g2"]],
      ["tags", { "tasks.title": { contains: "second" } }, ["g2"]],
      ["tags", { $or: [{ tasks: { $any: { title: "alpha second" } } }, { label: "none" }] }, ["g2"]],
      ["tags", { tasks: { $any: { tag: { $any: { label: "alpha two" } } } } }, ["g2"]],
      ["tasks", { "tag.label": "alpha one" }, ["t1"]],
      ["tasks", { tag: { $any: { label: "alpha one" } } }, ["t1"]],
      ["tasks", { tag: { $none: { label: "alpha one" } } }, ["t2", "t3"]],
      ["authors", { books: { $any: { title: "alpha book" } } }, ["a2"]],
      ["authors", { books: { $none: { title: "alpha book" } } }, ["a1"]],
      ["authors", { "books.title": "alpha book" }, ["a2"]],
      ["books", { "author.name": "alpha eve" }, ["b1"]],
      ["authors", { links: { $any: { title: "alpha link" } } }, ["a1"]],
      ["authors", { written: { $any: { title: "alpha link" } } }, ["a2"]],
      ["links", { target: { $any: { id: "a1" } } }, ["l1"]],
    ])("find what a query finds (%s %j)", async (resource, filters, expected) => {
      const app = await withRelated();
      const queried = await app.query("ann", { resource, filters });
      // A query does not take a quantifier inside of $or.
      const supported = !("$or" in filters);
      expect(queried.body.ok).toBe(supported);
      if (supported) expect(queried.body.result.data.map((row: Row) => row.id).sort()).toEqual(expected);
      const hits = await app.search("ann", { query: "alpha", filters: { [resource]: filters } });
      expect(hits.filter((hit) => hit.resource === resource).map((hit) => hit.id).sort()).toEqual(expected);
      // The keys are not among the returned fields.
      expect(Object.keys(Object.assign({}, ...hits.map((hit) => hit.data))).sort()).toEqual(["id", "label", "name", "title"]);
    });

    it.each([
      ["tags", { tasks: { $any: { internal: "sigma" } } }],
      ["tags", { tasks: { $none: { tagId: "g1" } } }],
      ["tags", { "tasks.internal": "sigma" }],
      ["tags", { $or: [{ "tasks.tagId": "g1" }] }],
      ["tasks", { tagId: "g1" }],
      ["tasks", { $or: [{ tagId: { ne: "g1" } }, { title: "none" }] }],
      ["authors", { books: { $any: { authorId: "a2" } } }],
      ["authors", { links: { $any: { targetResource: "authors" } } }],
      ["links", { writer: { $any: { name: "alpha eve" } } }],
    ])("are refused as in a query when they name a withheld field (%s %j)", async (resource, filters) => {
      const app = await withRelated();
      expect((await app.query("ann", { resource, filters })).body.ok).toBe(false);
      const reply = await app.post("ann", "search", { query: "alpha", filters: { [resource]: filters } });
      expect([reply.status, reply.body.error.code]).toEqual([403, "FORBIDDEN"]);
    });

    it.each([
      ["tags", { tasks: { $any: { storageKey: "omega" } } }, []],
      ["tags", { tasks: { $any: { storageKey: { ne: "omega" } } } }, ["g1", "g2"]],
      ["tags", { tasks: { $none: { storageKey: "omega" } } }, ["g1", "g2"]],
      ["tasks", { storageKey: { ne: "omega" } }, ["t1", "t2", "t3"]],
      ["authors", { written: { $any: { writerId: "a2" } } }, []],
      ["authors", { written: { $any: { writerId: { ne: "a2" } } } }, ["a2"]],
    ])("find the same whatever a column the type does not name holds (%s %j)", async (resource, filters, expected) => {
      for (const hidden of [{}, { storageKey: "omega", internal: "omega" }, { storageKey: "sigma" }]) {
        const app = await withRelated(hidden);
        const hits = await app.search("ann", { query: "alpha", filters: { [resource]: filters } });
        expect(hits.filter((hit) => hit.resource === resource).map((hit) => hit.id).sort()).toEqual(expected);
      }
    });
  });

  describe("types without a read policy", () => {
    async function withDraft(allowUnknownResources?: boolean) {
      const app = await setup(mode, undefined, allowUnknownResources);
      await app.put("drafts", { id: "d1", title: "alpha" });
      await app.put("tags", { id: "g1", label: "alpha" });
      return app;
    }

    it("are left out, and refused by name as in a query", async () => {
      const app = await withDraft();
      expect(ids(await app.search("ann", { query: "alpha" }))).toEqual(["tags/g1"]);
      const refused = await app.query("ann", { resource: "drafts" });
      const reply = await app.post("ann", "search", { query: "alpha", resources: ["drafts", "tags"] });
      expect([reply.status, reply.body.error.code]).toEqual([refused.status, refused.body.error.code]);
      expect(reply.status).toBe(403);
    });

    it("are searched with allowUnknownResources", async () => {
      const app = await withDraft(true);
      expect(ids(await app.search("ann", { query: "alpha" }))).toEqual(["drafts/d1", "tags/g1"]);
    });
  });

  describe("trash and archive", () => {
    it.each([
      [undefined, ["tasks/kept"]],
      [{ includeTrashed: true }, ["tasks/kept", "tasks/trashed"]],
      [{ includeArchived: true }, ["tasks/archived", "tasks/kept"]],
      [{ includeTrashed: true, includeArchived: true }, ["tasks/archived", "tasks/kept", "tasks/trashed"]],
    ])("has the default and the switches of a query (%j)", async (metadata, expected) => {
      const app = await setup(mode);
      await app.put("tasks", { id: "kept", title: "alpha" });
      await app.put("tasks", { id: "trashed", title: "alpha", trashedAt: 1 });
      await app.put("tasks", { id: "archived", title: "alpha", isArchived: true });
      const queried = await app.query("ann", { resource: "tasks", metadata });
      expect(queried.body.result.data.map((row: Row) => `tasks/${row.id}`).sort()).toEqual(expected);
      expect(ids(await app.search("ann", { query: "alpha", metadata }))).toEqual(expected);
    });

    it("leaves out records with an inactive ancestor as a query does", async () => {
      const app = await setup(mode);
      await app.put("tasks", { id: "kept", title: "alpha" });
      await app.put("tasks", { id: "inactive", title: "alpha", isAncestorInactive: true });
      for (const [metadata, expected] of [
        [undefined, ["tasks/kept"]],
        [{ includeAncestorInactive: true }, ["tasks/inactive", "tasks/kept"]],
      ] as const) {
        const queried = await app.query("ann", { resource: "tasks", metadata });
        expect(queried.body.result.data.map((row: Row) => `tasks/${row.id}`).sort()).toEqual(expected);
        expect(ids(await app.search("ann", { query: "alpha", metadata }))).toEqual(expected);
      }
    });

    it("takes the options in executor.search", async () => {
      const app = await setup(mode);
      await app.put("tasks", { id: "trashed", title: "alpha", trashedAt: 1 });
      const search = (metadata?: { includeTrashed: boolean }) =>
        app.server.executor.search({ query: "alpha", metadata }, { user: "ann" });
      expect(ids((await search()).results)).toEqual([]);
      expect(ids((await search({ includeTrashed: true })).results)).toEqual(["tasks/trashed"]);
    });

    it.runIf(mode === "without a provider")("gives server.search trashed and archived records", async () => {
      const app = await setup(mode);
      await app.put("tasks", { id: "trashed", title: "alpha", trashedAt: 1 });
      await app.put("tasks", { id: "archived", title: "alpha", isArchived: true });
      expect(ids((await app.server.search({ query: "alpha" }, {})).results)).toEqual(["tasks/archived", "tasks/trashed"]);
    });
  });

  it("looks for the text in readable fields of the searched types only", async () => {
    const app = await setup(mode, undefined, true);
    const read = new Set<string>();
    app.onRead(({ model, where }) => where
      .filter(({ operator }) => operator === "contains")
      .forEach(({ field }) => read.add(`${model}.${field}`)));
    await app.search("ann", { query: "alpha", resources: ["tasks", "drafts"] });
    expect([...read].sort()).toEqual(["drafts.title", "tasks.title", "tasks.trashedBy"]);
  });

  it("finds a record when some search fields do not hold text", async () => {
    const app = await setup(mode);
    await app.put("items", { id: "i1", title: "alpha", price: 5, labels: ["alpha"], due: 1 });
    app.onRead(({ where }) => {
      const field = where.find(({ operator }) => operator === "contains")?.field;
      if (["price", "labels", "due"].includes(String(field))) throw new Error("the column has no text search");
    });
    expect(ids(await app.search("ann", { query: "alpha" }))).toEqual(["items/i1"]);
  });

  it("leaves out the types that have none of the named fields", async () => {
    const app = await setup(mode);
    await app.put("tags", { id: "g1", label: "alpha" });
    await app.put("books", { id: "b1", title: "alpha" });
    expect(ids(await app.search("ann", { query: "alpha", fields: ["title"] }))).toEqual(["books/b1"]);
    expect(ids(await app.search("ann", { query: "alpha", fields: ["title", "label"] }))).toEqual(["books/b1", "tags/g1"]);
    expect(ids(await app.search("ann", { query: "alpha", fields: [] }))).toEqual(["books/b1", "tags/g1"]);
  });

  it.each([
    ["a column the type does not name", "tags", "label", "storageKey"],
    ["a relation key", "tags", "label", "parentId"],
    ["a withheld field", "tasks", "title", "internal"],
    ["a relation key next to a withheld field", "tasks", "title", "tagId"],
  ])("returns the same whatever %s holds", async (_field, resource, text, column) => {
    const answers = async (hidden: Record<string, unknown>) => {
      const app = await setup(mode);
      for (let i = 10; i < 30; i++) {
        await app.put(resource, { id: `a${i}`, [text]: `alpha ${i}` });
        await app.put("tasks", { id: `t${i}`, title: "alpha alpha alpha", trashedAt: 1, ...hidden });
      }
      for (const id of ["b1", "b2"]) await app.put(resource, { id, [text]: "one alpha", ...hidden });
      for (const id of ["c1", "c2"]) await app.put(resource, { id, [text]: "other", ...hidden });
      const replies = [];
      for (const query of ["alpha", "sigma"]) {
        for (const options of [{}, { limit: 1 }, { limit: 3 }, { limitPerResource: 2 }, { resources: [resource], limit: 21 }]) {
          replies.push(await app.search("ann", { query, ...options }));
        }
      }
      return replies;
    };
    const expected = await answers({});
    expect(expected.map((hits) => hits.length)).toEqual([22, 1, 3, 2, 21, 0, 0, 0, 0, 0]);
    for (const value of ["", "alpha", "alpha alpha alpha", "sigma"]) {
      expect(await answers({ [column]: value })).toEqual(expected);
    }
  });

  describe("groups", () => {
    const texts = (hits: Array<Record<string, any>>) => hits.map((hit) => [hit.id, hit.data.title, hit.score]);

    it.each([["one record", "x"], ["the whole type", null]])(
      "finds the records of the own group only, with a grant for %s of another", async (_name, resourceId) => {
        const app = await setup(mode, [{ resourceNs: OTHER_GROUP, resourceId, principalId: "user:bo" }]);
        await app.put("notes", { id: "x", title: "own alpha", createdBy: "bo" });
        await app.put("notes", { id: "x", title: "alpha two", createdBy: "cy" }, OTHER_GROUP);
        await app.put("notes", { id: "y", title: "own text", createdBy: "bo" });
        await app.put("notes", { id: "y", title: "alpha three", createdBy: "cy" }, OTHER_GROUP);
        expect(texts(await app.search("bo", { query: "alpha" }))).toEqual([["x", "own alpha", 1 / 5]]);
      });
  });

  describe("a stopped search", () => {
    const body = { query: "alpha", resources: ["notes", "tasks"] };
    async function withRecords(own: boolean) {
      const app = await setup(mode);
      await app.put("notes", { id: "n1", title: own ? "alpha" : "beta", createdBy: "bo" });
      return app;
    }

    it.each([["with", true], ["without", false]])("ends with DFQL_ABORTED at each read, %s hits", async (_name, own) => {
      const counted = await withRecords(own);
      let reads = 0;
      counted.onRead(() => void (reads += 1));
      expect(await counted.search("bo", body)).toHaveLength(own ? 1 : 0);
      // Three text fields, and what the record access of the private type reads.
      expect(reads).toBeGreaterThanOrEqual(own ? 5 : 3);
      for (const failing of [false, true]) {
        for (let stopAt = 1; stopAt <= reads; stopAt++) {
          const app = await withRecords(own);
          const stop = new AbortController();
          let read = 0;
          app.onRead(() => {
            if (++read !== stopAt) return;
            stop.abort();
            if (failing) throw new Error("read stopped");
          });
          const { status, body: reply } = await app.post("bo", "search", body, stop.signal);
          expect([stopAt, status, reply.error?.code]).toEqual([stopAt, 400, "DFQL_ABORTED"]);
        }
      }
    });
  });

  it.each([["title", false], ["internal", false], ["title", true]])(
    "ends with DFQL_ABORTED when it is stopped before the search begins (select %s, failing read %s)",
    async (select, failing) => {
      const app = await setup(mode);
      const stop = new AbortController();
      app.onRead(({ model }) => {
        expect(model).toBe("datafnTimezoneChange");
        stop.abort();
        if (failing) throw new Error("read stopped");
      });
      const { status, body } = await app.post("ann", "search", {
        query: "alpha", resources: ["items"], select: [select], temporal: { field: "due", op: "today" },
      }, stop.signal);
      expect([status, body.error?.code]).toEqual([400, "DFQL_ABORTED"]);
    });

  describe("a table the database does not have", () => {
    const missing = (model: string) => `Drizzle adapter: no table mapping for model "${model}" (resolved to "${model}").`;
    async function withTag(failure: Parameters<Awaited<ReturnType<typeof setup>>["failReads"]>[0]) {
      const app = await setup(mode);
      await app.put("tags", { id: "g1", label: "alpha" });
      app.failReads(failure);
      return app;
    }

    it.each([[["datafnTimezoneChange"]], [["kv"]], [["datafnTimezoneChange", "kv"]]])(
      "leaves out the built-in %j", async (absent) => {
        const app = await withTag(({ model }) => absent.includes(model) ? missing(model) : undefined);
        expect(ids(await app.search("ann", { query: "alpha" }))).toEqual(["tags/g1"]);
        expect(ids((await app.server.executor.search({ query: "alpha" }, { user: "ann" })).results)).toEqual(["tags/g1"]);
      });

    it.each<[string, Parameters<typeof withTag>[0]]>([
      ["a type of the app has no table", ({ model }) => model === "books" ? missing(model) : undefined],
      ["the read of a built-in table fails", ({ model }) => model === "kv" ? "connection lost" : undefined],
      ["a built-in table needs another one that is missing", ({ model, where }) =>
        model === "kv" && where.some(({ operator }) => operator === "contains") ? "no such table: other" : undefined],
    ])("reports an error when %s", async (_name, failure) => {
      const app = await withTag(failure);
      const reply = await app.post("ann", "search", { query: "alpha" });
      expect([reply.status, reply.body.ok, reply.body.error?.code]).toEqual([400, false, "DFQL_UNSUPPORTED"]);
      expect(reply.body.result).toBeUndefined();
    });
  });

  describe("a failing lookup of the record access", () => {
    const records = {
      "no match": { title: "beta", body: "beta", createdBy: "bo" },
      "a readable match": { title: "alpha", body: "beta", createdBy: "bo" },
      "a readable match in the second field": { title: "beta", body: "alpha", createdBy: "bo" },
      "a hidden match": { title: "alpha", body: "beta", createdBy: "ann" },
      "a hidden match in the second field": { title: "beta", body: "alpha", createdBy: "ann" },
    };

    it.each([
      ["every type", undefined],
      ["the type", ["notes"]],
      ["the type twice", ["notes", "notes"]],
      ["the type after another", ["tags", "notes"]],
    ])("gives one answer whatever matches, for %s", async (_name, resources) => {
      for (const failing of ["own records", "grants"]) {
        const replies: Record<string, unknown> = {};
        for (const [name, record] of Object.entries(records)) {
          const app = await setup(mode);
          await app.put("notes", { id: "n1", ...record });
          let lookups = 0;
          app.failReads(({ model, where }) => {
            const isLookup = failing === "grants"
              ? model === "__datafn_permissions_global"
              : model === "notes" && where.some(({ field }) => field === "createdBy");
            if (isLookup) lookups += 1;
            return isLookup ? "the lookup failed" : undefined;
          });
          const { status, body } = await app.post("bo", "search", { query: "alpha", resources });
          replies[name] = { status, body, lookups };
        }
        const expected = { status: 400, body: { ok: false, error: { code: "DFQL_UNSUPPORTED" } }, lookups: 1 };
        expect(replies["no match"]).toMatchObject(expected);
        for (const reply of Object.values(replies)) expect(reply).toEqual(replies["no match"]);
      }
    });
  });

  it("reports a database without text search", async () => {
    const app = await setup(mode);
    (app.db.capabilities.operations as { fulltext?: boolean }).fulltext = false;
    await app.put("tags", { id: "g1", label: "alpha" });
    const reply = await app.post("ann", "search", { query: "alpha" });
    expect([reply.status, reply.body.error.code]).toEqual([400, "DFQL_UNSUPPORTED"]);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error.message).toMatch(
      mode === "with a provider" ? /Search one type at a time/ : /^No search provider configured/,
    );
  });
});

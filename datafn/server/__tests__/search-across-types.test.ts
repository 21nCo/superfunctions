/**
 * A search across types answers from the stored records: after a transact, for records linked to an
 * inactive parent by their parent field alone, and for text that holds the characters of a LIKE pattern.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { createDatafnServer, type SearchProvider } from "../src/index.js";
import { createTableStatements, resourceTables, schema as fixtureTables } from "./drizzle-sqlite/fixture.js";
import { mutationRoutes } from "./helpers/mutation-routes.js";

type Row = Record<string, unknown> & { id: string };
type Hit = { resource: string; id: string; data: Record<string, unknown> };

const schema: DatafnSchema = {
  resources: [
    {
      name: "goals",
      version: 1,
      capabilities: ["trash", "archivable"],
      fields: [
        { name: "title", type: "string", required: true },
        { name: "parentId", type: "string", required: false, nullable: true },
        { name: "parentPath", type: "string", required: false, nullable: true },
      ],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title", "parentId", "parentPath"] } },
    },
    {
      name: "notes",
      version: 1,
      capabilities: ["trash"],
      fields: [
        { name: "title", type: "string", required: true },
        { name: "internal", type: "string", required: false, nullable: true },
      ],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title", "internal"] } },
    },
  ],
  relations: [{
    from: "goals", to: "goals", type: "htree", relation: "children", inverse: "parent",
    fkField: "parentId", pathField: "parentPath", inheritsInactive: true,
  }],
};

const stored = () => ({
  __ns: text("__ns"), id: text("id"), title: text("title"), trashedAt: integer("trashed_at"), trashedBy: text("trashed_by"),
});
const tables = {
  ...fixtureTables,
  goals: sqliteTable("goals", {
    ...stored(), parentId: text("parent_id"), parentPath: text("parent_path"),
    isArchived: integer("is_archived", { mode: "boolean" }).notNull().default(false),
    isAncestorInactive: integer("is_ancestor_inactive", { mode: "boolean" }).notNull().default(false),
  }),
  notes: sqliteTable("notes", { ...stored(), internal: text("internal") }),
};

const databases = {
  "Drizzle SQLite": () => {
    const sqlite = new Database(":memory:");
    closing.push(() => sqlite.close());
    for (const statement of createTableStatements([...resourceTables, tables.goals, tables.notes])) sqlite.exec(statement);
    return drizzleAdapter({ db: drizzle(sqlite, { schema: tables }), dialect: "sqlite" });
  },
  /** Has transactions, and looks for text as the database search asks. */
  memory: () => {
    const database = memoryAdapter();
    (database.capabilities.operations as { fulltext?: boolean }).fulltext = true;
    return database;
  },
};

const closing: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** A server with a search provider that takes records and fails when it is asked for hits. */
async function open(kind: keyof typeof databases = "Drizzle SQLite") {
  const database = databases[kind]();
  await database.initialize?.();
  const fail = async (): Promise<never> => {
    throw new Error("the search provider was asked");
  };
  const updateIndices = vi.fn<SearchProvider["updateIndices"]>().mockResolvedValue(undefined);
  const server = await createDatafnServer({
    schema, database, searchProvider: { name: "unasked", search: fail, searchAll: fail, updateIndices },
  });
  closing.push(() => server.close());
  const routes = mutationRoutes(server);

  const hits = async (body: Record<string, unknown>): Promise<Hit[]> => {
    const reply = await routes.send("search", body);
    expect(reply).toMatchObject({ status: 200, body: { ok: true } });
    return reply.body.result.results;
  };
  return {
    ...routes,
    updateIndices,
    hits,
    search: async (query: string, options: Record<string, unknown> = {}) =>
      (await hits({ query, ...options })).map(({ resource, id }) => `${resource}/${id}`).sort(),
    async mutate(mutation: Record<string, unknown>) {
      const { body } = await routes.send("mutation", routes.mutation(mutation));
      expect(body).toMatchObject({ ok: true, result: { ok: true } });
    },
  };
}

const insert = (resource: string, { id, ...record }: Row) => ({ resource, operation: "insert", id, record });

describe.each([["Drizzle SQLite", false], ["memory", true]] as const)(
  "search across types after a transact (%s, atomic: %s)", (kind, atomic) => {
    it("finds what the steps stored", async () => {
      const { transact, search, hits, updateIndices } = await open(kind);
      const before = await transact([
        insert("notes", { id: "changed", title: "alpha" }),
        insert("notes", { id: "trashed", title: "alpha" }),
        insert("notes", { id: "deleted", title: "alpha" }),
        insert("goals", { id: "kept", title: "alpha" }),
      ], atomic);
      expect(before.body).toMatchObject({ ok: true, result: { ok: true } });
      expect(await search("alpha")).toEqual(["goals/kept", "notes/changed", "notes/deleted", "notes/trashed"]);

      const after = await transact([
        { resource: "notes", operation: "merge", id: "changed", record: { title: "beta" } },
        { resource: "notes", operation: "trash", id: "trashed" },
        { resource: "notes", operation: "delete", id: "deleted" },
        insert("notes", { id: "new", title: "alpha" }),
      ], atomic);
      expect(after.body).toMatchObject({ ok: true, result: { ok: true } });
      expect(await search("alpha")).toEqual(["goals/kept", "notes/new"]);
      expect(await search("alpha", { metadata: { includeTrashed: true } })).toEqual(["goals/kept", "notes/new", "notes/trashed"]);
      expect(await hits({ query: "beta" })).toMatchObject([{ resource: "notes", id: "changed", data: { title: "beta" } }]);
      expect(updateIndices).toHaveBeenCalled();
    });

    it("finds the stored text when the search provider did not take the update", async () => {
      const { transact, search, updateIndices } = await open(kind);
      updateIndices.mockRejectedValue(new Error("test index failure"));
      const { body } = await transact([insert("notes", { id: "n1", title: "alpha" })], atomic);
      expect(body).toMatchObject({ ok: true, result: { ok: true } });
      expect(updateIndices).toHaveBeenCalled();
      expect(await search("alpha")).toEqual(["notes/n1"]);
    });
  });

it("finds nothing of a transact that was rolled back", async () => {
  const { transact, search } = await open("memory");
  await transact([insert("notes", { id: "n1", title: "alpha" })]);
  const { body } = await transact([
    { resource: "notes", operation: "merge", id: "n1", record: { title: "beta" } },
    insert("notes", { id: "n1", title: "beta" }),
  ]);
  expect(body.ok && body.result.ok).toBe(false);
  expect(await search("beta")).toEqual([]);
  expect(await search("alpha")).toEqual(["notes/n1"]);
});

describe("search across types beside a combined request", () => {
  it.each([
    undefined,
    { includeTrashed: true },
    { includeArchived: true },
    { includeAncestorInactive: true },
    { includeTrashed: true, includeArchived: true, includeAncestorInactive: true },
  ])("returns the records and fields of the same reads (%j)", async (metadata) => {
    const { mutate, send, hits } = await open();
    for (const [resource, record] of [
      ["goals", { id: "active", title: "alpha" }],
      ["goals", { id: "archived", title: "alpha" }],
      ["goals", { id: "below", title: "alpha", parentId: "archived" }],
      ["notes", { id: "kept", title: "alpha", internal: "alpha" }],
      ["notes", { id: "trashed", title: "alpha" }],
      ["notes", { id: "other", title: "beta", internal: "alpha" }],
    ] as const) await mutate(insert(resource, record));
    await mutate({ resource: "goals", operation: "archive", id: "archived" });
    await mutate({ resource: "notes", operation: "trash", id: "trashed" });

    const reads = ["goals", "notes"].map((resource) => ({
      resource, version: 1, select: ["id", "title"], filters: { title: { $like: "%alpha%" } }, metadata,
    }));
    const combined = await send("query", reads);
    expect(combined.body.error).toBeUndefined();
    expect(combined).toMatchObject({ status: 200, body: { ok: true, rulesPerRead: true } });
    const read = reads.flatMap(({ resource }, index) =>
      combined.body.result[index].data.map(({ id, title }: Row) => ({ resource, id, title })));
    const found = (await hits({ query: "alpha", select: ["id", "title"], metadata }))
      .map(({ resource, data }) => ({ resource, id: data.id, title: data.title }));
    const order = (rows: Array<{ resource: string; id: unknown }>) =>
      rows.sort((a, b) => `${a.resource}/${a.id}`.localeCompare(`${b.resource}/${b.id}`));
    expect(order(found)).toEqual(order(read));
    expect(found.map(({ id }) => id)).toEqual(expect.arrayContaining(["active", "kept"]));
    expect(found.map(({ id }) => id)).not.toContain("other");
  });
});

describe("search across types below an inactive parent, linked by the parent field alone", () => {
  const all = { includeTrashed: true, includeArchived: true };
  const below = ["goals/child", "goals/grandchild"];

  it.each([["archive", "unarchive"], ["trash", "restore"]])(
    "leaves the records out after %s, and finds them after %s", async (operation, undo) => {
      const { mutate, search } = await open();
      await mutate(insert("goals", { id: "parent", title: "alpha" }));
      await mutate(insert("goals", { id: "child", title: "alpha", parentId: "parent" }));
      await mutate(insert("goals", { id: "grandchild", title: "alpha", parentId: "child" }));
      expect(await search("alpha")).toEqual([...below, "goals/parent"]);

      await mutate({ resource: "goals", operation, id: "parent" });
      expect(await search("alpha")).toEqual([]);
      expect(await search("alpha", { metadata: all })).toEqual(["goals/parent"]);
      expect(await search("alpha", { metadata: { includeAncestorInactive: true } })).toEqual(below);
      expect(await search("alpha", { metadata: { ...all, includeAncestorInactive: true } })).toEqual([...below, "goals/parent"]);

      await mutate({ resource: "goals", operation: undo, id: "parent" });
      expect(await search("alpha")).toEqual([...below, "goals/parent"]);
    });

  it.each(["archive", "trash"])("leaves out a record added after %s of its parent", async (operation) => {
    const { mutate, search } = await open();
    await mutate(insert("goals", { id: "parent", title: "beta" }));
    await mutate({ resource: "goals", operation, id: "parent" });
    await mutate(insert("goals", { id: "child", title: "alpha", parentId: "parent" }));
    expect(await search("alpha")).toEqual([]);
    expect(await search("alpha", { metadata: { includeAncestorInactive: true } })).toEqual(["goals/child"]);
  });
});

describe("search across types for the characters of a LIKE pattern", () => {
  const titles = {
    percent: "100% sure", plain: "100 and sure", underscore: "a_b", letter: "axb", backslash: "c:\\temp", slash: "c:/temp", bang: "stop!",
  };
  async function withTitles() {
    const app = await open();
    for (const [id, title] of Object.entries(titles)) await app.mutate(insert("notes", { id, title }));
    return app;
  }

  it.each([
    ["100%", ["percent"]], ["%", ["percent"]], ["100% s", ["percent"]], ["1%s", []],
    ["a_b", ["underscore"]], ["_", ["underscore"]],
    ["c:\\t", ["backslash"]], ["\\", ["backslash"]], ["\\%", []], ["!", ["bang"]], ["!%", []],
  ])("takes %j as plain text", async (query, expected) => {
    const { search } = await withTitles();
    expect(await search(query)).toEqual(expected.map((id) => `notes/${id}`));
  });

  it.each([
    ["100%", ["percent", "plain"]], ["a_b", ["letter", "underscore"]], ["c:_temp", ["backslash", "slash"]],
    ["c:\\%", ["backslash"]], ["A_B", []], ["100", []],
  ])("filters with $like %j as a query does", async (pattern, expected) => {
    const { search, send } = await withTitles();
    const filter = { title: { $like: pattern } };
    const queried = await send("query", { resource: "notes", version: 1, filters: filter });
    expect(queried.body.result.data.map(({ id }: Row) => id).sort()).toEqual(expected);
    const found = new Set<string>();
    // Each title holds one of these, so that the search finds every record before it filters.
    for (const query of ["s", "b", "t"]) {
      for (const hit of await search(query, { filters: { notes: filter } })) found.add(hit);
    }
    expect([...found].sort()).toEqual(expected.map((id) => `notes/${id}`));
  });
});

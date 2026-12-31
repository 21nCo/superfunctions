import { afterEach, describe, expect, it } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { createDatafnServer } from "@datafn/server";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { seedFixture } from "../../server/__tests__/helpers/seed-fixture";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
import { createDatafnClient } from "../src/client.js";
import { applyOptimisticMutationToStorage } from "../src/offline/mutate.js";

const schema: DatafnSchema = {
  resources: [{
    name: "objective",
    version: 1,
    capabilities: ["audit", "archivable", "trash", { shareable: { default: "private", levels: ["viewer", "editor", "owner"] } }],
    fields: [
      { name: "label", type: "string", required: true },
      { name: "upperId", type: "string", required: false },
      { name: "lineage", type: "string", required: false, nullable: true },
      { name: "sortOrder", type: "number", required: false },
    ],
  }],
  relations: [{
    type: "htree",
    from: "objective",
    to: "objective",
    relation: "children",
    inverse: "parent",
    fkField: "upperId",
    pathField: "lineage",
    inheritsInactive: true,
  }],
};

const baseUrl = "http://datafn.test/datafn";
const reader = "test-reader";
const stranger = { createdBy: "test-other-reader" };
type Row = { id: string } & Record<string, unknown>;

describe("public htree query parity", () => {
  let server: Awaited<ReturnType<typeof createDatafnServer>>;
  let client: ReturnType<typeof createDatafnClient>;

  /** Seeds rows as an older version left them and hydrates a client from the server. */
  async function start(rows: Row[], treeSchema = schema) {
    const database = memoryAdapter();
    server = await createDatafnServer({
      allowUnknownResources: true,
      database,
      schema: treeSchema,
      namespaceProvider: { getNamespace: () => "datafn", getActorId: () => reader },
    });
    client = createDatafnClient({
      clientId: "test-htree-client",
      schema: treeSchema,
      storage: new MemoryStorageAdapter(),
      sync: {
        offlinability: true,
        remote: baseUrl,
        http: { fetch: (input, init) => server.router.handle(new Request(input, init), {}) },
      },
    });
    await seedFixture(database, { records: { objective: rows.map((row) => ({
      __ns: "datafn", label: row.id, isAncestorInactive: false, createdBy: reader, ...row,
    })) } });
    await client.sync.cloneNow();
  }

  afterEach(async () => {
    client?.sync.stop();
    await server?.close();
  });

  const ids = (row: { children?: Array<{ id: string }> } | null | undefined) =>
    row?.children ? row.children.map((child) => child.id).join(" ") : "no key";

  async function fromServer(id: string, select: string, metadata: Record<string, boolean> = {}) {
    const response = await server.router.handle(new Request(`${baseUrl}/query`, {
      method: "POST",
      body: JSON.stringify({ resource: "objective", version: 1, filters: { id }, select: [select], metadata }),
    }), {});
    const body = await response.json();
    return body.ok ? ids(body.result.data[0]) : `error ${response.status}`;
  }

  const fromClient = async (id: string, select: string, metadata: Record<string, boolean> = {}) =>
    ids(await client.table("objective").select(id, { select: [select], metadata }) as Parameters<typeof ids>[0]);

  async function expectBoth(id: string, select: string, expected: string, metadata?: Record<string, boolean>) {
    expect({ server: await fromServer(id, select, metadata), client: await fromClient(id, select, metadata) })
      .toEqual({ server: expected, client: expected });
  }

  it.each([undefined, null, ""])("selects rows linked by the parent field alone below a root with path %s", async (lineage) => {
    await start([
      { id: "root", lineage },
      { id: "z-child", upperId: "root" },
      { id: "first", upperId: "root", sortOrder: 1 },
      { id: "a-grandchild", upperId: "z-child", lineage: null },
      { id: "leaf", upperId: "a-grandchild" },
      { id: "stored-root", upperId: "root", lineage: "" },
      { id: "orphan", upperId: "missing" },
    ]);
    await expectBoth("root", "children.*", "first z-child");
    await expectBoth("root", "children.**", "first z-child a-grandchild leaf");
    await expectBoth("z-child", "children.**", "a-grandchild leaf");
  });

  it("follows links below rows placed by their path", async () => {
    await start([
      { id: "root", lineage: "" },
      { id: "stored", lineage: "root", upperId: "root" },
      { id: "nested", lineage: "root-stored", upperId: "stored" },
      { id: "linked", upperId: "stored" },
    ]);
    await expectBoth("root", "children.*", "stored");
    await expectBoth("stored", "children.*", "linked nested");
    await expectBoth("root", "children.**", "stored linked nested");
  });

  it("leaves out linked rows behind an unreadable parent", async () => {
    await start([
      { id: "root", lineage: "" },
      { id: "hidden", upperId: "root", ...stranger },
      { id: "behind", upperId: "hidden" },
      { id: "shown", upperId: "root" },
    ]);
    await expectBoth("root", "children.*", "shown");
    await expectBoth("root", "children.**", "shown");
  });

  it("ends a cycle of links and returns each row once", async () => {
    await start([
      { id: "one", upperId: "three" },
      { id: "two", upperId: "one" },
      { id: "three", upperId: "two" },
      { id: "self", upperId: "self", lineage: null },
      { id: "below-self", upperId: "self" },
    ]);
    await expectBoth("one", "children.*", "two");
    await expectBoth("one", "children.**", "two three");
    await expectBoth("self", "children.**", "below-self");
  });

  it.each([["upperId"], ["lineage"]])("does not follow links when %s is not readable", async (hidden) => {
    const fields = ["label", "upperId", "lineage", "sortOrder", "isAncestorInactive"].filter((field) => field !== hidden);
    await start([
      { id: "root", lineage: "" },
      { id: "linked", upperId: "root" },
    ], { ...schema, resources: [{ ...schema.resources[0], permissions: { read: { fields } } }] });
    await expectBoth("root", "children.*", "");
  });

  it.each(["children.*", "children.**"])("filters inactive linked rows for %s", async (select) => {
    await start([
      { id: "root", lineage: "" },
      { id: "active", upperId: "root" },
      { id: "archived", upperId: "root", isArchived: true },
      { id: "inherited", upperId: "root", isAncestorInactive: true },
      { id: "trashed", upperId: "root", trashedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    await expectBoth("root", select, "active");
    await expectBoth("root", select, "active archived", { includeArchived: true });
    await expectBoth("root", select, "active inherited", { includeAncestorInactive: true });
    await expectBoth("root", select, "active trashed", { includeTrashed: true });
  });

  it("leaves out linked rows below an inactive parent whose flag was never passed on", async () => {
    await start([
      { id: "root", lineage: "" },
      { id: "archived", lineage: "root", upperId: "root", isArchived: true },
      { id: "below", upperId: "archived" },
      { id: "deeper", upperId: "below" },
    ]);
    // `children.**` still shows a stored archived row on both sides, as before.
    await expectBoth("root", "children.**", "archived");
    await expectBoth("archived", "children.*", "", { includeArchived: true });
    await expectBoth("archived", "children.**", "below deeper", { includeArchived: true, includeAncestorInactive: true });
  });

  it("leaves out linked rows that inherit inactivity through another relation", async () => {
    const other = { type: "many-one" as const, from: "objective", to: "objective", relation: "sponsor", fkField: "sponsorId", inheritsInactive: true };
    await start([
      { id: "root", lineage: "" },
      { id: "active", upperId: "root" },
      { id: "sponsored", upperId: "root", isAncestorInactive: true },
    ], { ...schema, relations: [{ ...schema.relations![0], inheritsInactive: false }, other] });
    await expectBoth("root", "children.*", "active");
  });

  it("does not follow links when the default permissions leave the parent field unreadable", async () => {
    const [objective] = schema.resources;
    await start([{ id: "root", lineage: "" }, { id: "linked", upperId: "root" }], {
      ...schema,
      defaultPermissions: "allResourceFields",
      resources: [{ ...objective, fields: objective.fields.filter(({ name }) => name !== "upperId") }],
    });
    await expectBoth("root", "children.*", "");
  });

  it("does not follow links for an inverse relation named children", async () => {
    await start([{ id: "root", lineage: "" }, { id: "linked", upperId: "root" }],
      { ...schema, relations: [{ ...schema.relations![0], relation: "descendants", inverse: "children" }] });
    expect(await fromServer("root", "children.*")).toBe("");
  });

  it.each(["*", "**"])("does not expand links for a custom tree relation with %s", async (directive) => {
    await start([{ id: "root", lineage: "" }, { id: "linked", upperId: "root" }],
      { ...schema, relations: [{ ...schema.relations![0], relation: "descendants" }] });
    const select = [`descendants.${directive}`];
    const response = await server.router.handle(new Request(`${baseUrl}/query`, {
      method: "POST",
      body: JSON.stringify({ resource: "objective", version: 1, filters: { id: "root" }, select }),
    }), {});
    const body = await response.json();
    expect(body.ok).toBe(true);
    const offline = await client.table("objective").select("root", { select }) as Row;
    expect(offline.descendants ?? []).toEqual(body.result.data[0].descendants ?? []);
  });

  it("leaves a malformed object path unplaced in a recursive server query", async () => {
    await start([
      { id: "root", lineage: "" },
      { id: "placed", lineage: "root" },
      { id: "malformed", lineage: { parent: "root" }, upperId: "root" },
    ]);
    expect(await fromServer("root", "children.**")).toBe("placed");
  });

  it("archives and restores a linked branch through the public route", async () => {
    await start([
      { id: "root", lineage: "" },
      { id: "child", upperId: "root" },
      { id: "leaf", upperId: "child" },
    ]);
    for (const operation of ["archive", "unarchive"]) {
      const response = await server.router.handle(new Request(`${baseUrl}/mutation`, {
        method: "POST",
        body: JSON.stringify({
          resource: "objective", version: 1, operation, id: "root", clientId: "test-htree-client", mutationId: operation,
        }),
      }), {});
      expect(await response.json()).toMatchObject({ ok: true });
      await client.sync.cloneNow();
      await expectBoth("root", "children.**", operation === "archive" ? "" : "child leaf", { includeArchived: true });
    }
  });

  // DATA-321: keep placement behavior from before links were followed. The server
  // now skips malformed paths in deep reads. Columns: anchor, then server
  // `children.*` and `children.**`, then client `children.*` and `children.**`.
  it.each<[string, Row[], string[][]]>([
    ["paths relative to a parent without a path", [
      { id: "root", lineage: "" },
      { id: "bare", lineage: null },
      { id: "relative", lineage: "bare", upperId: "bare" },
      { id: "nested", lineage: "bare-relative", upperId: "relative" },
      { id: "absolute", lineage: "root-bare", upperId: "bare" },
    ], [
      ["root", "", "absolute", "", "absolute"],
      ["bare", "no key", "no key", "relative", "relative nested"],
      ["relative", "nested", "nested", "nested", "nested"],
    ]],
    ["A: an unreadable link beside a path as long as the full one", [
      { id: "anchor", lineage: "bare", upperId: "bare" },
      { id: "hidden", lineage: "bare-anchor", ...stranger },
      { id: "stale", lineage: "" },
      { id: "behind", lineage: "bare-anchor-hidden", upperId: "hidden" },
      { id: "relinked", lineage: "bare-anchor", upperId: "stale" },
    ], [
      ["anchor", "relinked", "relinked behind", "relinked", "relinked behind"],
      ["stale", "", "", "", ""],
    ]],
    ["B and C: a stored parent and a link to a missing row", [
      { id: "root", lineage: "" },
      { id: "stale", lineage: "root", upperId: "missing" },
    ], [["root", "stale", "stale", "stale", "stale"]]],
    ["D: an unreadable root named like a readable parent's path and ID", [
      { id: "root", lineage: "" },
      { id: "parent", lineage: "root", upperId: "root" },
      { id: "root-parent", lineage: "", ...stranger },
      { id: "foreign", lineage: "root-parent", upperId: "root-parent" },
    ], [
      ["root", "parent", "parent foreign", "parent", "parent foreign"],
      ["parent", "foreign", "foreign", "foreign", "foreign"],
    ]],
    ["paths behind an unreadable ancestor", [
      { id: "root", lineage: "" },
      { id: "hidden", lineage: "root", ...stranger },
      { id: "behind", lineage: "root-hidden", upperId: "hidden" },
    ], [["root", "", "behind", "", "behind"]]],
    ["array paths beside string paths", [
      { id: "root", lineage: "" },
      { id: "text", lineage: "root" },
      { id: "list", lineage: ["root"], upperId: "root" },
      { id: "deep-list", lineage: ["root", "list"], upperId: "list" },
    ], [
      ["root", "text", "text", "list text", "list text deep-list"],
      ["list", "no key", "no key", "deep-list", "deep-list"],
    ]],
  ])("keeps the earlier answer for %s", async (_name, rows, expected) => {
    await start(rows);
    const answers: string[][] = [];
    for (const [id] of expected) {
      answers.push([
        id,
        await fromServer(id, "children.*"), await fromServer(id, "children.**"),
        await fromClient(id, "children.*"), await fromClient(id, "children.**"),
      ]);
    }
    expect(answers).toEqual(expected);
  });
});

it.each([false, true])("refreshes linked rows after offline writes with a child flag of %s", async (alreadyInactive) => {
  const storage = new MemoryStorageAdapter();
  for (const row of [{ id: "root", lineage: "" }, { id: "child", upperId: "root" }, { id: "leaf", upperId: "child" }]) {
    await storage.upsertRecord("objective", { label: row.id, isAncestorInactive: row.id === "child" && alreadyInactive, ...row });
  }
  for (const [operation, inactive] of [["archive", true], ["unarchive", false], ["archive", true], ["delete", false]] as const) {
    await applyOptimisticMutationToStorage(storage, schema, { resource: "objective", version: 1, operation, id: "root" }, 1);
    for (const id of ["child", "leaf"]) {
      expect((await storage.getRecord("objective", id))?.isAncestorInactive, `${operation} ${id}`).toBe(inactive);
    }
  }
});

it.each([undefined, ""])("clears a self-linked row's inherited flag after offline unarchive with path %s", async (lineage) => {
  const storage = new MemoryStorageAdapter();
  await storage.upsertRecord("objective", { id: "self", upperId: "self", lineage, isAncestorInactive: false });
  for (const operation of ["archive", "unarchive"] as const) {
    await applyOptimisticMutationToStorage(storage, schema, { resource: "objective", version: 1, operation, id: "self" }, 1);
  }
  expect(await storage.getRecord("objective", "self")).toMatchObject({ isAncestorInactive: false, isArchived: false });
});

it("refreshes linked descendants when another relation changes an already visited flag", async () => {
  const storage = new MemoryStorageAdapter();
  const [objective] = schema.resources;
  const [tree] = schema.relations!;
  const mixedSchema: DatafnSchema = {
    ...schema,
    resources: [
      { ...objective, fields: [...objective.fields, { name: "projectId", type: "string", required: false }] },
      { ...objective, name: "project" },
    ],
    relations: [
      tree,
      { ...tree, from: "project", to: "project" },
      { type: "many-one", from: "objective", to: "project", relation: "project", fkField: "projectId", inheritsInactive: true },
    ],
  };
  const projects = ["first", "second", "third", "fourth", "fifth"];
  for (const [index, id] of projects.entries()) {
    await storage.upsertRecord("project", { id, upperId: projects[index - 1], isAncestorInactive: false });
  }
  for (const row of [
    { id: "starter", projectId: "first" },
    { id: "shared", upperId: "starter", projectId: "fifth" },
    { id: "leaf", upperId: "shared" },
  ]) {
    await storage.upsertRecord("objective", { ...row, isAncestorInactive: false });
  }
  for (const operation of ["archive", "unarchive"] as const) {
    await applyOptimisticMutationToStorage(storage, mixedSchema, { resource: "project", version: 1, operation, id: "first" }, 1);
    expect(await storage.getRecord("objective", "leaf")).toMatchObject({ isAncestorInactive: operation === "archive" });
  }
});

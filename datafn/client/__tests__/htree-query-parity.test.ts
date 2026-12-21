import { afterEach, describe, expect, it } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { createDatafnServer } from "@datafn/server";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { seedFixture } from "../../server/__tests__/helpers/seed-fixture";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
import { createDatafnClient } from "../src/client.js";

const schema: DatafnSchema = {
  resources: [{
    name: "objective",
    version: 1,
    capabilities: ["audit", { shareable: { default: "private", levels: ["viewer", "editor", "owner"] } }],
    fields: [
      { name: "label", type: "string", required: true },
      { name: "upperId", type: "string", required: false },
      { name: "lineage", type: "string", required: false, nullable: true },
      { name: "sortOrder", type: "number", required: false },
      { name: "privateNote", type: "string", required: false },
    ],
    permissions: { read: { fields: ["label", "upperId", "lineage", "sortOrder", "isAncestorInactive"] } },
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
const root = "objective:root";
const healthy = "objective:healthy-with-dashes";
const legacy = "objective:legacy-with-dashes";
const unrelatedPrefix = `${legacy}-unrelated`;
const unrelated = "objective:unrelated";
const reader = "test-reader";

describe("public htree query parity", () => {
  let database: ReturnType<typeof memoryAdapter>;
  let server: Awaited<ReturnType<typeof createDatafnServer>>;
  let client: ReturnType<typeof createDatafnClient>;
  let requests: string[];

  async function startFixture(treeSchema: DatafnSchema, versioned = false) {
    database = memoryAdapter();
    server = await createDatafnServer({
      database,
      schema: treeSchema,
      revisions: { enabled: versioned },
      namespaceProvider: { getNamespace: () => "datafn", getActorId: () => reader },
    });
    requests = [];
    client = createDatafnClient({
      clientId: "test-htree-client",
      schema: treeSchema,
      storage: new MemoryStorageAdapter(),
      sync: {
        offlinability: true,
        remote: baseUrl,
        http: {
          fetch: (input, init) => {
            const request = new Request(input, init);
            requests.push(new URL(request.url).pathname);
            return server.router.handle(request, {});
          },
        },
      },
    });
  }

  afterEach(async () => {
    client?.sync.stop();
    await server?.close();
  });

  async function expectChildren(
    id: string,
    select: string[],
    expected: string[],
    includeInactive = false,
    omit?: string[],
  ) {
    const metadata = { includeAncestorInactive: includeInactive };
    const response = await server.router.handle(new Request(`${baseUrl}/query`, {
      method: "POST",
      body: JSON.stringify({
        resource: "objective",
        version: 1,
        filters: { id },
        select,
        metadata,
        omit,
      }),
    }), {});
    const body = await response.json();
    expect(body).toMatchObject({ ok: true });
    expect(body.result.data).toHaveLength(1);
    const [result] = body.result.data;
    expect(result.children.map((child: { id: string }) => child.id)).toEqual(expected);
    expect(result.children.some((child: object) => "privateNote" in child)).toBe(false);
    const objectives = client.table("objective");
    const local = omit
      ? (await objectives.query({ select, filters: { id }, metadata, omit })).data?.[0]
      : await objectives.select(id, { select, metadata });
    expect(local).toEqual(result);
    if (omit?.includes("label")) {
      expect(result.children.every((child: object) => !("label" in child))).toBe(true);
    }
  }

  async function seedAndClone(rows: Array<{ id: string; createdBy?: string } & Record<string, unknown>>) {
    await seedFixture(database, { records: {
      objective: rows.map((row) => ({
        __ns: "datafn",
        label: row.id,
        privateNote: "test-unreadable-field",
        isAncestorInactive: false,
        ...row,
        createdBy: row.createdBy ?? reader,
      })),
    } });
    await client.sync.cloneNow();
    expect(requests).toContain("/datafn/clone");
    requests.length = 0;
  }

  it.each([null, undefined, ""])("expands a root whose stored path is %s", async (lineage) => {
    await startFixture(schema);
    await seedAndClone([
        { id: root, ...(lineage !== undefined && { lineage }) },
        { id: healthy, upperId: root, lineage: root },
        { id: legacy, upperId: root, sortOrder: 1 },
        { id: "objective:grand", upperId: healthy, lineage: `${root}-${healthy}` },
        { id: "objective:legacyGrand", upperId: legacy, lineage: null },
        { id: "objective:legacyGreat", upperId: "objective:legacyGrand" },
        { id: "objective:relativePathOnly", lineage: legacy },
        { id: unrelated, lineage: "" },
        { id: unrelatedPrefix, lineage: "" },
        { id: "objective:unrelatedChild", upperId: unrelatedPrefix, lineage: unrelatedPrefix },
        { id: "objective:clash", upperId: root, lineage: unrelated },
        { id: "objective:explicitRoot", upperId: root, lineage: "" },
        { id: "objective:unreadable", upperId: root, createdBy: "test-other-reader" },
        { id: "objective:behindUnreadable", upperId: "objective:unreadable" },
        { id: "objective:inactive", upperId: root, isAncestorInactive: true },
    ]);

    await expectChildren(root, ["children.*"], [legacy, healthy]);
    await expectChildren(root, ["children.**"], [
      legacy, healthy, "objective:grand", "objective:legacyGrand", "objective:legacyGreat",
    ]);
    await expectChildren(healthy, ["children.*"], ["objective:grand"]);
    await expectChildren(legacy, ["children.**", "children.*"], [
      "objective:legacyGrand",
    ]);
    await expectChildren(legacy, ["children.*", "children.**"], [
      "objective:legacyGrand", "objective:legacyGreat",
    ]);
    await expectChildren(root, ["children.*"], [legacy, healthy], false, ["label"]);
    await expectChildren(unrelated, ["children.*"], ["objective:clash"]);
    await expectChildren("objective:legacyGreat", ["children.*"], []);
    await expectChildren("objective:legacyGreat", ["children.**"], []);
    await expectChildren(root, ["children.*"], [legacy, healthy, "objective:inactive"], true);
    expect(requests).not.toContain("/datafn/query");
  });

  it.each(["upperId", "lineage"])("does not infer new edges when %s is unreadable", async (hidden) => {
    await startFixture({
      ...schema,
      resources: [{
        ...schema.resources[0],
        permissions: {
          read: { fields: ["label", "upperId", "lineage", "isAncestorInactive"].filter((field) => field !== hidden) },
        },
      }],
    });
    await seedAndClone([
      { id: root, lineage: null },
      { id: healthy, upperId: root, lineage: root },
      { id: "objective:grand", upperId: healthy, lineage: `${root}-${healthy}` },
      { id: legacy, upperId: root },
      { id: unrelated, lineage: "" },
      { id: "objective:storedChild", lineage: unrelated },
    ]);
    await expectChildren(root, ["children.*"], []);
    await expectChildren(root, ["children.**"], []);
    if (hidden === "upperId") await expectChildren(healthy, ["children.*"], ["objective:grand"]);
    await expectChildren(unrelated, ["children.**"], hidden === "lineage" ? [] : ["objective:storedChild"]);
    expect(requests).not.toContain("/datafn/query");
  });

  it("keeps ambiguous stored paths out of an explicitly linked branch", async () => {
    await startFixture(schema);
    const competing = `${root}-${legacy}`;
    const ownChild = "objective:ownChild";
    await seedAndClone([
      { id: root, lineage: null },
      { id: legacy, upperId: root },
      { id: competing, lineage: "" },
      { id: ownChild, lineage: competing, upperId: legacy },
      { id: "objective:otherChild", lineage: competing, upperId: competing },
    ]);
    await expectChildren(legacy, ["children.*"], []);
    await expectChildren(root, ["children.**"], [legacy]);
    await expectChildren(competing, ["children.*"], ["objective:otherChild"]);
  });

  it("keeps FK fallback in inline selection and out of relation pages", async () => {
    await startFixture(schema);
    await seedAndClone([
      { id: root, lineage: null },
      { id: legacy, upperId: root },
    ]);
    await expectChildren(root, ["children.*"], [legacy]);

    const query = { resource: "objective", version: 1, id: root, relation: "children" };
    const response = await server.router.handle(new Request(`${baseUrl}/query`, {
      method: "POST",
      body: JSON.stringify(query),
    }), {});
    expect(await response.json()).toMatchObject({ ok: true, result: { data: [] } });
    const local = await client.table("objective").relation("children").query(root);
    expect(local.data).toEqual([]);
    expect(requests).not.toContain("/datafn/query");
  });

  it("keeps corroborated stored paths in their own tree", async () => {
    await startFixture(schema);
    const competing = `${root}-${healthy}`;
    const leaf = "objective:leaf";
    const lower = "objective:lower";
    await seedAndClone([
      { id: root, lineage: "" },
      { id: healthy, lineage: root, upperId: root },
      { id: competing, lineage: "" },
      { id: leaf, lineage: competing, upperId: healthy },
      { id: lower, lineage: `${competing}-${leaf}`, upperId: leaf },
    ]);
    await expectChildren(root, ["children.**"], [healthy, leaf, lower]);
    await expectChildren(healthy, ["children.*"], [leaf]);
    await expectChildren(competing, ["children.*"], []);
    await expectChildren(competing, ["children.**"], []);
  });

  it("keeps recursively selected children out of a similarly named sibling branch", async () => {
    await startFixture(schema);
    const sibling = `${healthy}-other`;
    const ownLeaf = "objective:ownLeaf";
    const siblingLeaf = "objective:siblingLeaf";
    await seedAndClone([
      { id: root, lineage: "" },
      { id: healthy, lineage: root, upperId: root },
      { id: sibling, lineage: root, upperId: root },
      { id: ownLeaf, lineage: `${root}-${healthy}`, upperId: healthy },
      { id: siblingLeaf, lineage: `${root}-${sibling}`, upperId: sibling },
    ]);
    await expectChildren(healthy, ["children.**"], [ownLeaf]);
    await expectChildren(sibling, ["children.**"], [siblingLeaf]);
  });

  it("limits missing-path fallback to the children selector", async () => {
    await startFixture({
      ...schema,
      relations: [{ ...schema.relations![0], relation: "categoryTree" }],
    });
    await seedAndClone([
      { id: root, lineage: null },
      { id: legacy, upperId: root },
    ]);
    const row = await client.table("objective").select(root, { select: ["categoryTree.*"] });
    expect(row?.categoryTree).toEqual([]);
    expect(requests).not.toContain("/datafn/query");
  });

  it("does not expand FK-only children for mixed projections", async () => {
    await startFixture(schema);
    await seedAndClone([
      { id: root, lineage: null },
      { id: legacy, upperId: root },
    ]);
    const row = await client.table("objective").select(root, {
      select: ["children.*", "children.privateNote"],
    });
    expect(row?.children).toEqual([]);
    expect(requests).not.toContain("/datafn/query");
  });

  it("keeps recursive expansion in relation pages with both wildcards", async () => {
    await startFixture(schema);
    const grand = "objective:grand";
    await seedAndClone([
      { id: root, lineage: "" },
      { id: healthy, lineage: root, upperId: root },
      { id: grand, lineage: `${root}-${healthy}`, upperId: healthy },
    ]);
    const page = await client.table("objective").relation("children").query(root, { select: ["**", "*"] });
    expect(page.data?.map((row) => row.id)).toEqual([healthy, grand]);
    expect(requests).not.toContain("/datafn/query");
  });

  it("omits raw many-one fields the selection leaves unnamed", async () => {
    const objective = schema.resources[0];
    await startFixture({
      ...schema,
      resources: [{
        ...objective,
        fields: [...objective.fields, { name: "ownerId", type: "string" }],
        permissions: { read: { fields: ["label", "upperId", "lineage", "ownerId", "isAncestorInactive"] } },
      }],
      relations: [...schema.relations ?? [], {
        type: "many-one", from: "objective", to: "objective", relation: "owner", fkField: "ownerId",
      }],
    });
    await seedAndClone([
      { id: root, lineage: "" },
      { id: legacy, upperId: root, ownerId: root },
    ]);
    await expectChildren(root, ["children.*"], [legacy]);
    await expectChildren(root, ["ownerId", "children.*"], [legacy]);
  });

  it("keeps new expansion conservative when clone withholds the inactivity flag", async () => {
    await startFixture({
      ...schema,
      resources: [{
        ...schema.resources[0],
        permissions: { read: { fields: ["label", "upperId", "lineage", "sortOrder"] } },
      }],
    }, true);
    await seedAndClone([
      { id: root, lineage: null },
      { id: legacy, upperId: root, isAncestorInactive: true },
    ]);
    await expectChildren(root, ["children.*"], []);
    await expectChildren(root, ["children.**"], []);
    await expectChildren(root, ["children.**"], [legacy], true);
  });

  it("uses the same order when clone withholds sortOrder", async () => {
    await startFixture({
      ...schema,
      resources: [{
        ...schema.resources[0],
        permissions: { read: { fields: ["label", "upperId", "lineage", "isAncestorInactive"] } },
      }],
    }, true);
    const last = "objective:z";
    await seedAndClone([
      { id: root, lineage: null },
      { id: healthy, lineage: root },
      { id: last, upperId: root, sortOrder: 1 },
    ]);
    await expectChildren(root, ["children.**"], [healthy, last]);
  });
});

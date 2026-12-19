import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
const healthy = "objective:healthy";
const legacy = "objective:legacy";
const unrelated = "objective:unrelated";
const reader = "test-reader";

describe("public htree query parity", () => {
  let database: ReturnType<typeof memoryAdapter>;
  let server: Awaited<ReturnType<typeof createDatafnServer>>;
  let client: ReturnType<typeof createDatafnClient>;
  let requests: string[];

  beforeEach(async () => {
    database = memoryAdapter();
    server = await createDatafnServer({
      database,
      schema,
      revisions: { enabled: true },
      namespaceProvider: { getNamespace: () => "datafn", getActorId: () => reader },
    });
    requests = [];
    client = createDatafnClient({
      clientId: "test-htree-client",
      schema,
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
  });

  afterEach(async () => {
    client?.sync.stop();
    await server?.close();
  });

  async function expectChildren(id: string, token: string, expected: string[], includeInactive = false) {
    const metadata = { includeAncestorInactive: includeInactive };
    const response = await server.router.handle(new Request(`${baseUrl}/query`, {
      method: "POST",
      body: JSON.stringify({
        resource: "objective",
        version: 1,
        filters: { id },
        select: [token],
        metadata,
      }),
    }), {});
    const body = await response.json();
    expect(body).toMatchObject({ ok: true });
    expect(body.result.data).toHaveLength(1);
    const [result] = body.result.data;
    expect(result.children.map((child: { id: string }) => child.id)).toEqual(expected);
    expect(result.children.some((child: object) => "privateNote" in child)).toBe(false);
    expect(await client.table("objective").select(id, { select: [token], metadata })).toEqual(result);
  }

  it.each([null, undefined, ""])("expands a root whose stored path is %s", async (lineage) => {
    await seedFixture(database, { records: {
      objective: [
        { id: root, ...(lineage !== undefined && { lineage }) },
        { id: healthy, upperId: root, lineage: root },
        { id: legacy, upperId: root, sortOrder: 1 },
        { id: "objective:grand", upperId: healthy, lineage: `${root}-${healthy}` },
        { id: "objective:legacyGrand", upperId: legacy, lineage: null },
        { id: "objective:legacyGreat", upperId: "objective:legacyGrand" },
        { id: "objective:shortPath", upperId: legacy, lineage: legacy },
        { id: "objective:fullPath", upperId: legacy, lineage: `${root}-${legacy}` },
        { id: unrelated, lineage: "" },
        { id: "objective:clash", upperId: root, lineage: unrelated },
        { id: "objective:explicitRoot", upperId: root, lineage: "" },
        { id: "objective:unreadable", upperId: root, createdBy: "test-other-reader" },
        { id: "objective:behindUnreadable", upperId: "objective:unreadable" },
        { id: "objective:inactive", upperId: root, isAncestorInactive: true },
      ].map((row) => ({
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

    await expectChildren(root, "children.*", [legacy, healthy]);
    await expectChildren(root, "children.**", [
      legacy, healthy, "objective:fullPath", "objective:grand",
      "objective:legacyGrand", "objective:shortPath", "objective:legacyGreat",
    ]);
    await expectChildren(healthy, "children.*", ["objective:grand"]);
    await expectChildren(unrelated, "children.*", ["objective:clash"]);
    await expectChildren("objective:legacyGreat", "children.*", []);
    await expectChildren("objective:legacyGreat", "children.**", []);
    await expectChildren(root, "children.*", [legacy, healthy, "objective:inactive"], true);
    expect(requests).not.toContain("/datafn/query");
  });
});

/**
 * DATA-98: `eraseNamespace` removes everything DataFn stores for one
 * namespace (records, KV, change log, revisions, idempotency rows, sync
 * metadata, public links and grants in both directions), leaves every other
 * namespace untouched, completes on retry after an interrupted call, and the
 * erased namespace's public links stop resolving.
 */
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect, type PostgresPool, type PostgresPoolClient, type PostgresQueryResult } from "kysely";
import { createMemoryIndexedDirectoryStore, kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import type { DatafnSchema } from "@datafn/core";
import { describe, expect, it } from "vitest";
import {
  createDatafnPublicLinksPlugin,
  createDatafnServer,
  type DataFnEvent,
  type DatafnPublicLinkPrincipal,
  type DatafnServer,
} from "../src/index.js";
import { ensureInternalTable, listNamespacedInternalTables } from "../src/execution/internal-tables.js";

type Ctx = { actorId: string | null; publicLink: DatafnPublicLinkPrincipal | null };
type Row = Record<string, unknown>;

const ALICE = "user:alice";
const BOB = "user:bob";

const shareable = {
  shareable: {
    levels: ["viewer", "editor", "owner"],
    default: "private",
    visibilityDefault: "private",
    supportsScopeGrants: true,
    crossNsShareable: true,
    principalMode: "opaque-id",
  },
} as const;

/** Two plain resources and nothing else from an application. */
const schema = {
  resources: [
    {
      name: "note",
      version: 1,
      idPrefix: "note",
      capabilities: ["timestamps", "audit", shareable],
      fields: [{ name: "title", type: "string" as const, required: false }],
    },
    {
      name: "task",
      version: 1,
      idPrefix: "task",
      fields: [{ name: "title", type: "string" as const, required: false }],
    },
  ],
  relations: [],
} satisfies DatafnSchema;

const MODELS = [
  "note",
  "task",
  "kv",
  "publicLink",
  "__datafn_permissions_global",
  "__datafn_principal_memberships",
  "__datafn_principal_hierarchy",
];

async function setup(database: Adapter = memoryAdapter()) {
  await database.initialize();
  const directory = createMemoryIndexedDirectoryStore();
  const publicLinks = createDatafnPublicLinksPlugin<{ actorId: string }>({
    authenticateOwner: (request) => {
      const actorId = request.headers.get("x-actor");
      return actorId ? { actorId } : null;
    },
    getOwnerActorId: (session) => session.actorId,
    getOwnerNamespace: (actorId) => `user:${actorId}`,
    directory,
  });
  const events: DataFnEvent[] = [];
  const server = await createDatafnServer<Ctx>({
    schema,
    database,
    publicLinks,
    allowUnknownResources: true,
    observability: { events: (event) => { events.push(event as DataFnEvent); } },
    context: async (request) => ({
      actorId: request.headers.get("x-actor"),
      publicLink: await publicLinks.resolve(database, publicLinks.readToken(request)),
    }),
    authorize: (ctx) => Boolean(ctx.actorId || ctx.publicLink),
    namespaceProvider: {
      getNamespace: (ctx) => ctx.publicLink?.namespace ?? `user:${ctx.actorId ?? "anonymous"}`,
      getActorId: (ctx) => ctx.publicLink?.actorId ?? ctx.actorId ?? undefined,
    },
  });
  return { server, database, directory, events };
}

async function post(server: DatafnServer<Ctx>, path: string, body: unknown, headers: Record<string, string>) {
  const response = await server.router.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    {} as Ctx,
  );
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/**
 * Writes records in both resources, a KV entry, a public link and grants:
 * each actor shares a note with the other, and bob also with carol.
 */
async function seed(server: DatafnServer<Ctx>, actor: "alice" | "bob"): Promise<string> {
  const headers = { "x-actor": actor };
  const other = actor === "alice" ? BOB : ALICE;
  const mutations = [
    { resource: "note", operation: "insert", id: `note:${actor}`, record: { title: `${actor} note` } },
    { resource: "task", operation: "insert", id: `task:${actor}`, record: { title: `${actor} task` } },
    { resource: "kv", operation: "insert", id: `kv:${actor}-theme`, record: { value: { theme: "dark" } } },
    { resource: "note", operation: "share", id: `note:${actor}`, shareWith: { principalId: other, level: "viewer" } },
    ...(actor === "bob"
      ? [{ resource: "note", operation: "share", id: "note:bob", shareWith: { principalId: "user:carol", level: "viewer" } }]
      : []),
  ].map((mutation, index) => ({ version: 1, clientId: `client-${actor}`, mutationId: `${actor}-${index}`, ...mutation }));
  const pushed = await post(server, "/datafn/push", { clientId: `client-${actor}`, mutations }, headers);
  expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
  expect(pushed.body.ok, JSON.stringify(pushed.body)).toBe(true);

  const link = await post(server, "/datafn/public-links", {
    resource: "note",
    recordId: `note:${actor}`,
    scope: "record",
    level: "viewer",
  }, headers);
  expect(link.status, JSON.stringify(link.body)).toBe(200);
  return link.body.result.token as string;
}

/** Every stored row, read past the namespace wrapper. */
async function dump(database: Adapter): Promise<Array<{ table: string; row: Row }>> {
  const rows: Array<{ table: string; row: Row }> = [];
  for (const model of MODELS) {
    for (const row of await database.findMany<Row>({ model, where: [] })) rows.push({ table: model, row });
  }
  for (const table of listNamespacedInternalTables()) {
    for (const row of await database.internal.findMany(table, [])) rows.push({ table, row });
  }
  return rows;
}

/** A row the erased namespace owns, or a grant or edge one of its principals holds. */
const belongsTo = (namespace: string, actorId: string) => ({ row }: { row: Row }) =>
  row.__ns === namespace ||
  row.namespace === namespace ||
  row.principalId === namespace ||
  row.actorId === actorId ||
  row.parentPrincipalId === namespace;

async function readNote(server: DatafnServer<Ctx>, token: string, id: string) {
  return post(server, "/datafn/query", {
    resource: "note",
    version: 1,
    filters: { id },
    select: ["id", "title"],
  }, { "x-datafn-public-link-token": token });
}

describe("DATA-98 eraseNamespace", () => {
  it("removes every row of one namespace and the grants it holds, and leaves the other namespace untouched", async () => {
    const { server, database, directory, events } = await setup();
    try {
      const aliceToken = await seed(server, "alice");
      const bobToken = await seed(server, "bob");
      expect((await readNote(server, aliceToken, "note:alice")).status).toBe(200);

      const before = await dump(database);
      const aliceBefore = before.filter(belongsTo(ALICE, "alice"));
      // The fixture writes every kind of row the erase must remove.
      for (const table of [
        "note", "task", "kv", "publicLink", "__datafn_permissions_global",
        "__datafn_changes", "__datafn_idempotency", "__datafn_meta", "__datafn_revisions",
      ]) {
        expect(aliceBefore.some((entry) => entry.table === table), table).toBe(true);
      }
      // bob's grant to alice is a grant alice holds in bob's namespace.
      expect(aliceBefore.some(({ row }) => row.__ns === BOB && row.principalId === ALICE)).toBe(true);
      const others = before.filter((entry) => !belongsTo(ALICE, "alice")(entry));
      const aliceLinkIds = aliceBefore.filter((entry) => entry.table === "publicLink").map(({ row }) => row.id);
      expect(await directory.get(`datafn:publicLink:${aliceLinkIds[0]}`)).not.toBeNull();

      const result = await server.eraseNamespace(ALICE);

      const after = await dump(database);
      expect(after.filter(belongsTo(ALICE, "alice"))).toEqual([]);
      expect(after).toEqual(others);
      expect(result.total).toBe(aliceBefore.length);
      expect(await directory.get(`datafn:publicLink:${aliceLinkIds[0]}`)).toBeNull();

      const erased = events.filter((event) => event.type === "datafn.namespace.erased");
      expect(erased).toHaveLength(1);
      expect(erased[0].metadata).toMatchObject({ namespace: ALICE, total: aliceBefore.length });
      expect(erased[0].metadata.deleted).toEqual(result.deleted);

      // The erased namespace's public link is refused; bob's still serves.
      const refused = await post(server, "/datafn/public-links/resolve", { token: aliceToken }, {});
      expect(refused.status).toBe(404);
      expect((await readNote(server, aliceToken, "note:alice")).status).toBe(403);
      const bobRead = await readNote(server, bobToken, "note:bob");
      expect(bobRead.status).toBe(200);
      expect(bobRead.body.result.data).toMatchObject([{ id: "note:bob", title: "bob note" }]);

      // Idempotent: a second call finds nothing and changes nothing.
      const again = await server.eraseNamespace(ALICE);
      expect(again.total).toBe(0);
      expect(await dump(database)).toEqual(others);
    } finally {
      await server.close();
    }
  });

  it("completes on retry after an erase interrupted after its first table", async () => {
    const inner = memoryAdapter();
    let deletes = 0;
    let failAt: number | null = null;
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
          deletes += 1;
          if (failAt !== null && deletes === failAt) throw new Error("connection lost");
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    const { server, events } = await setup(database);
    try {
      const aliceToken = await seed(server, "alice");
      await seed(server, "bob");
      const before = await dump(inner);
      const others = before.filter((entry) => !belongsTo(ALICE, "alice")(entry));

      deletes = 0;
      failAt = 2;
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      failAt = null;
      const partial = await dump(inner);
      // The first table (public links) is gone; the records are not yet.
      expect(partial.some(({ table, row }) => table === "publicLink" && row.__ns === ALICE)).toBe(false);
      expect(partial.some(({ table, row }) => table === "note" && row.__ns === ALICE)).toBe(true);
      expect((await post(server, "/datafn/public-links/resolve", { token: aliceToken }, {})).status).toBe(404);
      expect(events.some((event) => event.type === "datafn.namespace.erased")).toBe(false);

      await server.eraseNamespace(ALICE);
      const after = await dump(inner);
      expect(after.filter(belongsTo(ALICE, "alice"))).toEqual([]);
      expect(after).toEqual(others);
    } finally {
      await server.close();
    }
  });

  it("removes grants held by the principals the host names", async () => {
    const { server, database } = await setup();
    try {
      await seed(server, "bob");
      expect((await database.findMany<Row>({ model: "__datafn_permissions_global", where: [] }))
        .some((row) => row.principalId === "user:carol")).toBe(true);

      // carol's namespace is not a principal; the host names carol's principal.
      await server.eraseNamespace("org:acme:carol", { principalIds: ["user:carol"] });

      const grants = await database.findMany<Row>({ model: "__datafn_permissions_global", where: [] });
      expect(grants.map((row) => row.principalId).sort()).toEqual([expect.stringMatching(/^public_link:/), ALICE]);
    } finally {
      await server.close();
    }
  });

  it("refuses an empty namespace and a database without namespace isolation", async () => {
    const { server } = await setup();
    const unisolated = await createDatafnServer({ schema, database: memoryAdapter(), allowUnknownResources: true });
    try {
      await expect(server.eraseNamespace("")).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_INVALID" });
      await expect(server.eraseNamespace(undefined as unknown as string))
        .rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_INVALID" });
      await expect(unisolated.eraseNamespace("datafn"))
        .rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
    } finally {
      await server.close();
      await unisolated.close();
    }
  });
});

function pgliteAsPool(pg: PGlite): PostgresPool {
  const client = {
    async query<R>(sqlText: string, parameters: readonly unknown[]) {
      const result = await pg.query<R>(sqlText, [...parameters]);
      const command = (/^\s*(\w+)/.exec(sqlText)?.[1] ?? "").toUpperCase();
      return {
        command: command as PostgresQueryResult<R>["command"],
        rowCount: result.affectedRows ?? result.rows.length,
        rows: result.rows,
      };
    },
    release() {},
  } as unknown as PostgresPoolClient;
  return {
    async connect() {
      return client;
    },
    async end() {
      await pg.close();
    },
  };
}

describe("DATA-98 eraseNamespace on PostgreSQL (PGlite)", { timeout: 60_000 }, () => {
  it("erases one namespace's rows when sharing tables were never created", async () => {
    const pg = new PGlite();
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const plainSchema = { resources: [schema.resources[1], { ...schema.resources[1], name: "note", idPrefix: "note" }], relations: [] };
    const tables = ["note", "task", "kv", "datafnTimezoneChange"];
    const database = kyselyAdapter({
      db: kysely,
      dialect: "postgres",
      schema: Object.fromEntries(tables.map((table) => [table, table])),
    }) as Adapter;
    for (const table of tables) {
      await database.rawSql!.execute(
        `CREATE TABLE "${table}" (id text, "__ns" text, title text, value jsonb, timezone text, "effectiveFrom" bigint, "recordedAt" bigint, PRIMARY KEY ("__ns", id))`,
      );
    }
    const server = await createDatafnServer<Ctx>({
      schema: plainSchema as DatafnSchema,
      database,
      allowUnknownResources: true,
      context: (request) => ({ actorId: request.headers.get("x-actor"), publicLink: null }),
      namespaceProvider: { getNamespace: (ctx) => `user:${ctx.actorId}`, getActorId: (ctx) => ctx.actorId ?? undefined },
    });
    try {
      for (const actor of ["alice", "bob"]) {
        const pushed = await post(server, "/datafn/push", {
          clientId: `client-${actor}`,
          mutations: [
            { resource: "note", operation: "insert", id: "note:1", record: { title: actor } },
            { resource: "task", operation: "insert", id: "task:1", record: { title: actor } },
            { resource: "kv", operation: "insert", id: "kv:theme", record: { value: { theme: actor } } },
          ].map((mutation, index) => ({ version: 1, clientId: `client-${actor}`, mutationId: `${actor}-${index}`, ...mutation })),
        }, { "x-actor": actor });
        expect(pushed.body.ok, JSON.stringify(pushed.body)).toBe(true);
      }
      const count = async (namespace: string) => {
        let total = 0;
        for (const table of tables) {
          total += Number((await database.rawSql!.query(`SELECT count(*)::int AS n FROM "${table}" WHERE "__ns" = ?`, [namespace]))[0].n);
        }
        for (const table of listNamespacedInternalTables()) {
          await ensureInternalTable(database, table);
          total += Number((await database.rawSql!.query(`SELECT count(*)::int AS n FROM "${table}" WHERE "namespace" = ?`, [namespace]))[0].n);
        }
        return total;
      };
      const bobBefore = await count(BOB);
      expect(await count(ALICE)).toBeGreaterThan(3);

      const result = await server.eraseNamespace(ALICE);
      expect(result.deleted.__datafn_permissions_global).toBe(0);
      expect(await count(ALICE)).toBe(0);
      expect(await count(BOB)).toBe(bobBefore);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });
});

/**
 * DATA-98: `eraseNamespace` removes everything DataFn stores for one
 * namespace (records, KV, change-log payloads, revisions, idempotency rows,
 * public links and grants in both directions), leaves every other namespace
 * untouched, completes on retry after an interrupted call, and the erased
 * namespace's public links stop resolving. What stays is the namespace's
 * sequence counter and id-only delete changes for its clients.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import BetterSqlite3 from "better-sqlite3";
import { Kysely, PostgresDialect, SqliteDialect, type PostgresPool, type PostgresPoolClient, type PostgresQueryResult } from "kysely";
import { createMemoryIndexedDirectoryStore, kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { getJoinStoreKey, getRelationJoinTableName, resolveJoinStoreResources, type DatafnSchema } from "@datafn/core";
import { describe, expect, it, vi } from "vitest";
import {
  createDatafnPublicLinksPlugin,
  createDatafnServer,
  type DataFnEvent,
  type DatafnPublicLinkPrincipal,
  type DatafnServer,
} from "../src/index.js";
import { ensureInternalTable, listNamespacedInternalTables } from "../src/execution/internal-tables.js";
import { actorIdsFor, planResourceErase } from "../src/namespace-erase.js";
import type { SearchProvider } from "../src/search-provider.js";
import { mixedSelfReferenceCycle } from "./drizzle-sqlite/fixture.js";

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

async function setup(database: Adapter = memoryAdapter(), extra: { searchProvider?: SearchProvider } = {}) {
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
    ...extra,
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

/** What an erase keeps of a namespace: its sequence counter and id-only delete changes. */
const isResidue = ({ table, row }: { table: string; row: Row }) =>
  table === "__datafn_meta" || (table === "__datafn_changes" && row.op === "delete" && row.record == null);

/** Record ids the erased namespace's id-only delete changes name, by resource. */
const tombstonesOf = (rows: Array<{ table: string; row: Row }>, namespace: string) =>
  rows
    .filter(({ table, row }) => table === "__datafn_changes" && row.namespace === namespace && row.op === "delete")
    .map(({ row }) => `${row.resource}/${row.record_id}`)
    .sort();

const key = (entry: { table: string; row: Row }) => JSON.stringify(entry);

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

/**
 * The memory adapter with a per-attempt budget of change rows written, as a
 * Workers invocation's query limit: `reset` starts the next attempt.
 */
function changeWriteBudget(limit: number) {
  const inner = memoryAdapter();
  let written = 0;
  const charge = (rows: number) => {
    written += rows;
    if (written > limit) throw new Error("too many queries");
  };
  const internal = new Proxy(inner.internal, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === "create") {
        return async (table: string, data: Record<string, unknown>) => {
          if (table === "__datafn_changes") charge(1);
          return target.create(table, data);
        };
      }
      if (property === "createMany" && typeof value === "function") {
        return async (table: string, data: Record<string, unknown>[]) => {
          if (table === "__datafn_changes") charge(data.length);
          return target.createMany!(table, data);
        };
      }
      return value;
    },
  });
  const database = new Proxy(inner, {
    get(target, property, receiver) {
      return property === "internal" ? internal : Reflect.get(target, property, receiver);
    },
  }) as Adapter;
  return { inner, database, reset: () => { written = 0; } };
}

/** Calls `erase` as separate attempts until one completes; returns how many ran. */
async function attemptsUntilErased(erase: () => Promise<unknown>, reset: () => void, most = 4): Promise<number> {
  for (let attempt = 1; attempt <= most; attempt += 1) {
    reset();
    if (await erase().then(() => true, (error: Error) => {
      expect(error.message).toBe("too many queries");
      return false;
    })) return attempt;
  }
  return Infinity;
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
      // Only the sequence counter and id-only delete changes stay of alice.
      expect(after.filter(belongsTo(ALICE, "alice")).filter((entry) => !isResidue(entry))).toEqual([]);
      expect(tombstonesOf(after, ALICE)).toEqual(["kv/kv:alice-theme", "note/note:alice", "task/task:alice"]);
      expect(result.tombstones).toBe(3);
      expect(result.total).toBe(aliceBefore.filter((entry) => !isResidue(entry)).length);
      expect(result.pendingDirectoryTasks).toBe(0);
      expect(await directory.get(`datafn:publicLink:${aliceLinkIds[0]}`)).toBeNull();

      // bob's rows are all still there; his change log gained the delete of
      // the grant alice held in his namespace, as an unshare records it, and
      // one revocation for each actor id that is alice's principal (`alice`,
      // `user:alice`), each with only the fields pull reads; his sequence
      // counter moved past them.
      const isMeta = (entry: { table: string }) => entry.table === "__datafn_meta";
      const afterOthers = after.filter((entry) => !belongsTo(ALICE, "alice")(entry));
      const afterKeys = new Set(afterOthers.map(key));
      expect(others.filter((entry) => !isMeta(entry) && !afterKeys.has(key(entry)))).toEqual([]);
      const nextSeq = (rows: typeof after) => rows.find((entry) => isMeta(entry) && entry.row.namespace === BOB)?.row.next_server_seq;
      expect(nextSeq(afterOthers)).toBe(Number(nextSeq(others)) + 3);
      const othersKeys = new Set(others.map(key));
      const added = afterOthers.filter((entry) => !isMeta(entry) && !othersKeys.has(key(entry)));
      expect(added.map((entry) => [entry.table, entry.row.namespace, entry.row.resource, entry.row.op, entry.row.record_id])).toEqual([
        ["__datafn_changes", BOB, "__datafn_permissions_global", "delete", `note:${BOB}:note:bob:${ALICE}`],
        ["__datafn_changes", BOB, "__datafn_actor_revocations", "delete", `${ALICE}:alice`],
        ["__datafn_changes", BOB, "__datafn_actor_revocations", "delete", `${ALICE}:${ALICE}`],
      ]);
      const grantFields = { resourceType: "note", resourceNs: BOB, resourceId: "note:bob", principalId: ALICE, level: "viewer" };
      expect(JSON.parse(String(added[0].row.record))).toEqual({ id: `note:${BOB}:note:bob:${ALICE}`, ...grantFields });
      expect(added.slice(1).map((entry) => JSON.parse(String(entry.row.record)))).toEqual([
        { actorId: "alice", lostGrants: [grantFields] },
        { actorId: ALICE, lostGrants: [grantFields] },
      ]);

      const erased = events.filter((event) => event.type === "datafn.namespace.erased");
      expect(erased).toHaveLength(1);
      expect(erased[0].metadata).toMatchObject({
        namespace: ALICE,
        total: result.total,
        tombstones: 3,
        pendingDirectoryTasks: 0,
      });
      expect(erased[0].metadata.deleted).toEqual({ ...result.deleted });

      // The erased namespace's public link is refused; bob's still serves.
      const refused = await post(server, "/datafn/public-links/resolve", { token: aliceToken }, {});
      expect(refused.status).toBe(404);
      expect((await readNote(server, aliceToken, "note:alice")).status).toBe(403);
      const bobRead = await readNote(server, bobToken, "note:bob");
      expect(bobRead.status).toBe(200);
      expect(bobRead.body.result.data).toMatchObject([{ id: "note:bob", title: "bob note" }]);

      // Idempotent: a second call finds nothing and changes nothing but the
      // erase generation, which clones compare (see namespace-erase-state.ts).
      const again = await server.eraseNamespace(ALICE);
      expect(again).toMatchObject({ total: 0, tombstones: 0 });
      const generation = ({ table, row }: { table: string; row: Row }) => table === "__datafn_meta" && row.id === `erase:${ALICE}`;
      expect((await dump(database)).filter((entry) => !generation(entry))).toEqual(after.filter((entry) => !generation(entry)));
      expect((await dump(database)).find(generation)?.row).toMatchObject({ namespace: null, next_server_seq: 4 });
    } finally {
      await server.close();
    }
  });

  /** A memory database whose `deleteMany` fails once on the call `failOn` picks. */
  function interruptible() {
    const inner = memoryAdapter();
    const state: { deletes: number; failOn: ((params: Parameters<Adapter["deleteMany"]>[0], call: number) => boolean) | null } = {
      deletes: 0,
      failOn: null,
    };
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
          state.deletes += 1;
          if (state.failOn?.(params, state.deletes)) {
            state.failOn = null;
            throw new Error("connection lost");
          }
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    return { inner, database, state };
  }

  it("completes on retry after an erase interrupted after its first table", async () => {
    const { inner, database, state } = interruptible();
    const { server, events } = await setup(database);
    try {
      const aliceToken = await seed(server, "alice");
      await seed(server, "bob");

      state.deletes = 0;
      state.failOn = (_params, call) => call === 2;
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      const partial = await dump(inner);
      // The first table (public links) is gone; the records are not yet.
      expect(partial.some(({ table, row }) => table === "publicLink" && row.__ns === ALICE)).toBe(false);
      expect(partial.some(({ table, row }) => table === "note" && row.__ns === ALICE)).toBe(true);
      expect((await post(server, "/datafn/public-links/resolve", { token: aliceToken }, {})).status).toBe(404);
      expect(events.some((event) => event.type === "datafn.namespace.erased")).toBe(false);

      await server.eraseNamespace(ALICE);
      const after = await dump(inner);
      expect(after.filter(belongsTo(ALICE, "alice")).filter((entry) => !isResidue(entry))).toEqual([]);
      expect(tombstonesOf(after, ALICE)).toEqual(["kv/kv:alice-theme", "note/note:alice", "task/task:alice"]);
    } finally {
      await server.close();
    }
  });

  it("keeps the delete changes of tables erased before an interruption", async () => {
    const { inner, database, state } = interruptible();
    const { server } = await setup(database);
    try {
      await seed(server, "alice");
      // note is erased (tombstoned, then deleted); the erase fails on task.
      state.failOn = (params) => params.model === "task" && params.namespace === ALICE;
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      const partial = await dump(inner);
      expect(partial.some(({ table, row }) => table === "note" && row.__ns === ALICE)).toBe(false);
      expect(partial.some(({ table, row }) => table === "task" && row.__ns === ALICE)).toBe(true);

      await server.eraseNamespace(ALICE);
      const after = await dump(inner);
      expect(after.filter(belongsTo(ALICE, "alice")).filter((entry) => !isResidue(entry))).toEqual([]);
      // The retry's change-log sweep kept note's delete change.
      expect(tombstonesOf(after, ALICE)).toEqual(expect.arrayContaining(["note/note:alice", "task/task:alice"]));
    } finally {
      await server.close();
    }
  });

  it("publishes no second delete change on retry after every row was tombstoned, reading only changes since the erase began", async () => {
    const { inner, database, state } = interruptible();
    const { server } = await setup(database);
    try {
      const ids = Array.from({ length: 620 }, (_, index) => `note:${String(index).padStart(4, "0")}`);
      for (const id of ids) await inner.create({ model: "note", data: { id, __ns: ALICE, title: "t" } });
      state.failOn = (params) => params.model === "note" && params.namespace === ALICE;
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      const reads = vi.spyOn(inner.internal, "findMany");

      const retry = await server.eraseNamespace(ALICE);

      expect(retry).toMatchObject({ tombstones: 0, deleted: { note: 620 } });
      // Each per-record change lookup is bounded below by the erase's start, not the whole history.
      const lookups = reads.mock.calls.filter(([table, where]) =>
        table === "__datafn_changes" && where.some((clause) => clause.field === "record_id"));
      expect(lookups.length).toBeGreaterThan(0);
      expect(lookups.every(([, where]) => where.some((clause) => clause.field === "server_seq" && clause.op === "gt"))).toBe(true);
      const changes = await inner.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: ALICE },
        { field: "resource", op: "eq", value: "note" },
      ]);
      expect(changes.map((change) => change.record_id).sort()).toEqual(ids);
    } finally {
      await server.close();
    }
  });

  it("completes under a change-write budget that resets to the same limit on every attempt", async () => {
    // Each attempt (a Workers invocation) may write at most 600 change rows.
    const { inner, database, reset } = changeWriteBudget(600);
    const { server } = await setup(database);
    try {
      const ids = Array.from({ length: 620 }, (_, index) => `note:${String(index).padStart(4, "0")}`);
      for (const id of ids) await inner.create({ model: "note", data: { id, __ns: ALICE, title: "t" } });
      expect(await attemptsUntilErased(() => server.eraseNamespace(ALICE), reset)).toBe(2);
      expect(await inner.findMany({ model: "note", where: [], namespace: ALICE })).toEqual([]);
      const deletes = await inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]);
      expect(new Set(deletes.map((change) => change.record_id)).size).toBe(620);
      expect(deletes).toHaveLength(620);
    } finally {
      await server.close();
    }
  });

  it("keeps the erase state where idempotency retention and client mutation ids cannot reach it", async () => {
    const { inner, database, state } = interruptible();
    const { server } = await setup(database);
    try {
      await seed(server, "alice");
      await seed(server, "bob");
      state.failOn = (params) => params.model === "note" && params.namespace === ALICE;
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      // Retention prunes every idempotency row; a client of bob reuses the old marker's id.
      await inner.internal.delete("__datafn_idempotency", [{ field: "namespace", op: "ne", value: "" }]);
      await inner.internal.create("__datafn_idempotency", {
        id: "legacy", namespace: BOB, client_id: null, mutation_id: "datafn.namespace-erase.running", result: "{}", created_at: "2026-12-01T00:00:00.000Z",
      });
      const clone = (actor: string) => post(server, "/datafn/clone", { clientId: `client-${actor}`, tables: ["note"] }, { "x-actor": actor });

      expect((await clone("alice")).body.error?.code).toBe("CONFLICT");
      expect((await clone("bob")).body.ok).toBe(true);
      // Bob's sequence row is still the one his writes use.
      const pushed = await post(server, "/datafn/push", { clientId: "client-bob", mutations: [
        { version: 1, clientId: "client-bob", mutationId: "bob-late", resource: "task", operation: "insert", id: "task:late", record: { title: "late" } },
      ] }, { "x-actor": "bob" });
      expect(pushed.body.ok, JSON.stringify(pushed.body)).toBe(true);

      // The tombstone cursors went with the pruned rows: the retry tombstones
      // what is left again, which repeats delete changes and misses no row.
      expect((await server.eraseNamespace(ALICE)).tombstones).toBe(3);
      expect((await clone("alice")).body.ok).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("tombstones on retry only the rows an interrupted erase did not, including rows written since", async () => {
    const ids = Array.from({ length: 620 }, (_, index) => `note:${String(index).padStart(4, "0")}`);
    const updateIndices = vi.fn<SearchProvider["updateIndices"]>(async () => {});
    const searchProvider = { name: "test-search", search: async () => [], updateIndices } as unknown as SearchProvider;
    const memory = memoryAdapter();
    let failed = false;
    // The second page of note tombstones runs out of budget once (a Workers invocation's query limit).
    const failSecondPage = (rows: Record<string, unknown>[]) => {
      if (!failed && rows.some((row) => row.op === "delete" && row.record_id === ids[500])) {
        failed = true;
        throw new Error("too many queries");
      }
    };
    const internal = new Proxy(memory.internal, {
      get(target, property, receiver) {
        if (property === "create") return async (table: string, data: Record<string, unknown>) => (failSecondPage([data]), target.create(table, data));
        if (property === "createMany") return async (table: string, data: Record<string, unknown>[]) => (failSecondPage(data), target.createMany!(table, data));
        return Reflect.get(target, property, receiver);
      },
    });
    const { server, database } = await setup(new Proxy(memory, {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter, { searchProvider });
    try {
      for (const id of ids) await database.create({ model: "note", data: { id, __ns: ALICE, title: "t" } });
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("too many queries");
      updateIndices.mockClear();
      // Written between the calls, behind the cursor of the page the failed call finished.
      const late = "note:0001x";
      const pushed = await post(server, "/datafn/push", { clientId: "client-alice", mutations: [
        { version: 1, clientId: "client-alice", mutationId: "alice-late", resource: "note", operation: "insert", id: late, record: { title: "late" } },
      ] }, { "x-actor": "alice" });
      expect(pushed.body.ok, JSON.stringify(pushed.body)).toBe(true);

      const retry = await server.eraseNamespace(ALICE);

      // Every row is de-indexed as it is deleted; the tombstones are not repeated.
      const deindexed = updateIndices.mock.calls.filter(([call]) => call.resource === "note")
        .flatMap(([call]) => call.records.map((record) => record.id));
      expect([...new Set(deindexed)].sort()).toEqual([...ids, late].sort());
      expect(retry.tombstones).toBe(121);
      expect(retry.deleted.note).toBe(621);
      const changes = await database.internal.findMany("__datafn_changes", [
        { field: "namespace", op: "eq", value: ALICE },
        { field: "resource", op: "eq", value: "note" },
      ]);
      expect(changes.map((change) => [change.op, change.record_id]).sort())
        .toEqual([...ids, late].sort().map((id) => ["delete", id]));
    } finally {
      await server.close();
    }
  });

  it("reads no change older than the erase's start on a retry after a call stopped while taking its generation", async () => {
    const memory = memoryAdapter();
    let failStart = true;
    let reading = false;
    const read: Row[] = [];
    const internal = new Proxy(memory.internal, {
      get(target, property, receiver) {
        if (property === "create" || property === "update") {
          return async (table: string, ...args: unknown[]) => {
            const id = property === "create"
              ? (args[0] as Row).id
              : (args[0] as Array<{ field: string; value: unknown }>).find((clause) => clause.field === "id")?.value;
            if (failStart && table === "__datafn_meta" && String(id).startsWith("erase-start:")) {
              failStart = false;
              throw new Error("connection lost");
            }
            return (target[property] as (...rest: unknown[]) => unknown)(table, ...args);
          };
        }
        if (property === "findMany") {
          return async (table: string, where: never, opts?: { limit?: number }) => {
            const rows = await target.findMany(table, where, opts as never);
            if (reading && table === "__datafn_changes" && opts?.limit !== 1) read.push(...rows);
            return rows;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const { server } = await setup(new Proxy(memory, {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter);
    try {
      await seed(server, "alice");
      await seed(server, "bob");
      const changes = await memory.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]);
      const start = Math.max(...changes.map((change) => Number(change.server_seq)));
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");

      reading = true;
      await server.eraseNamespace(ALICE);

      // Each change the retry read was written by the erase or after it began.
      expect(read.filter((change) => change.namespace === ALICE && Number(change.server_seq) <= start)).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("leaves only the sequence counter with tombstones turned off", async () => {
    const { server, database } = await setup();
    try {
      await seed(server, "alice");
      const result = await server.eraseNamespace(ALICE, { tombstones: false });
      expect(result.tombstones).toBe(0);
      const left = (await dump(database)).filter(belongsTo(ALICE, "alice"));
      expect(left.map(({ table }) => table)).toEqual(["__datafn_meta"]);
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

  it("matches a colon principal's own actor only, never a distinct actor its suffix names", async () => {
    expect(actorIdsFor(["user:alice"]).sort()).toEqual(["alice", "user:alice"]);
    expect(actorIdsFor(["user:idp:alice"])).toEqual(["user:idp:alice"]);

    const { server, database } = await setup();
    try {
      const memberships = "__datafn_principal_memberships";
      for (const [id, actorId] of [["m-colon-principal", "user:idp:alice"], ["m-distinct-actor", "idp:alice"]]) {
        await database.create({ model: memberships, data: { id, __ns: BOB, actorId, principalId: "org:acme" } });
      }
      await database.create({ model: "__datafn_permissions_note", data: { id: "legacy-idp", __ns: BOB, userId: "idp:alice" } });

      await server.eraseNamespace("user:idp:alice");

      expect((await database.findMany<Row>({ model: memberships, where: [] })).map((row) => row.id))
        .toEqual(["m-distinct-actor"]);
      expect(await database.findMany<Row>({ model: "__datafn_permissions_note", where: [] })).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("erases legacy grant tables of resources that are not shareable", async () => {
    const { server, database } = await setup();
    try {
      const table = "__datafn_permissions_task";
      await database.create({ model: table, data: { id: "issued", __ns: ALICE, userId: "bob" } });
      await database.create({ model: table, data: { id: "held", __ns: BOB, userId: "alice" } });
      await database.create({ model: table, data: { id: "other", __ns: BOB, userId: "carol" } });

      const result = await server.eraseNamespace(ALICE);

      expect((await database.findMany<Row>({ model: table, where: [] })).map((row) => row.id)).toEqual(["other"]);
      expect(result.deleted[table]).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("counts resources named like Object.prototype members as numbers", async () => {
    const database = memoryAdapter();
    const reserved = ["constructor", "__proto__", "toString"].map((name) => ({
      name,
      version: 1,
      fields: [{ name: "title", type: "string" as const, required: false }],
    }));
    const server = await createDatafnServer<Ctx>({
      schema: { resources: reserved, relations: [] } as DatafnSchema,
      database,
      allowUnknownResources: true,
      namespaceProvider: { getNamespace: () => ALICE, getActorId: () => "alice" },
    });
    try {
      for (const { name } of reserved) {
        await database.create({ model: name, data: { id: `${name}-1`, __ns: ALICE, title: "x" } });
      }
      const result = await server.eraseNamespace(ALICE, { tombstones: false });
      expect(typeof result.total).toBe("number");
      expect(result.total).toBe(3);
      for (const { name } of reserved) {
        expect(Object.hasOwn(result.deleted, name), name).toBe(true);
        expect(result.deleted[name], name).toBe(1);
      }
    } finally {
      await server.close();
    }
  });

  it("de-indexes every resource the mutation path indexes, not only those with search indices", async () => {
    const updateIndices = vi.fn<SearchProvider["updateIndices"]>(async () => {});
    const searchProvider = { name: "test-search", search: async () => [], updateIndices } as unknown as SearchProvider;
    const { server } = await setup(memoryAdapter(), { searchProvider });
    try {
      await seed(server, "alice");
      updateIndices.mockClear();

      await server.eraseNamespace(ALICE);

      const removed = updateIndices.mock.calls
        .map(([call]) => call)
        .filter((call) => call.operation === "delete")
        .flatMap((call) => call.records.map((record) => `${call.resource}/${String(record.id)}@${String(record.__ns)}`))
        .sort();
      // task and kv declare no search indices; the mutation path indexed them
      // anyway. Each row goes at its tombstone pass and again at its delete.
      expect([...new Set(removed)]).toEqual([`kv/kv:alice-theme@${ALICE}`, `note/note:alice@${ALICE}`, `task/task:alice@${ALICE}`]);
    } finally {
      await server.close();
    }
  });

  it("orders resources so rows that reference another resource go before it", () => {
    const resource = (name: string) => ({ name, version: 1, fields: [] });
    const { order } = planResourceErase({
      resources: ["org", "project", "task", "comment", "folder", "a", "b"].map(resource),
      relations: [
        { from: "task", to: "project", type: "many-one", relation: "project" },
        { from: "org", to: "project", type: "one-many", relation: "projects" },
        { from: "task", to: "comment", type: "one-many", relation: "comments" },
        { from: "folder", to: "folder", type: "htree", relation: "parent" },
        { from: "a", to: "b", type: "many-one", relation: "b" },
        { from: "b", to: "a", type: "many-one", relation: "a" },
      ],
    } as unknown as DatafnSchema);
    const before = (child: string, parent: string) => expect(order.indexOf(child), `${child} before ${parent}`)
      .toBeLessThan(order.indexOf(parent));
    before("comment", "task");
    before("task", "project");
    before("project", "org");
    expect([...order].sort()).toEqual(["a", "b", "comment", "folder", "org", "project", "task"]);
  });

  it("matches an actor only when its canonical principal is one of the erased principals", async () => {
    // A bare principal is not the principal of actor alice (that is user:alice),
    // and a principal with a space after the prefix is not either.
    expect(actorIdsFor(["alice"])).toEqual([]);
    expect(actorIdsFor(["user: alice"])).toEqual(["user: alice"]);

    const { server, database } = await setup();
    try {
      const memberships = "__datafn_principal_memberships";
      await database.create({ model: memberships, data: { id: "m-alice", __ns: BOB, actorId: "alice", principalId: "org:acme" } });
      await database.create({ model: "__datafn_permissions_note", data: { id: "legacy-alice", __ns: BOB, userId: "alice" } });

      await server.eraseNamespace("org:other", { principalIds: ["alice", "user: alice"] });

      expect((await database.findMany<Row>({ model: memberships, where: [] })).map((row) => row.id)).toEqual(["m-alice"]);
      expect(await database.findMany<Row>({ model: "__datafn_permissions_note", where: [] })).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("treats a MySQL missing table as empty, and lets missing-table-shaped failures of other steps propagate", async () => {
    // A MySQL deployment that never created the hierarchy table.
    const inner = memoryAdapter();
    const mysqlMissing = () => Object.assign(
      new Error("Table 'app.__datafn_principal_hierarchy' doesn't exist"),
      { code: "ER_NO_SUCH_TABLE", errno: 1146 },
    );
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "deleteMany" && property !== "findMany") return Reflect.get(target, property, receiver);
        return async (params: { model: string }) => {
          if (params.model === "__datafn_principal_hierarchy") throw mysqlMissing();
          return (target as any)[property](params);
        };
      },
    }) as Adapter;
    const mysql = await setup(database);
    try {
      await seed(mysql.server, "alice");
      await expect(mysql.server.eraseNamespace(ALICE)).resolves.toMatchObject({ tombstones: 3 });
    } finally {
      await mysql.server.close();
    }

    // The search provider and the public-link directory are not tables: an
    // error shaped like a missing table there fails the erase, with no event.
    const updateIndices = vi.fn<SearchProvider["updateIndices"]>(async () => {});
    const searchProvider = { name: "test-search", search: async () => [], updateIndices } as unknown as SearchProvider;
    const searching = await setup(memoryAdapter(), { searchProvider });
    try {
      await seed(searching.server, "alice");
      updateIndices.mockImplementation(async () => {
        throw new Error('relation "search_index" does not exist');
      });
      await expect(searching.server.eraseNamespace(ALICE)).rejects.toThrow("search_index");
      expect(searching.events.some((event) => event.type === "datafn.namespace.erased")).toBe(false);
      expect((await searching.database.findMany<Row>({ model: "note", where: [] })).some((row) => row.__ns === ALICE))
        .toBe(true);
    } finally {
      await searching.server.close();
    }

    const linking = await setup();
    try {
      await seed(linking.server, "alice");
      linking.directory.delete = async () => {
        throw new Error("no such table: public_link_directory");
      };
      await expect(linking.server.eraseNamespace(ALICE)).rejects.toThrow("public_link_directory");
      expect((await linking.database.findMany<Row>({ model: "publicLink", where: [] })).some((row) => row.__ns === ALICE))
        .toBe(true);
    } finally {
      await linking.server.close();
    }
  });

  it("erases the public links of a namespace on a server without the public-links plugin, so a server with it refuses the token", async () => {
    const { server, database, directory } = await setup();
    const eraser = await serverFor(schema, database);
    try {
      const aliceToken = await seed(server, "alice");
      const bobToken = await seed(server, "bob");
      const [aliceLink] = await database.findMany<Row>({ model: "publicLink", where: [], namespace: ALICE });

      const result = await eraser.eraseNamespace(ALICE);

      expect(result.deleted.publicLink).toBe(1);
      expect((await database.findMany<Row>({ model: "publicLink", where: [] })).map((row) => row.__ns)).toEqual([BOB]);
      // The directory entry this server cannot reach is stale, and serves nothing.
      expect(await directory.get(`datafn:publicLink:${String(aliceLink.id)}`)).not.toBeNull();
      expect((await post(server, "/datafn/public-links/resolve", { token: aliceToken }, {})).status).toBe(404);
      expect((await readNote(server, aliceToken, "note:alice")).status).toBe(403);
      expect((await readNote(server, bobToken, "note:bob")).status).toBe(200);
    } finally {
      await eraser.close();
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

/** Rows of `namespace` in `tables` and the internal tables, past the erase's residue. */
async function countRows(database: Adapter, tables: readonly string[], namespace: string): Promise<number> {
  let total = 0;
  for (const table of tables) {
    total += Number((await database.rawSql!.query(`SELECT count(*)::int AS n FROM "${table}" WHERE "__ns" = ?`, [namespace]))[0].n);
  }
  for (const table of listNamespacedInternalTables()) {
    if (table === "__datafn_meta") continue;
    await ensureInternalTable(database, table);
    total += Number((await database.rawSql!.query(
      table === "__datafn_changes"
        ? `SELECT count(*)::int AS n FROM "${table}" WHERE "namespace" = ? AND NOT (op = 'delete' AND record IS NULL)`
        : `SELECT count(*)::int AS n FROM "${table}" WHERE "namespace" = ?`,
      [namespace],
    ))[0].n);
  }
  return total;
}

describe("DATA-98 eraseNamespace on PostgreSQL (PGlite)", { timeout: 60_000 }, () => {
  it("erases one namespace's rows when sharing and public-link tables were never created", async () => {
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
    // The plugin is installed, but its publicLink table was never created.
    const publicLinks = createDatafnPublicLinksPlugin<{ actorId: string }>({
      authenticateOwner: () => null,
      getOwnerActorId: (session) => session.actorId,
      getOwnerNamespace: (actorId) => `user:${actorId}`,
      directory: createMemoryIndexedDirectoryStore(),
    });
    const server = await createDatafnServer<Ctx>({
      schema: plainSchema as DatafnSchema,
      database,
      publicLinks,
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
      const count = (namespace: string) => countRows(database, tables, namespace);
      const bobBefore = await count(BOB);
      expect(await count(ALICE)).toBeGreaterThan(3);

      const result = await server.eraseNamespace(ALICE);
      expect(result.deleted.__datafn_permissions_global).toBe(0);
      expect(result.deleted.publicLink ?? 0).toBe(0);
      expect(result.tombstones).toBe(3);
      expect(await count(ALICE)).toBe(0);
      expect(await count(BOB)).toBe(bobBefore);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });
  it("erases a parent declared before the child that references it under an enforced foreign key", async () => {
    const pg = new PGlite();
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const tables = ["project", "task"];
    const database = kyselyAdapter({
      db: kysely,
      dialect: "postgres",
      schema: Object.fromEntries(tables.map((table) => [table, table])),
    }) as Adapter;
    await database.rawSql!.execute(`CREATE TABLE "project" (id text, "__ns" text, title text, PRIMARY KEY ("__ns", id))`);
    // The namespace-qualified, non-cascading key drizzle-codegen emits for a many-one relation.
    await database.rawSql!.execute(
      `CREATE TABLE "task" (id text, "__ns" text, title text, "projectId" text, PRIMARY KEY ("__ns", id), ` +
        `FOREIGN KEY ("__ns", "projectId") REFERENCES "project" ("__ns", id))`,
    );
    const relationalSchema = {
      resources: [
        { name: "project", version: 1, idPrefix: "project", fields: [{ name: "title", type: "string", required: false }] },
        {
          name: "task",
          version: 1,
          idPrefix: "task",
          fields: [
            { name: "title", type: "string", required: false },
            { name: "projectId", type: "string", required: false },
          ],
        },
      ],
      relations: [{ from: "task", to: "project", type: "many-one", relation: "project", fkField: "projectId" }],
    } as unknown as DatafnSchema;
    const server = await createDatafnServer<Ctx>({
      schema: relationalSchema,
      database,
      allowUnknownResources: true,
      context: (request) => ({ actorId: request.headers.get("x-actor"), publicLink: null }),
      namespaceProvider: { getNamespace: (ctx) => `user:${ctx.actorId}`, getActorId: (ctx) => ctx.actorId ?? undefined },
    });
    try {
      for (const actor of ["alice", "bob"]) {
        for (const statement of [
          `INSERT INTO "project" (id, "__ns", title) VALUES ('project:1', 'user:${actor}', 'p')`,
          `INSERT INTO "task" (id, "__ns", title, "projectId") VALUES ('task:1', 'user:${actor}', 't', 'project:1')`,
        ]) {
          await database.rawSql!.execute(statement);
        }
      }

      const result = await server.eraseNamespace(ALICE);

      expect(result.deleted).toMatchObject({ project: 1, task: 1 });
      expect(await countRows(database, tables, ALICE)).toBe(0);
      expect(await countRows(database, tables, BOB)).toBe(2);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("erases mutually referencing resources under enforced foreign keys, and a retry finds nothing", async () => {
    const pg = new PGlite();
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const tables = ["a", "b"];
    const database = kyselyAdapter({
      db: kysely,
      dialect: "postgres",
      schema: Object.fromEntries(tables.map((table) => [table, table])),
    }) as Adapter;
    await database.rawSql!.execute(`CREATE TABLE "a" (id text, "__ns" text, "bId" text, PRIMARY KEY ("__ns", id))`);
    await database.rawSql!.execute(
      `CREATE TABLE "b" (id text, "__ns" text, "aId" text, PRIMARY KEY ("__ns", id), ` +
        `FOREIGN KEY ("__ns", "aId") REFERENCES "a" ("__ns", id))`,
    );
    await database.rawSql!.execute(`ALTER TABLE "a" ADD FOREIGN KEY ("__ns", "bId") REFERENCES "b" ("__ns", id)`);
    const cyclicSchema = {
      resources: [
        { name: "a", version: 1, idPrefix: "a", fields: [{ name: "bId", type: "string", required: false }] },
        { name: "b", version: 1, idPrefix: "b", fields: [{ name: "aId", type: "string", required: false }] },
      ],
      relations: [
        { from: "a", to: "b", type: "many-one", relation: "b", fkField: "bId" },
        { from: "b", to: "a", type: "many-one", relation: "a", fkField: "aId" },
      ],
      relationIntegrity: "database",
    } as unknown as DatafnSchema;
    // One cleared reference breaks the cycle: a.bId, then b goes before a.
    expect(planResourceErase(cyclicSchema)).toEqual({ order: ["b", "a"], detach: [{ resource: "a", field: "bId" }], leavesFirst: [], cascades: [] });
    const server = await createDatafnServer<Ctx>({
      schema: cyclicSchema,
      database,
      allowUnknownResources: true,
      context: (request) => ({ actorId: request.headers.get("x-actor"), publicLink: null }),
      namespaceProvider: { getNamespace: (ctx) => `user:${ctx.actorId}`, getActorId: (ctx) => ctx.actorId ?? undefined },
    });
    try {
      for (const actor of ["alice", "bob"]) {
        for (const statement of [
          `INSERT INTO "a" (id, "__ns") VALUES ('a:1', 'user:${actor}')`,
          `INSERT INTO "b" (id, "__ns", "aId") VALUES ('b:1', 'user:${actor}', 'a:1')`,
          `UPDATE "a" SET "bId" = 'b:1' WHERE "__ns" = 'user:${actor}'`,
        ]) {
          await database.rawSql!.execute(statement);
        }
      }

      const result = await server.eraseNamespace(ALICE);

      expect(result.deleted).toMatchObject({ a: 1, b: 1 });
      expect(await countRows(database, tables, ALICE)).toBe(0);
      expect(await database.rawSql!.query(`SELECT id, "bId" FROM "a" WHERE "__ns" = ?`, [BOB])).toEqual([{ id: "a:1", bId: "b:1" }]);
      expect(await database.rawSql!.query(`SELECT id, "aId" FROM "b" WHERE "__ns" = ?`, [BOB])).toEqual([{ id: "b:1", aId: "a:1" }]);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("never runs the legacy predicate on the canonical grant table, and erases installed legacy tables the schema no longer names", async () => {
    const pg = new PGlite();
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const grants = "__datafn_permissions_global";
    const retired = "__datafn_permissions_retired";
    const database = kyselyAdapter({
      db: kysely,
      dialect: "postgres",
      schema: { global: "global", [grants]: grants },
    }) as Adapter;
    await database.rawSql!.execute(`CREATE TABLE "global" (id text, "__ns" text, title text, PRIMARY KEY ("__ns", id))`);
    // The canonical table has no userId column; a resource named global maps its legacy table name onto it.
    await database.rawSql!.execute(
      `CREATE TABLE "${grants}" (id text, "__ns" text, "resourceType" text, "resourceNs" text, "resourceId" text, ` +
        `"principalId" text, level text, PRIMARY KEY ("__ns", id))`,
    );
    // A legacy table of a resource the schema no longer declares, not mapped by the adapter.
    await database.rawSql!.execute(`CREATE TABLE "${retired}" (id text, "__ns" text, "userId" text, PRIMARY KEY ("__ns", id))`);
    const server = await createDatafnServer<Ctx>({
      schema: {
        resources: [{ name: "global", version: 1, idPrefix: "global", fields: [{ name: "title", type: "string", required: false }] }],
        relations: [],
      } as unknown as DatafnSchema,
      database,
      allowUnknownResources: true,
      context: (request) => ({ actorId: request.headers.get("x-actor"), publicLink: null }),
      namespaceProvider: { getNamespace: (ctx) => `user:${ctx.actorId}`, getActorId: (ctx) => ctx.actorId ?? undefined },
    });
    try {
      for (const statement of [
        `INSERT INTO "global" (id, "__ns", title) VALUES ('global:1', '${ALICE}', 'a'), ('global:1', '${BOB}', 'b')`,
        `INSERT INTO "${grants}" VALUES ('g-issued', '${ALICE}', 'global', '${ALICE}', 'global:1', '${BOB}', 'viewer'), ` +
          `('g-other', '${BOB}', 'global', '${BOB}', 'global:1', 'user:carol', 'viewer')`,
        `INSERT INTO "${retired}" VALUES ('issued', '${ALICE}', 'bob'), ('held', '${BOB}', 'alice'), ('other', '${BOB}', 'carol')`,
      ]) {
        await database.rawSql!.execute(statement);
      }

      const result = await server.eraseNamespace(ALICE);

      expect(await database.rawSql!.query(`SELECT id FROM "${grants}" ORDER BY id`)).toEqual([{ id: "g-other" }]);
      expect(await database.rawSql!.query(`SELECT id FROM "${retired}" ORDER BY id`)).toEqual([{ id: "other" }]);
      expect(result.deleted[retired]).toBe(2);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });
});

/** An in-memory SQLite database with enforced foreign keys, behind the Kysely adapter. */
function sqliteDatabase(tables: readonly string[]) {
  const sqlite = new BetterSqlite3(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: sqlite }) });
  const database = kyselyAdapter({
    db: kysely,
    dialect: "sqlite",
    schema: Object.fromEntries(tables.map((table) => [table, table])),
  }) as Adapter;
  return { sqlite, kysely, database };
}

function serverFor(schemaInput: DatafnSchema, database: Adapter, events: DataFnEvent[] = [], extra: { searchProvider?: SearchProvider } = {}) {
  return createDatafnServer<Ctx>({
    schema: schemaInput,
    database,
    ...extra,
    allowUnknownResources: true,
    observability: { events: (event) => { events.push(event as DataFnEvent); } },
    context: (request) => ({ actorId: request.headers.get("x-actor"), publicLink: null }),
    namespaceProvider: { getNamespace: (ctx) => `user:${ctx.actorId}`, getActorId: (ctx) => ctx.actorId ?? undefined },
  });
}

describe("DATA-98 eraseNamespace on SQLite with the foreign keys drizzle-codegen emits", { timeout: 60_000 }, () => {
  it("deletes self-references, application-only cycles and nullable required cycles in an order the keys accept, and a retry finds nothing", async () => {
    const tables = ["folder", "step", "a", "b", "c", "d"];
    const { sqlite, kysely, database } = sqliteDatabase(tables);
    const fk = (column: string, target: string, action = "") =>
      `FOREIGN KEY ("__ns", "${column}") REFERENCES "${target}" ("__ns", id)${action}`;
    for (const statement of [
      // An optional self-reference with ON DELETE RESTRICT, checked row by row.
      `CREATE TABLE folder (id text, "__ns" text, "parentId" text, PRIMARY KEY ("__ns", id), ${fk("parentId", "folder", " ON DELETE RESTRICT")})`,
      // A non-null self-reference: a root points at itself.
      `CREATE TABLE step (id text, "__ns" text, "prevId" text NOT NULL, PRIMARY KEY ("__ns", id), ${fk("prevId", "step", " ON DELETE RESTRICT")})`,
      // a.bId is application-only (no key); b.aId is a database key.
      `CREATE TABLE a (id text, "__ns" text, "bId" text NOT NULL, PRIMARY KEY ("__ns", id))`,
      `CREATE TABLE b (id text, "__ns" text, "aId" text NOT NULL, PRIMARY KEY ("__ns", id), ${fk("aId", "a")})`,
      // Required but nullable references in both directions, both keys.
      `CREATE TABLE c (id text, "__ns" text, "dId" text, PRIMARY KEY ("__ns", id))`,
      `CREATE TABLE d (id text, "__ns" text, "cId" text, PRIMARY KEY ("__ns", id), ${fk("cId", "c")})`,
    ]) sqlite.exec(statement);
    // SQLite adds a key only with the table; rebuild c with its key to d.
    sqlite.exec(`DROP TABLE c`);
    sqlite.pragma("foreign_keys = OFF");
    sqlite.exec(`CREATE TABLE c (id text, "__ns" text, "dId" text, PRIMARY KEY ("__ns", id), ${fk("dId", "d")})`);
    sqlite.pragma("foreign_keys = ON");
    const field = (name: string, required: boolean, nullable?: boolean) =>
      ({ name, type: "string", required, ...(nullable === undefined ? {} : { nullable }) });
    const keyedSchema = {
      resources: [
        { name: "folder", version: 1, idPrefix: "folder", fields: [field("parentId", false)] },
        { name: "step", version: 1, idPrefix: "step", fields: [field("prevId", true)] },
        { name: "a", version: 1, idPrefix: "a", fields: [field("bId", true)] },
        { name: "b", version: 1, idPrefix: "b", fields: [field("aId", true)] },
        { name: "c", version: 1, idPrefix: "c", fields: [field("dId", true, true)] },
        { name: "d", version: 1, idPrefix: "d", fields: [field("cId", true, true)] },
      ],
      relations: [
        { from: "folder", to: "folder", type: "many-one", relation: "parent", fkField: "parentId", onDelete: "restrict" },
        { from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" },
        { from: "a", to: "b", type: "many-one", relation: "b", fkField: "bId", integrity: "application" },
        { from: "b", to: "a", type: "many-one", relation: "a", fkField: "aId" },
        { from: "c", to: "d", type: "many-one", relation: "d", fkField: "dId" },
        { from: "d", to: "c", type: "many-one", relation: "c", fkField: "cId" },
      ],
      relationIntegrity: "database",
    } as unknown as DatafnSchema;
    const server = await serverFor(keyedSchema, database);
    try {
      for (const ns of [ALICE, BOB]) {
        for (const statement of [
          // Parents first, so a bulk delete in row order meets the parent first.
          `INSERT INTO folder VALUES ('folder:root', '${ns}', NULL), ('folder:child', '${ns}', 'folder:root')`,
          `INSERT INTO step VALUES ('step:1', '${ns}', 'step:1'), ('step:2', '${ns}', 'step:1'), ('step:3', '${ns}', 'step:2')`,
          `INSERT INTO a VALUES ('a:1', '${ns}', 'b:1')`,
          `INSERT INTO b VALUES ('b:1', '${ns}', 'a:1')`,
          `INSERT INTO c VALUES ('c:1', '${ns}', NULL)`,
          `INSERT INTO d VALUES ('d:1', '${ns}', 'c:1')`,
          `UPDATE c SET "dId" = 'd:1' WHERE "__ns" = '${ns}'`,
        ]) sqlite.exec(statement);
      }
      const rowsOf = (ns: string) => tables.flatMap((table) =>
        sqlite.prepare(`SELECT * FROM "${table}" WHERE "__ns" = ? ORDER BY id`).all(ns).map((row) => ({ table, row })));
      const bobBefore = rowsOf(BOB);

      const result = await server.eraseNamespace(ALICE);

      expect(result.deleted).toMatchObject({ folder: 2, step: 3, a: 1, b: 1, c: 1, d: 1 });
      expect(rowsOf(ALICE)).toEqual([]);
      expect(rowsOf(BOB)).toEqual(bobBefore);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
      // The plan: keys order the deletes; a.bId (no key) does not.
      expect(planResourceErase(keyedSchema)).toEqual({
        order: ["folder", "step", "b", "a", "d", "c"],
        detach: [{ resource: "folder", field: "parentId" }, { resource: "c", field: "dId" }],
        leavesFirst: [{ resource: "step", field: "prevId" }],
        cascades: [],
      });
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("deletes the rows of a non-null self-reference that reference each other in a cycle, and a retry finds nothing", async () => {
    const { sqlite, kysely, database } = sqliteDatabase(["step"]);
    sqlite.exec(`CREATE TABLE step (id text, "__ns" text, "prevId" text NOT NULL, PRIMARY KEY ("__ns", id), ` +
      `FOREIGN KEY ("__ns", "prevId") REFERENCES step ("__ns", id) ON DELETE RESTRICT)`);
    const server = await serverFor({
      resources: [{ name: "step", version: 1, idPrefix: "step", fields: [{ name: "prevId", type: "string", required: true }] }],
      relations: [{ from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" }],
      relationIntegrity: "database",
    } as unknown as DatafnSchema, database);
    try {
      for (const ns of [ALICE, BOB]) {
        // step:a -> step:b -> step:a (no leaf), and step:c -> step:a outside the cycle.
        sqlite.exec(`INSERT INTO step VALUES ('step:a', '${ns}', 'step:a'), ('step:b', '${ns}', 'step:a'), ('step:c', '${ns}', 'step:a')`);
        sqlite.exec(`UPDATE step SET "prevId" = 'step:b' WHERE id = 'step:a' AND "__ns" = '${ns}'`);
      }
      const rowsOf = (ns: string) => sqlite.prepare(`SELECT * FROM step WHERE "__ns" = ? ORDER BY id`).all(ns);
      const bobBefore = rowsOf(BOB);

      const result = await server.eraseNamespace(ALICE);

      expect(result.deleted.step).toBe(3);
      expect(rowsOf(ALICE)).toEqual([]);
      expect(rowsOf(BOB)).toEqual(bobBefore);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("deletes a unique non-null self-reference cycle without writing a duplicate value, on SQLite and PostgreSQL", async () => {
    const uniqueSchema = {
      resources: [{ name: "step", version: 1, idPrefix: "step", fields: [{ name: "prevId", type: "string", required: true, unique: true }] }],
      relations: [{ from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId" }],
      relationIntegrity: "database",
    } as unknown as DatafnSchema;
    // step:a <-> step:b and step:c <-> step:d, every id held once; the key is
    // checked at the end of the statement, so one insert writes both cycles.
    const seeds = (ns: string) => [
      `INSERT INTO step (id, "__ns", "prevId") VALUES ('step:a', '${ns}', 'step:b'), ('step:b', '${ns}', 'step:a'), ` +
        `('step:c', '${ns}', 'step:d'), ('step:d', '${ns}', 'step:c')`,
    ];
    const table = `CREATE TABLE step (id text, "__ns" text, "prevId" text NOT NULL, PRIMARY KEY ("__ns", id), ` +
      `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES step ("__ns", id))`;

    const { sqlite, kysely, database } = sqliteDatabase(["step"]);
    sqlite.exec(table);
    const sqliteServer = await serverFor(uniqueSchema, database);
    try {
      for (const ns of [ALICE, BOB]) for (const statement of seeds(ns)) sqlite.exec(statement);
      const rowsOf = (ns: string) => sqlite.prepare(`SELECT * FROM step WHERE "__ns" = ? ORDER BY id`).all(ns);
      const bobBefore = rowsOf(BOB);
      expect((await sqliteServer.eraseNamespace(ALICE)).deleted.step).toBe(4);
      expect(rowsOf(ALICE)).toEqual([]);
      expect(rowsOf(BOB)).toEqual(bobBefore);
      expect((await sqliteServer.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await sqliteServer.close();
      await kysely.destroy();
    }

    const pg = new PGlite();
    const pgKysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const pgDatabase = kyselyAdapter({ db: pgKysely, dialect: "postgres", schema: { step: "step" } }) as Adapter;
    await pgDatabase.rawSql!.execute(table);
    const pgServer = await serverFor(uniqueSchema, pgDatabase);
    try {
      for (const ns of [ALICE, BOB]) for (const statement of seeds(ns)) await pgDatabase.rawSql!.execute(statement);
      const rowsOf = (ns: string) => pgDatabase.rawSql!.query(`SELECT id, "prevId" FROM step WHERE "__ns" = ? ORDER BY id`, [ns]);
      const bobBefore = await rowsOf(BOB);
      expect((await pgServer.eraseNamespace(ALICE)).deleted.step).toBe(4);
      expect(await rowsOf(ALICE)).toEqual([]);
      expect(await rowsOf(BOB)).toEqual(bobBefore);
      expect((await pgServer.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await pgServer.close();
      await pgKysely.destroy();
    }
  });

  it.each(["RESTRICT", "NO ACTION"] as const)("erases or preserves a mixed self-reference cycle with %s on SQLite, and deletes it on PostgreSQL", async (action) => {
    const restrict = action === "RESTRICT";
    const { schema: cycleSchema, table, seed } = mixedSelfReferenceCycle(action);

    const { sqlite, kysely, database } = sqliteDatabase(["step"]);
    sqlite.exec(table);
    const sqliteServer = await serverFor(cycleSchema, database);
    try {
      for (const ns of [ALICE, BOB]) sqlite.exec(seed(ns, 2));
      const rows = () => sqlite.prepare<[], Row>(`SELECT * FROM step ORDER BY "__ns", id`).all();
      const before = rows();
      expect(before).toHaveLength(4);
      if (restrict) {
        for (let call = 0; call < 2; call++) {
          await expect(sqliteServer.eraseNamespace(ALICE))
            .rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED", message: expect.stringContaining("step") });
          expect(rows()).toEqual(before);
        }
        sqlite.prepare(`UPDATE step SET "prevId" = NULL, "backupId" = id WHERE "__ns" = ?`).run(ALICE);
      }
      expect((await sqliteServer.eraseNamespace(ALICE)).deleted.step).toBe(2);
      expect(rows()).toEqual(before.filter((row) => row.__ns === BOB));
    } finally {
      await sqliteServer.close();
      await kysely.destroy();
    }

    const pg = new PGlite();
    const pgKysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const pgDatabase = kyselyAdapter({ db: pgKysely, dialect: "postgres", schema: { step: "step" } }) as Adapter;
    await pgDatabase.rawSql!.execute(table);
    const pgServer = await serverFor(cycleSchema, pgDatabase);
    try {
      for (const ns of [ALICE, BOB]) await pgDatabase.rawSql!.execute(seed(ns, 2));
      const rowsOf = (ns: string) => pgDatabase.rawSql!.query(`SELECT * FROM step WHERE "__ns" = ? ORDER BY id`, [ns]);
      const bobBefore = await rowsOf(BOB);
      expect((await pgServer.eraseNamespace(ALICE)).deleted.step).toBe(2);
      expect(await rowsOf(ALICE)).toEqual([]);
      expect(await rowsOf(BOB)).toEqual(bobBefore);
    } finally {
      await pgServer.close();
      await pgKysely.destroy();
    }
  });

  it("refuses a RESTRICT unique cycle with a cascading second self-reference, and leaves a table the adapter does not map alone", async () => {
    const cycleSchema = (onDelete?: string) => ({
      resources: [{ name: "step", version: 1, idPrefix: "step", fields: [
        { name: "prevId", type: "string", required: true, unique: true },
        { name: "backupId", type: "string" },
      ] }],
      relations: [
        { from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete },
        { from: "step", to: "step", type: "many-one", relation: "backup", fkField: "backupId", onDelete: "cascade" },
      ],
      relationIntegrity: "database",
    }) as unknown as DatafnSchema;
    const table = (name: string, onDelete: string) => `CREATE TABLE ${name} (id text, "__ns" text, "prevId" text NOT NULL, "backupId" text, ` +
      `PRIMARY KEY ("__ns", id), UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES ${name} ("__ns", id)${onDelete}, ` +
      `FOREIGN KEY ("__ns", "backupId") REFERENCES ${name} ("__ns", id) ON DELETE CASCADE)`;
    const seed = (name: string, ns: string) =>
      `INSERT INTO ${name} VALUES ('step:a', '${ns}', 'step:b', 'step:b'), ('step:b', '${ns}', 'step:a', NULL)`;

    const restrict = sqliteDatabase(["step"]);
    restrict.sqlite.exec(table("step", " ON DELETE RESTRICT"));
    for (const ns of [ALICE, BOB]) restrict.sqlite.exec(seed("step", ns));
    const restrictServer = await serverFor(cycleSchema("restrict"), restrict.database);
    try {
      await expect(restrictServer.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
      expect(restrict.sqlite.prepare(`SELECT "__ns", id, "prevId" FROM step ORDER BY "__ns", id`).all()).toEqual([ALICE, BOB].flatMap((ns) => [
        { __ns: ns, id: "step:a", prevId: "step:b" }, { __ns: ns, id: "step:b", prevId: "step:a" },
      ]));
    } finally {
      await restrictServer.close();
      await restrict.kysely.destroy();
    }

    // The model maps to steps_live; a host table named step holds the same rows.
    const sqlite = new BetterSqlite3(":memory:");
    sqlite.pragma("foreign_keys = ON");
    const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: sqlite }) });
    for (const name of ["steps_live", "step"]) {
      sqlite.exec(table(name, ""));
      for (const ns of [ALICE, BOB]) sqlite.exec(seed(name, ns));
    }
    const hostBefore = sqlite.prepare("SELECT * FROM step ORDER BY \"__ns\", id").all();
    const mapped = await serverFor(cycleSchema(), kyselyAdapter({ db: kysely, dialect: "sqlite", schema: { step: "steps_live" } }) as Adapter);
    try {
      expect((await mapped.eraseNamespace(ALICE)).deleted.step).toBe(2);
      expect(sqlite.prepare(`SELECT count(*) AS n FROM steps_live WHERE "__ns" = ?`).get(ALICE)).toEqual({ n: 0 });
      expect(sqlite.prepare("SELECT * FROM step ORDER BY \"__ns\", id").all()).toEqual(hostBefore);
    } finally {
      await mapped.close();
      await kysely.destroy();
    }
  });

  describe("SQLite RESTRICT unique cycle refusal", () => {
    const cycleSchema = {
      resources: [{ name: "step", version: 1, idPrefix: "step", fields: [{ name: "prevId", type: "string", required: true, unique: true }] }],
      relations: [{ from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" }],
      relationIntegrity: "database",
    } as unknown as DatafnSchema;
    const table = (name: string) => `CREATE TABLE ${name} (id text, "__ns" text, "prevId" text NOT NULL, PRIMARY KEY ("__ns", id), ` +
      `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES ${name} ("__ns", id) ON DELETE RESTRICT)`;
    const seed = (name: string, ns: string) => `INSERT INTO ${name} VALUES ('step:a', '${ns}', 'step:b'), ('step:b', '${ns}', 'step:a')`;

    it("refuses, and leaves both tables as they were, when the adapter maps the model to another table than the one named after it", async () => {
      const sqlite = new BetterSqlite3(":memory:");
      sqlite.pragma("foreign_keys = ON");
      const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: sqlite }) });
      for (const name of ["steps_live", "step"]) {
        sqlite.exec(table(name));
        for (const ns of [ALICE, BOB]) sqlite.exec(seed(name, ns));
      }
      const rows = (name: string) => sqlite.prepare(`SELECT * FROM ${name} ORDER BY "__ns", id`).all();
      const before = { live: rows("steps_live"), host: rows("step") };
      const server = await serverFor(cycleSchema, kyselyAdapter({ db: kysely, dialect: "sqlite", schema: { step: "steps_live" } }) as Adapter);
      try {
        await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
        expect(rows("step")).toEqual(before.host);
        expect(rows("steps_live")).toEqual(before.live);
      } finally {
        await server.close();
        await kysely.destroy();
      }
    });

    it("refuses when the mapped table keeps the ids in a unique key behind a surrogate primary key", async () => {
      const sqlite = new BetterSqlite3(":memory:");
      sqlite.pragma("foreign_keys = ON");
      const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: sqlite }) });
      for (const name of ["steps_live", "step"]) {
        sqlite.exec(`CREATE TABLE ${name} (pk integer PRIMARY KEY, id text, "__ns" text, "prevId" text NOT NULL, UNIQUE ("__ns", id), ` +
          `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES ${name} ("__ns", id) ON DELETE RESTRICT)`);
        for (const ns of [ALICE, BOB]) sqlite.exec(`INSERT INTO ${name} (id, "__ns", "prevId") VALUES ('step:a', '${ns}', 'step:b'), ('step:b', '${ns}', 'step:a')`);
      }
      const hostBefore = sqlite.prepare(`SELECT * FROM step ORDER BY pk`).all();
      const server = await serverFor(cycleSchema, kyselyAdapter({ db: kysely, dialect: "sqlite", schema: { step: "steps_live" } }) as Adapter);
      try {
        await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
        expect(sqlite.prepare(`SELECT * FROM step ORDER BY pk`).all()).toEqual(hostBefore);
      } finally {
        await server.close();
        await kysely.destroy();
      }
    });

    it.each(["RESTRICT", "NO ACTION"] as const)("with a nullable second self-reference (%s): refuses before detaching any row, or erases", async (action) => {
      const nullableSchema = {
        resources: [{ name: "step", version: 1, idPrefix: "step", fields: [
          { name: "prevId", type: "string", required: true, unique: true },
          { name: "backupId", type: "string" },
        ] }],
        relations: [
          { from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: action === "RESTRICT" ? "restrict" : undefined },
          { from: "step", to: "step", type: "many-one", relation: "backup", fkField: "backupId", onDelete: action === "RESTRICT" ? "restrict" : undefined },
        ],
        relationIntegrity: "database",
      } as unknown as DatafnSchema;
      const { sqlite, kysely, database } = sqliteDatabase(["step"]);
      // The host can null the unique key to break the cycle. DataFn requires it for ordinary writes.
      sqlite.exec(`CREATE TABLE step (id text, "__ns" text, "prevId" text, "backupId" text, PRIMARY KEY ("__ns", id), ` +
        `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES step ("__ns", id) ON DELETE ${action}, ` +
        `FOREIGN KEY ("__ns", "backupId") REFERENCES step ("__ns", id) ON DELETE ${action})`);
      for (const ns of [ALICE, BOB]) {
        sqlite.exec(`INSERT INTO step VALUES ('step:a', '${ns}', 'step:b', 'step:b'), ('step:b', '${ns}', 'step:a', 'step:a')`);
      }
      const rows = (ns: string) => sqlite.prepare(`SELECT * FROM step WHERE "__ns" = ? ORDER BY id`).all(ns);
      const before = { alice: rows(ALICE), bob: rows(BOB) };
      const server = await serverFor(nullableSchema, database);
      try {
        if (action === "RESTRICT") {
          for (let attempt = 0; attempt < 2; attempt++) {
            await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
            expect(rows(ALICE)).toEqual(before.alice);
          }
          // Once the host breaks the cycle, a retry completes.
          sqlite.prepare(`UPDATE step SET "prevId" = NULL WHERE "__ns" = ? AND id = 'step:a'`).run(ALICE);
        }
        await server.eraseNamespace(ALICE);
        expect(rows(ALICE)).toEqual([]);
        expect(rows(BOB)).toEqual(before.bob);
      } finally {
        await server.close();
        await kysely.destroy();
      }
    });

    it("erases a NO ACTION unique cycle whose RESTRICT second key points each row at itself", async () => {
      const selfSchema = {
        resources: [{ name: "step", version: 1, idPrefix: "step", fields: [
          { name: "prevId", type: "string", required: true, unique: true },
          { name: "ownerId", type: "string", required: true },
        ] }],
        relations: [
          { from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId" },
          { from: "step", to: "step", type: "many-one", relation: "owner", fkField: "ownerId", onDelete: "restrict" },
        ],
        relationIntegrity: "database",
      } as unknown as DatafnSchema;
      const { sqlite, kysely, database } = sqliteDatabase(["step"]);
      sqlite.exec(`CREATE TABLE step (id text, "__ns" text, "prevId" text NOT NULL, "ownerId" text NOT NULL, PRIMARY KEY ("__ns", id), ` +
        `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES step ("__ns", id) ON DELETE NO ACTION, ` +
        `FOREIGN KEY ("__ns", "ownerId") REFERENCES step ("__ns", id) ON DELETE RESTRICT)`);
      for (const ns of [ALICE, BOB]) {
        sqlite.exec(`INSERT INTO step VALUES ('step:a', '${ns}', 'step:b', 'step:a'), ('step:b', '${ns}', 'step:a', 'step:b')`);
      }
      const rows = (ns: string) => sqlite.prepare(`SELECT * FROM step WHERE "__ns" = ? ORDER BY id`).all(ns);
      const bob = rows(BOB);
      const server = await serverFor(selfSchema, database);
      try {
        await server.eraseNamespace(ALICE);
        expect(rows(ALICE)).toEqual([]);
        expect(rows(BOB)).toEqual(bob);
      } finally {
        await server.close();
        await kysely.destroy();
      }
    });

    it("refuses a retry in as many statements whatever the number of other tables, and renames nothing", async () => {
      const retryStatements = async (otherTables: number) => {
        const { sqlite, kysely, database } = sqliteDatabase(["step"]);
        sqlite.exec(table("step"));
        for (let index = 0; index < otherTables; index++) sqlite.exec(`CREATE TABLE host_${index} (id text PRIMARY KEY, "stepId" text)`);
        for (const ns of [ALICE, BOB]) sqlite.exec(seed("step", ns));
        const before = sqlite.prepare(`SELECT * FROM step ORDER BY "__ns", id`).all();
        const server = await serverFor(cycleSchema, database);
        try {
          await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
          const prepare = sqlite.prepare.bind(sqlite);
          let statements = 0;
          sqlite.prepare = ((source: string) => {
            statements++;
            return prepare(source);
          }) as typeof sqlite.prepare;
          await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
          sqlite.prepare = prepare;
          expect(sqlite.prepare(`SELECT * FROM step ORDER BY "__ns", id`).all()).toEqual(before);
          return statements;
        } finally {
          await server.close();
          await kysely.destroy();
        }
      };
      expect(await retryStatements(20)).toBe(await retryStatements(0));
      const source = readFileSync(new URL("../src/namespace-erase.ts", import.meta.url), "utf8");
      const deleteCycle = source.slice(source.indexOf("const deleteCycle"), source.indexOf("// More of them than a statement binds"));
      expect(deleteCycle).not.toMatch(/UPDATE |sqlite_master|PRAGMA/);
    });

    it("refuses a cycle another table references under the parent key's collation", async () => {
      const { sqlite, kysely, database } = sqliteDatabase(["step"]);
      sqlite.exec(table("step").replace("(id text,", "(id text COLLATE NOCASE,"));
      sqlite.exec(`CREATE TABLE audit (id text PRIMARY KEY, "__ns" text, "stepId" text COLLATE BINARY, ` +
        `FOREIGN KEY ("__ns", "stepId") REFERENCES step ("__ns", id) ON UPDATE CASCADE ON DELETE CASCADE)`);
      for (const ns of [ALICE, BOB]) sqlite.exec(seed("step", ns));
      sqlite.exec(`INSERT INTO audit VALUES ('audit:1', '${ALICE}', 'STEP:A')`);
      const server = await serverFor(cycleSchema, database);
      try {
        await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
        expect(sqlite.prepare(`SELECT "stepId" FROM audit`).all()).toEqual([{ stepId: "STEP:A" }]);
      } finally {
        await server.close();
        await kysely.destroy();
      }
    });

    it("refuses, without renaming, a cycle whose rows another table still references", async () => {
      const { sqlite, kysely, database } = sqliteDatabase(["step"]);
      sqlite.exec(table("step"));
      sqlite.exec(`CREATE TABLE audit (id text PRIMARY KEY, "__ns" text, "stepId" text, ` +
        // Named in another case, by its primary key (no parent columns): SQLite resolves both.
        `FOREIGN KEY ("__ns", "stepId") REFERENCES STEP ON UPDATE CASCADE ON DELETE RESTRICT)`);
      for (const ns of [ALICE, BOB]) sqlite.exec(seed("step", ns));
      sqlite.exec(`INSERT INTO audit VALUES ('audit:1', '${ALICE}', 'step:a')`);
      const server = await serverFor(cycleSchema, database);
      try {
        await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
        expect(sqlite.prepare(`SELECT id, "prevId" FROM step WHERE "__ns" = ? ORDER BY id`).all(ALICE))
          .toEqual([{ id: "step:a", prevId: "step:b" }, { id: "step:b", prevId: "step:a" }]);
        expect(sqlite.prepare(`SELECT "stepId" FROM audit`).all()).toEqual([{ stepId: "step:a" }]);
      } finally {
        await server.close();
        await kysely.destroy();
      }
    });
  });

  it("de-indexes a row a database cascade deletes after a write indexed it again", async () => {
    const documents = new Set<string>();
    const reindexed = new Set<string>();
    const updateIndices = vi.fn<SearchProvider["updateIndices"]>(async ({ resource, records, operation }) => {
      for (const record of records as Array<{ id: string; __ns: string }>) {
        const key = `${record.__ns}|${resource}|${record.id}`;
        if (operation !== "delete") documents.add(key);
        else {
          documents.delete(key);
          // A write between the tombstone pass and the deletes indexes each row again.
          if (record.__ns === ALICE && !reindexed.has(key)) {
            reindexed.add(key);
            documents.add(key);
          }
        }
      }
    });
    const { sqlite, kysely, database } = sqliteDatabase(["a", "b"]);
    const fk = (column: string, target: string) => `FOREIGN KEY ("__ns", "${column}") REFERENCES ${target} ("__ns", id) ON DELETE CASCADE`;
    sqlite.exec(`CREATE TABLE a (id text, "__ns" text, "bId" text, PRIMARY KEY ("__ns", id), ${fk("bId", "b")})`);
    sqlite.exec(`CREATE TABLE b (id text, "__ns" text, "aId" text, PRIMARY KEY ("__ns", id), ${fk("aId", "a")})`);
    for (const ns of [ALICE, BOB]) {
      sqlite.exec(`INSERT INTO a VALUES ('a:1', '${ns}', NULL)`);
      sqlite.exec(`INSERT INTO b VALUES ('b:1', '${ns}', 'a:1')`);
      sqlite.exec(`UPDATE a SET "bId" = 'b:1' WHERE "__ns" = '${ns}'`);
      for (const key of [`${ns}|a|a:1`, `${ns}|b|b:1`]) documents.add(key);
    }
    // a:1 and b:1 reference each other with cascading keys: the first delete takes the other row with it.
    const server = await serverFor({
      resources: [
        { name: "a", version: 1, idPrefix: "a", fields: [{ name: "bId", type: "string" }] },
        { name: "b", version: 1, idPrefix: "b", fields: [{ name: "aId", type: "string" }] },
      ],
      relations: [
        { from: "a", to: "b", type: "many-one", relation: "b", fkField: "bId", onDelete: "cascade" },
        { from: "b", to: "a", type: "many-one", relation: "a", fkField: "aId", onDelete: "cascade" },
      ],
      relationIntegrity: "database",
    } as unknown as DatafnSchema, database, [], { searchProvider: { name: "test-search", search: async () => [], updateIndices } as unknown as SearchProvider });
    try {
      await server.eraseNamespace(ALICE);

      expect(reindexed.size).toBe(2);
      expect([...documents].sort()).toEqual([`${BOB}|a|a:1`, `${BOB}|b|b:1`]);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("deletes the revisions of a unique self-reference cycle too large for one statement", async () => {
    const uniqueSchema = {
      resources: [{ name: "step", version: 1, idPrefix: "step", fields: [{ name: "prevId", type: "string", required: true, unique: true }] }],
      relations: [{ from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId" }],
      relationIntegrity: "database",
    } as unknown as DatafnSchema;
    const { sqlite, kysely, database } = sqliteDatabase(["step"]);
    sqlite.exec(`CREATE TABLE step (id text, "__ns" text, "prevId" text NOT NULL, PRIMARY KEY ("__ns", id), ` +
      `UNIQUE ("__ns", "prevId"), FOREIGN KEY ("__ns", "prevId") REFERENCES step ("__ns", id))`);
    const server = await serverFor(uniqueSchema, database);
    try {
      // One ring of 100 rows (more than one statement binds), each with a live revision.
      const size = 100;
      await ensureInternalTable(database, "__datafn_revisions");
      for (const ns of [ALICE, BOB]) {
        const ids = Array.from({ length: size }, (_, index) => `step:${index}`);
        sqlite.exec(`INSERT INTO step (id, "__ns", "prevId") VALUES ` +
          ids.map((id, index) => `('${id}', '${ns}', 'step:${(index + 1) % size}')`).join(", "));
        for (const id of ids) {
          await database.internal.create("__datafn_revisions", {
            id: `${ns}|${id}`, namespace: ns, resource: "step", record_id: id, rev: 1, deleted: 0, updated_at: "1",
          });
        }
      }
      const revisionsOf = (ns: string) =>
        sqlite.prepare(`SELECT COUNT(*) AS n FROM "__datafn_revisions" WHERE namespace = ?`).get(ns) as { n: number };

      const result = await server.eraseNamespace(ALICE);

      expect(result.deleted.step).toBe(size);
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM step WHERE "__ns" = ?`).get(ALICE)).toEqual({ n: 0 });
      expect(revisionsOf(ALICE)).toEqual({ n: 0 });
      expect(revisionsOf(BOB)).toEqual({ n: size });
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM step WHERE "__ns" = ?`).get(BOB)).toEqual({ n: size });
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("deletes the revisions of rows a cascading self-reference removed with their parent, and of a retired resource", async () => {
    const cascadeSchema = {
      resources: [{ name: "node", version: 1, idPrefix: "node", fields: [{ name: "parentId", type: "string", required: false }] }],
      relations: [{ from: "node", to: "node", type: "many-one", relation: "parent", fkField: "parentId", onDelete: "cascade" }],
      relationIntegrity: "database",
    } as unknown as DatafnSchema;
    const { sqlite, kysely, database } = sqliteDatabase(["node"]);
    sqlite.exec(`CREATE TABLE node (id text, "__ns" text, "parentId" text, PRIMARY KEY ("__ns", id), ` +
      `FOREIGN KEY ("__ns", "parentId") REFERENCES node ("__ns", id) ON DELETE CASCADE)`);
    const server = await serverFor(cascadeSchema, database);
    try {
      // The root sorts first, so the first chunk's delete cascades to children of later pages.
      const children = Array.from({ length: 599 }, (_, index) => `node:c${String(index).padStart(3, "0")}`);
      await ensureInternalTable(database, "__datafn_revisions");
      for (const ns of [ALICE, BOB]) {
        sqlite.exec(`INSERT INTO node (id, "__ns", "parentId") VALUES ('node:a', '${ns}', NULL), ` +
          children.map((id) => `('${id}', '${ns}', 'node:a')`).join(", "));
        for (const [resource, id] of [["retired", "retired:a"], ...["node:a", ...children].map((id) => ["node", id])]) {
          await database.internal.create("__datafn_revisions", {
            id: `${ns}|${id}`, namespace: ns, resource, record_id: id, rev: 1, deleted: 0, updated_at: "1",
          });
        }
      }
      const count = (sql: string, ns: string) => (sqlite.prepare(sql).get(ns) as { n: number }).n;
      const revisionsOf = (ns: string) => count(`SELECT COUNT(*) AS n FROM "__datafn_revisions" WHERE namespace = ?`, ns);

      await server.eraseNamespace(ALICE);

      expect(count(`SELECT COUNT(*) AS n FROM node WHERE "__ns" = ?`, ALICE)).toBe(0);
      expect(revisionsOf(ALICE)).toBe(0);
      expect(revisionsOf(BOB)).toBe(601);
      expect(count(`SELECT COUNT(*) AS n FROM node WHERE "__ns" = ?`, BOB)).toBe(600);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("strips retained delete payloads change by change when the schema has more join keys than one statement binds", async () => {
    const relations = Array.from({ length: 100 }, (_, index) =>
      ({ from: "a", to: "b", type: "many-many", relation: `r${index}`, inverse: `i${index}` }));
    const joinSchema = {
      resources: ["a", "b"].map((name) => ({ name, version: 1, idPrefix: name, fields: [{ name: "title", type: "string", required: false }] })),
      relations,
    } as unknown as DatafnSchema;
    const joinKeys = [...resolveJoinStoreResources(relations as never).keys()];
    expect(joinKeys.length).toBeGreaterThan(90);
    const memory = memoryAdapter();
    await memory.initialize();
    const server = await serverFor(joinSchema, memory);
    try {
      await ensureInternalTable(memory, "__datafn_changes");
      const change = (id: string, resource: string, record: unknown) => memory.internal.create("__datafn_changes", {
        id, namespace: ALICE, server_seq: 1, resource, record_id: id, op: "delete", record: JSON.stringify(record), created_at: "2026-12-01T00:00:00.000Z",
      });
      await change("join-1", joinKeys[joinKeys.length - 1], { from: "a:1", to: "b:1", extra: "x" });
      await change("rec-1", "a", { id: "a:1", title: "last state" });

      await server.eraseNamespace(ALICE);

      const kept = await memory.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]);
      const records = Object.fromEntries(kept.map((row) => [row.id, row.record]));
      expect(records["join-1"]).toBe(JSON.stringify({ from: "a:1", to: "b:1" }));
      expect(records["rec-1"] ?? null).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("finishes a 6,000-row resource and a join table under a query budget that resets to the same limit on every attempt", async () => {
    const joinSchema = {
      resources: ["a", "b"].map((name) => ({ name, version: 1, idPrefix: name, fields: [{ name: "title", type: "string", required: false }] })),
      relations: [{ from: "a", to: "b", type: "many-many", relation: "links", inverse: "linkedBy" }],
    } as unknown as DatafnSchema;
    // Every adapter call is a query; an attempt fails at the 100th, as a Workers invocation does
    // at its limit. About 60 go to the fixed steps of every attempt (grants, plan, state, fence).
    const inner = memoryAdapter();
    await inner.initialize();
    let used = 0;
    const counted = <T extends object>(target: T, internal?: object): T => new Proxy(target, {
      get(on, property, receiver) {
        if (property === "internal" && internal) return internal;
        const value = Reflect.get(on, property, receiver);
        if (typeof value !== "function" || property === "initialize" || property === "close") return value;
        return (...args: unknown[]) => {
          if (++used > 100) throw new Error("too many queries");
          return (value as (...rest: unknown[]) => unknown).apply(on, args);
        };
      },
    });
    const server = await serverFor(joinSchema, counted(inner, counted(inner.internal)));
    try {
      const table = getRelationJoinTableName(joinSchema.relations![0]!, "a");
      for (let index = 0; index < 6000; index += 1) {
        await inner.create({ model: "a", data: { id: `a:${String(index).padStart(4, "0")}`, __ns: ALICE, title: "t" } });
      }
      for (let index = 0; index < 1000; index += 1) {
        await inner.create({ model: table, data: { from: `a:${String(index).padStart(4, "0")}`, to: `b:${index % 7}`, __ns: ALICE } });
      }

      // A query can run out inside the sequence allocator, which reports its own error.
      let attempts = 1;
      for (; attempts <= 40; attempts += 1) {
        used = 0;
        if (await server.eraseNamespace(ALICE).then(() => true, () => false)) break;
      }

      expect(attempts).toBeLessThanOrEqual(35);
      expect(await inner.findMany({ model: "a", where: [], namespace: ALICE })).toEqual([]);
      expect(await inner.findMany({ model: table, where: [], namespace: ALICE })).toEqual([]);
      const deletes = await inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]);
      expect(new Set(deletes.map((change) => `${change.resource}/${change.record_id}`)).size).toBe(7000);
    } finally {
      await server.close();
    }
  });

  it("tombstones join rows on retry only where an earlier attempt did not, under a fixed change-write budget", async () => {
    const joinSchema = {
      resources: ["a", "b"].map((name) => ({ name, version: 1, idPrefix: name, fields: [{ name: "title", type: "string", required: false }] })),
      relations: [{ from: "a", to: "b", type: "many-many", relation: "links", inverse: "linkedBy" }],
    } as unknown as DatafnSchema;
    const { inner, database, reset } = changeWriteBudget(600);
    await inner.initialize();
    const server = await serverFor(joinSchema, database);
    try {
      const table = getRelationJoinTableName(joinSchema.relations![0]!, "a");
      for (let index = 0; index < 620; index += 1) {
        await inner.create({ model: table, data: { from: `a:${index}`, to: "b:1", __ns: ALICE } });
      }

      expect(await attemptsUntilErased(() => server.eraseNamespace(ALICE), reset)).toBe(2);

      expect(await inner.findMany({ model: table, where: [], namespace: ALICE })).toEqual([]);
      const deletes = await inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]);
      expect(deletes).toHaveLength(620);
      expect(new Set(deletes.map((change) => change.record_id)).size).toBe(620);
    } finally {
      await server.close();
    }
  });

  it("tombstones on retry a join edge whose id equals that of an edge an earlier attempt tombstoned", async () => {
    const joinSchema = {
      resources: ["a", "b"].map((name) => ({ name, version: 1, idPrefix: name, fields: [{ name: "title", type: "string", required: false }] })),
      relations: [{ from: "a", to: "b", type: "many-many", relation: "links", inverse: "linkedBy" }],
    } as unknown as DatafnSchema;
    const table = getRelationJoinTableName(joinSchema.relations![0]!, "a");
    const inner = memoryAdapter();
    await inner.initialize();
    let failJoinDeletes = 2;
    const database = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "deleteMany") return Reflect.get(target, property, receiver);
        return async (params: Parameters<Adapter["deleteMany"]>[0]) => {
          if (failJoinDeletes > 0 && params.model === table) {
            failJoinDeletes -= 1;
            throw new Error("connection lost");
          }
          return target.deleteMany(params);
        };
      },
    }) as Adapter;
    const server = await serverFor(joinSchema, database);
    try {
      // Both edges have the change id `a:1:b:2:b:3`.
      await inner.create({ model: table, data: { from: "a:1", to: "b:2:b:3", __ns: ALICE } });
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      await inner.create({ model: table, data: { from: "a:1:b:2", to: "b:3", __ns: ALICE } });
      await inner.internal.create("__datafn_changes", {
        id: "relate", namespace: ALICE, server_seq: 999_999, resource: getJoinStoreKey("a", "links", "b"), record_id: "a:1:b:2:b:3", op: "upsert", record: JSON.stringify({ from: "a:1:b:2", to: "b:3" }), created_at: "2026-12-01T00:00:00.000Z",
      });
      // A payload-free delete with that id (a detach) proves neither edge gone.
      await inner.internal.create("__datafn_changes", {
        id: "detach", namespace: ALICE, server_seq: 1_000_000, resource: getJoinStoreKey("a", "links", "b"), record_id: "a:1:b:2:b:3", op: "delete", record: null, created_at: "2026-12-01T00:00:00.000Z",
      });
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");

      // Each edge's own delete counts once written: the last attempt writes none.
      const retry = await server.eraseNamespace(ALICE);

      expect(retry.tombstones).toBe(0);
      const edges = (await inner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]))
        .map((change) => change.record).filter((record) => record != null).sort();
      expect(edges).toEqual([JSON.stringify({ from: "a:1", to: "b:2:b:3" }), JSON.stringify({ from: "a:1:b:2", to: "b:3" })]);
    } finally {
      await server.close();
    }
  });

  it("resumes the payload scrub of a schema with more join keys than one statement binds from where it stopped, tied sequences included", async () => {
    const relations = Array.from({ length: 100 }, (_, index) =>
      ({ from: "a", to: "b", type: "many-many", relation: `r${index}`, inverse: `i${index}` }));
    const joinSchema = {
      resources: ["a", "b"].map((name) => ({ name, version: 1, idPrefix: name, fields: [{ name: "title", type: "string", required: false }] })),
      relations,
    } as unknown as DatafnSchema;
    const memory = memoryAdapter();
    await memory.initialize();
    let failScrub = 3;
    const reads: Array<unknown> = [];
    const internal = new Proxy(memory.internal, {
      get(target, property, receiver) {
        if (property === "update") {
          return async (table: string, where: Array<{ field: string; op: string }>, data: Record<string, unknown>) => {
            if (table === "__datafn_changes" && where.some((clause) => clause.field === "id" && clause.op === "in") && --failScrub === 0) {
              throw new Error("connection lost");
            }
            return target.update(table, where as never, data);
          };
        }
        if (property === "findMany") {
          return async (table: string, where: Array<{ field: string; value: unknown }>, opts?: object) => {
            if (table === "__datafn_changes" && where.some((clause) => clause.field === "op" && (clause as { op?: string }).op === "eq")) {
              reads.push(where.find((clause) => clause.field === "server_seq" && (clause as { op?: string }).op === "gt")?.value);
            }
            return target.findMany(table, where as never, opts as never);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const database = new Proxy(memory, {
      get: (target, property, receiver) => (property === "internal" ? internal : Reflect.get(target, property, receiver)),
    }) as Adapter;
    const server = await serverFor(joinSchema, database);
    try {
      await ensureInternalTable(memory, "__datafn_changes");
      // 25 changes share sequence 1 (more than a page), then 2..26.
      for (let index = 1; index <= 50; index += 1) {
        const seq = Math.max(1, index - 24);
        await memory.internal.create("__datafn_changes", {
          id: `rec-${String(index).padStart(2, "0")}`, namespace: ALICE, server_seq: seq, resource: "a", record_id: `a:${index}`, op: "delete",
          record: JSON.stringify({ id: `a:${index}`, title: "last state" }), created_at: "2026-12-01T00:00:00.000Z",
        });
      }
      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("connection lost");
      reads.length = 0;

      await server.eraseNamespace(ALICE);

      // The retry starts after the tie the first call finished.
      expect(reads[0]).toBe(1);
      const kept = await memory.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: ALICE }]);
      expect(kept).toHaveLength(50);
      expect(kept.every((change) => change.record == null)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("erases the legacy grant table of a resource whose name is not an SQL identifier, on the memory adapter and SQLite", async () => {
    const resource = "client-notes";
    const legacy = `__datafn_permissions_${resource}`;
    const hyphenSchema = {
      resources: [{ name: resource, version: 1, idPrefix: "cn", fields: [{ name: "title", type: "string", required: false }] }],
      relations: [],
    } as unknown as DatafnSchema;
    const rows = [
      { id: "issued", __ns: ALICE, userId: "bob" },
      { id: "held", __ns: BOB, userId: "alice" },
      { id: "other", __ns: BOB, userId: "carol" },
    ];

    const memory = memoryAdapter();
    await memory.initialize();
    const memoryServer = await serverFor(hyphenSchema, memory);
    try {
      for (const data of rows) await memory.create({ model: legacy, data });
      const result = await memoryServer.eraseNamespace(ALICE);
      expect((await memory.findMany<Row>({ model: legacy, where: [] })).map((row) => row.id)).toEqual(["other"]);
      expect(result.deleted[legacy]).toBe(2);
    } finally {
      await memoryServer.close();
    }

    const { sqlite, kysely, database } = sqliteDatabase([resource, legacy]);
    sqlite.exec(`CREATE TABLE "${resource}" (id text, "__ns" text, title text, PRIMARY KEY ("__ns", id))`);
    sqlite.exec(`CREATE TABLE "${legacy}" (id text, "__ns" text, "userId" text, PRIMARY KEY ("__ns", id))`);
    const sqliteServer = await serverFor(hyphenSchema, database);
    try {
      const insert = sqlite.prepare(`INSERT INTO "${legacy}" VALUES (?, ?, ?)`);
      for (const row of rows) insert.run(row.id, row.__ns, row.userId);
      const result = await sqliteServer.eraseNamespace(ALICE);
      expect(sqlite.prepare(`SELECT id FROM "${legacy}" ORDER BY id`).all()).toEqual([{ id: "other" }]);
      expect(result.deleted[legacy]).toBe(2);
      expect((await sqliteServer.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await sqliteServer.close();
      await kysely.destroy();
    }
  });

  it("fails, with no event, when a trigger on an erased table references a missing table, and keeps the rows", async () => {
    const { sqlite, kysely, database } = sqliteDatabase(["note"]);
    sqlite.exec(`CREATE TABLE note (id text, "__ns" text, title text, PRIMARY KEY ("__ns", id))`);
    sqlite.exec(`CREATE TABLE note_audit (id text)`);
    sqlite.exec(`CREATE TRIGGER note_audit_delete BEFORE DELETE ON note BEGIN INSERT INTO note_audit VALUES (old.id); END`);
    // The trigger outlives the table it writes to.
    sqlite.exec(`DROP TABLE note_audit`);
    const events: DataFnEvent[] = [];
    const server = await serverFor({
      resources: [{ name: "note", version: 1, idPrefix: "note", fields: [{ name: "title", type: "string", required: false }] }],
      relations: [],
    } as unknown as DatafnSchema, database, events);
    try {
      sqlite.exec(`INSERT INTO note VALUES ('note:1', '${ALICE}', 'mine')`);

      await expect(server.eraseNamespace(ALICE)).rejects.toThrow("note_audit");

      expect(events.some((event) => event.type === "datafn.namespace.erased")).toBe(false);
      expect(sqlite.prepare(`SELECT id FROM note WHERE "__ns" = ?`).all(ALICE)).toEqual([{ id: "note:1" }]);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("erases legacy grant tables by their physical user_id column and keeps resources whose names share the prefix", async () => {
    const reports = "__datafn_permissions_reports";
    const retired = "__datafn_permissions_retired";
    const { sqlite, kysely, database } = sqliteDatabase([reports]);
    sqlite.exec(`CREATE TABLE "${reports}" (id text, "__ns" text, "userId" text, title text, PRIMARY KEY ("__ns", id))`);
    sqlite.exec(`CREATE TABLE "${retired}" (id text, "__ns" text, user_id text, resource_id text, PRIMARY KEY ("__ns", id))`);
    const server = await serverFor({
      resources: [{
        name: reports,
        version: 1,
        idPrefix: "report",
        fields: [{ name: "userId", type: "string", required: false }, { name: "title", type: "string", required: false }],
      }],
      relations: [],
    } as unknown as DatafnSchema, database);
    try {
      sqlite.exec(`INSERT INTO "${reports}" VALUES ('report:1', '${ALICE}', 'alice', 'mine'), ('report:1', '${BOB}', 'alice', 'about alice')`);
      sqlite.exec(`INSERT INTO "${retired}" VALUES ('issued', '${ALICE}', 'bob', 'r1'), ('held', '${BOB}', 'alice', 'r2'), ('other', '${BOB}', 'carol', 'r3')`);

      const result = await server.eraseNamespace(ALICE);

      expect(sqlite.prepare(`SELECT id FROM "${retired}" ORDER BY id`).all()).toEqual([{ id: "other" }]);
      expect(result.deleted[retired]).toBe(2);
      // bob's report is application data that names alice, not a grant.
      expect(sqlite.prepare(`SELECT id, "__ns" FROM "${reports}"`).all()).toEqual([{ id: "report:1", __ns: BOB }]);
      expect((await server.eraseNamespace(ALICE)).total).toBe(0);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });

  it("refuses to report an erase of a legacy grant table it cannot address", async () => {
    const odd = "__datafn_permissions_odd";
    const { sqlite, kysely, database } = sqliteDatabase([]);
    sqlite.exec(`CREATE TABLE "${odd}" (id text, "__ns" text, holder text, PRIMARY KEY ("__ns", id))`);
    const server = await serverFor({ resources: [], relations: [] } as unknown as DatafnSchema, database);
    try {
      await expect(server.eraseNamespace(ALICE)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });
});

describe("DATA-98 eraseNamespace of a namespace that names no actor (PGlite)", { timeout: 60_000 }, () => {
  it("skips the held legacy-grant delete instead of sending an empty IN list", async () => {
    const pg = new PGlite();
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    // The legacy table of note is mapped but was never created.
    const database = kyselyAdapter({
      db: kysely,
      dialect: "postgres",
      schema: { note: "note", __datafn_permissions_note: "__datafn_permissions_note" },
    }) as Adapter;
    await database.rawSql!.execute(`CREATE TABLE "note" (id text, "__ns" text, title text, PRIMARY KEY ("__ns", id))`);
    await database.rawSql!.execute(`INSERT INTO "note" VALUES ('note:1', 'acme', 'a'), ('note:1', 'other', 'b')`);
    const server = await serverFor({
      resources: [{ name: "note", version: 1, idPrefix: "note", fields: [{ name: "title", type: "string", required: false }] }],
      relations: [],
    } as unknown as DatafnSchema, database);
    try {
      // `acme` is the principal user:acme as an actor; no actor ID is `acme`'s own.
      expect(actorIdsFor(["acme"])).toEqual([]);

      const result = await server.eraseNamespace("acme");

      expect(result.deleted.note).toBe(1);
      expect(await database.rawSql!.query(`SELECT "__ns" FROM "note"`)).toEqual([{ __ns: "other" }]);
    } finally {
      await server.close();
      await kysely.destroy();
    }
  });
});

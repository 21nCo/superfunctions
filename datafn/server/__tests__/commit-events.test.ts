/**
 * DATA-54: commit events captured with DataFn deletes: stored in the deleting
 * write's transaction, rolled back with it, and refused with public-safe
 * messages (draining them is DATA-109's). Runs on the memory adapter (transactions with
 * rollback) and on PostgreSQL through PGlite; truly concurrent PostgreSQL
 * sessions are in commit-events-postgres.test.ts.
 */
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect, type PostgresPool, type PostgresPoolClient, type PostgresQueryResult } from "kysely";
import { kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import type { Adapter } from "@superfunctions/db";
import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import {
  COMMIT_EVENT_FENCE_TABLE,
  COMMIT_EVENT_OUTBOX_TABLE,
  commitEventNamespaceKey,
  commitEventsCascadeCycle,
  DatafnCommitEventsError,
  datafnCommitEventsPlugin,
  ensureCommitEventTables,
  getDatafnCommitEventsConfig,
  takeCommitEventFence,
} from "../src/execution/commit-events.js";
import {
  attachmentCleanupPlugin,
  EVENT_TYPE,
  type Json,
  serveCleanup,
} from "./helpers/commit-events-fixture.js";
import { DbIdempotencyStore } from "../src/execution/idempotency-db.js";
import { scopeIdempotencyStore, type MutationResult } from "../src/execution/idempotency.js";
import { applyRelationDeletePolicies } from "../src/execution/mutation/relations.js";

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

async function pgliteDb(): Promise<Adapter> {
  const pg = new PGlite();
  const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "postgres",
    schema: { note: "note", attachment: "attachment" },
  }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "note" (id text primary key, "__ns" text, title text)`);
  await db.rawSql!.execute(`CREATE TABLE "attachment" (id text primary key, "__ns" text, "objectId" text, "noteId" text)`);
  return db;
}

/** The memory adapter without transactions, as on D1. */
function withoutTransactions(db: Adapter): Adapter {
  return new Proxy(db as any, {
    get(target, key, receiver) {
      if (key === "capabilities") {
        return { ...target.capabilities, transactions: { supported: false, nested: false } };
      }
      if (key === "transaction") return undefined;
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Adapter;
}

type InternalCall = (
  method: string,
  table: string,
  args: any[],
  call: (...args: any[]) => Promise<any>,
  internal: Adapter["internal"],
) => Promise<any>;

/**
 * `db` whose reads of `model` return each row without its id while `hide.on`,
 * as an adapter that cannot identify a matched row would.
 */
function hidingIds(db: Adapter, model: string, hide: { on: boolean }): Adapter {
  const wrap = (target: any): Adapter =>
    new Proxy(target, {
      get(obj, key) {
        if (key === "findMany") {
          return async (p: any) => {
            const rows = await obj.findMany(p);
            if (!hide.on || p?.model !== model) return rows;
            return rows.map(({ id: _id, ...row }: Record<string, unknown>) => row);
          };
        }
        if (key === "transaction") {
          return (fn: (tx: Adapter) => Promise<unknown>, ...rest: unknown[]) =>
            obj.transaction((tx: Adapter) => fn(wrap(tx)), ...rest);
        }
        const value = Reflect.get(obj, key, obj);
        return typeof value === "function" ? value.bind(obj) : value;
      },
    }) as Adapter;
  return wrap(db);
}

/** `db` with every internal-table call, in and out of transactions, passed through `hook`. */
function interceptInternal(db: Adapter, hook: InternalCall): Adapter {
  const internalOf = (source: Adapter) =>
    new Proxy(source.internal as any, {
      get(internal, method) {
        const value = Reflect.get(internal, method, internal);
        if (typeof value !== "function") return value;
        return (table: string, ...args: any[]) =>
          hook(String(method), table, args, (...next: any[]) => value.call(internal, table, ...next), internal);
      },
    });
  const wrap = (target: any): Adapter =>
    new Proxy(target, {
      get(obj, key) {
        if (key === "internal") return internalOf(obj);
        if (key === "transaction") {
          return (fn: (tx: Adapter) => Promise<unknown>, ...rest: unknown[]) =>
            obj.transaction((tx: Adapter) => fn(wrap(tx)), ...rest);
        }
        const value = Reflect.get(obj, key, obj);
        return typeof value === "function" ? value.bind(obj) : value;
      },
    }) as Adapter;
  return wrap(db);
}

/**
 * `db` comparing every string in the commit-event tables as a loose MySQL
 * collation does (utf8mb4_general_ci: case, accents and trailing spaces
 * folded): reads, updates and deletes match folded values, and a create
 * whose id folds to an existing one is a duplicate key.
 */
function foldingCollation(db: Adapter, seen?: { scans: any[][] }): Adapter {
  const fold = (value: unknown) => String(value).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trimEnd();
  const tables = new Set([COMMIT_EVENT_OUTBOX_TABLE, COMMIT_EVENT_FENCE_TABLE]);
  return interceptInternal(db, async (method, table, args, call, internal) => {
    if (!tables.has(table)) return call(...args);
    if (method === "create") {
      const existing = await internal.findMany(table, []);
      if (existing.some((row: any) => fold(row.id) === fold(args[0].id))) throw new Error(`Duplicate entry for key '${table}.PRIMARY'`);
      return call(...args);
    }
    if (!["findMany", "findOne", "update", "delete"].includes(method)) return call(...args);
    const [where = [], ...rest] = args;
    if (method === "findMany" && table === COMMIT_EVENT_OUTBOX_TABLE) seen?.scans.push(where);
    const loose = where.filter((clause: any) => clause.op === "eq" && typeof clause.value === "string");
    const exact = where.filter((clause: any) => !loose.includes(clause));
    const matches = (row: any) => loose.every((clause: any) => fold(row[clause.field]) === fold(clause.value));
    if (method === "findMany") {
      const [options] = rest;
      const rows = (await call(exact, { ...options, limit: undefined })).filter(matches);
      return options?.limit === undefined ? rows : rows.slice(0, options.limit);
    }
    const rows = (await internal.findMany(table, exact)).filter(matches);
    if (method === "findOne") return rows[0] ?? null;
    let count = 0;
    for (const row of rows) count += await call([{ field: "id", op: "eq", value: row.id }], ...rest);
    return count;
  });
}

/** Namespaces a loose collation folds to "tenant-a": trailing space, case, accent. */
const LOOK_ALIKES = ["tenant-a ", "Tenant-A", "tenant-\u00e1"];

const events = async (db: Adapter) => {
  try {
    return await db.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, []);
  } catch {
    return [];
  }
};

const objectIdsOf = (rows: Array<Record<string, unknown>>) =>
  rows.map((row) => (JSON.parse(String(row.payload)) as { objectId: string }).objectId).sort();

const attachmentIds = async (db: Adapter) =>
  (await db.findMany({ model: "attachment", where: [], namespace: "datafn" } as any))
    .map((row: any) => String(row.id))
    .sort();

const variants: Array<[string, () => Promise<Adapter>]> = [
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteDb],
];

describe.each(variants)("DATA-54 commit events (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it("enqueues one event from the stored row for each delete committed through /mutation, /transact and /push", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    await app.attach("att:2", "obj-2");
    await app.attach("att:3", "obj-3");
    expect(await events(db)).toEqual([]);

    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const transacted = await app.transact([{ resource: "attachment", operation: "delete", id: "att:2" }]);
    expect(transacted.body.result.ok, JSON.stringify(transacted.body)).toBe(true);
    const pushed = await app.push([{ resource: "attachment", operation: "delete", id: "att:3" }]);
    expect(pushed.body.result.ok, JSON.stringify(pushed.body)).toBe(true);

    const rows = await events(db);
    expect(objectIdsOf(rows)).toEqual(["obj-1", "obj-2", "obj-3"]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    for (const row of rows) {
      expect(row).toMatchObject({ namespace: "datafn", type: EVENT_TYPE, resource: "attachment", state: "queued" });
    }
    expect(rows.map((row) => row.record_id).sort()).toEqual(["att:1", "att:2", "att:3"]);
  });

  // Each sends one delete of `id` and returns whether it reported success.
  const writes: Array<[string, (app: Awaited<ReturnType<typeof serveCleanup>>, id: string) => Promise<boolean>]> = [
    ["/mutation", async (app, id) => (await app.remove(id)).body.result.ok === true],
    ["/transact", async (app, id) => (await app.transact([{ resource: "attachment", operation: "delete", id }])).body.result?.ok === true],
    ["/push", async (app, id) => (await app.push([{ resource: "attachment", operation: "delete", id }])).body.result.ok === true],
  ];
  // Enqueues two events for each delete without waiting between them.
  const twoAtOnce = (promises: Array<Promise<string>>) => datafnCommitEventsPlugin({
    resources: ["attachment"],
    async onDelete(ctx) {
      const first = ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId: `${ctx.id}-a` } });
      const second = ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId: `${ctx.id}-b` } });
      promises.push(first, second);
      await Promise.allSettled([first, second]);
    },
  });

  it.each(writes)("starts a delete's next enqueue only after the previous one and its read-back settled, on %s", async (_route, write) => {
    const base = await makeDb();
    const log: string[] = [];
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (table !== COMMIT_EVENT_OUTBOX_TABLE || (method !== "create" && method !== "findOne")) return call(...args);
      log.push(`${method} start`);
      // Slow enough for a second enqueue to overlap if it could.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const result = await call(...args);
      log.push(`${method} end`);
      return result;
    });
    const promises: Array<Promise<string>> = [];
    const app = await serveCleanup(db, [twoAtOnce(promises)]);
    await app.attach("att:1", "obj-1");
    log.length = 0;

    expect(await write(app, "att:1")).toBe(true);
    expect(log).toEqual([
      "create start", "create end", "findOne start", "findOne end",
      "create start", "create end", "findOne start", "findOne end",
    ]);
    expect((await Promise.all(promises)).length).toBe(2);
    expect(objectIdsOf(await events(base))).toEqual(["att:1-a", "att:1-b"]);
  });

  it.each(writes)("stops a delete's queued enqueues once one fails, so none reaches the database, on %s", async (_route, write) => {
    const base = await makeDb();
    let failNext = false;
    let reached = 0;
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
        if (failNext) {
          failNext = false;
          // What MySQL reports after rolling the whole transaction back.
          throw Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), { code: "ER_LOCK_DEADLOCK" });
        }
        reached += 1;
      }
      return call(...args);
    });
    const promises: Array<Promise<string>> = [];
    const app = await serveCleanup(db, [twoAtOnce(promises)]);
    await app.attach("att:1", "obj-1");

    failNext = true;
    expect(await write(app, "att:1")).toBe(false);
    expect(reached).toBe(0);
    expect((await Promise.allSettled(promises)).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);
  });

  it("reports attachments a cascade deletes with their note", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    expect((await app.send("mutation", app.mutation({ resource: "note", operation: "insert", id: "note:1", record: { title: "n" } }))).body.result.ok).toBe(true);
    await app.attach("att:1", "obj-1", "note:1");
    await app.attach("att:2", "obj-2", "note:1");
    await app.attach("att:3", "obj-3");

    const deleted = await app.remove("note:1", "note");
    expect(deleted.body.result.ok, JSON.stringify(deleted.body)).toBe(true);
    expect(await attachmentIds(db)).toEqual(["att:3"]);
    expect(objectIdsOf(await events(db))).toEqual(["obj-1", "obj-2"]);
  });

  it("leaves no event when the deleting write rolls back", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    await app.attach("att:2", "obj-2");

    // /transact: the delete's step commits only with the failing insert after it.
    const rolledBack = await app.transact([
      { resource: "attachment", operation: "delete", id: "att:1" },
      { resource: "attachment", operation: "insert", id: "att:2", record: { objectId: "dup" } },
    ]);
    expect(rolledBack.body.result?.ok, JSON.stringify(rolledBack.body)).toBe(false);
    expect(await attachmentIds(db)).toEqual(["att:1", "att:2"]);
    expect(await events(db)).toEqual([]);
  });

  it("rolls the delete back when the hook throws, on /mutation, /transact and /push", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db, [
      attachmentCleanupPlugin(() => {
        throw new Error("hook refused");
      }),
    ]);
    await app.attach("att:1", "obj-1");

    expect((await app.remove("att:1")).body.result.ok).toBe(false);
    expect((await app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result?.ok).toBe(false);
    expect((await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result.ok).toBe(false);
    expect(await attachmentIds(db)).toEqual(["att:1"]);
    expect(await events(db)).toEqual([]);
  });

  it("refuses a watched delete whose matched row the adapter cannot identify, keeping the row, and applies the same request once it can, on /mutation, REST, /transact and /push", async () => {
    const base = await makeDb();
    const hide = { on: false };
    const app = await serveCleanup(hidingIds(base, "attachment", hide), undefined, { rest: true });
    await app.attach("att:1", "obj-1");
    hide.on = true;

    const restDelete = (mutationId: string) => async () => {
      const res = await app.server.router.handle(
        new Request(`http://localhost/datafn/resources/attachment/att:1?clientId=c&mutationId=${mutationId}`, { method: "DELETE" }),
      );
      return { status: res.status, body: (await res.json()) as Json };
    };
    const refusals: Array<[string, () => Promise<{ status: number; body: Json }>, (body: Json) => Json]> = [
      ["/mutation", () => app.remove("att:1"), (body) => body.result.errors[0]],
      ["REST DELETE", restDelete(`rest-idless-${process.pid}-${Date.now()}`), (body) => body.result?.errors?.[0] ?? body.error],
      ["/transact", () => app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }]), (body) => body.error],
      ["/transact (atomic: false)", () => app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }], false), (body) => body.result.results[0].errors[0]],
      ["/push", () => app.push([{ resource: "attachment", operation: "delete", id: "att:1" }]), (body) => body.result.errors[0]],
    ];
    for (const [route, send, errorOf] of refusals) {
      const res = await send();
      const text = JSON.stringify(res.body);
      const error = errorOf(res.body);
      expect(String(error?.message), `${route}: ${text}`).toContain("the delete matches a attachment row without an id");
      expect(error.retryable ?? error.details?.retryable, `${route}: ${text}`).toBe(false);
    }
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);

    // Not remembered: the same keyed request applies once the row is identified.
    const keyed = app.mutation({ resource: "attachment", operation: "delete", id: "att:1" });
    expect((await app.send("mutation", keyed)).body.result.ok).toBe(false);
    hide.on = false;
    const applied = await app.send("mutation", keyed);
    expect(applied.body.result.ok, JSON.stringify(applied.body)).toBe(true);
    expect(await attachmentIds(base)).toEqual([]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
  });

  it("keeps a committed deletion's event, with its stable id, after the server is gone and another one starts", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const [stored] = await events(db);
    await app.server.close?.();

    // A new server over the same database leaves the stored event as it was
    // and adds its own deletion's event beside it.
    const next = await serveCleanup(db);
    await next.attach("att:2", "obj-2");
    expect((await next.remove("att:2")).body.result.ok).toBe(true);
    const rows = await events(db);
    expect(objectIdsOf(rows)).toEqual(["obj-1", "obj-2"]);
    expect(rows.find((row) => row.id === stored.id)).toEqual(stored);
    expect(stored).toMatchObject({ state: "queued", generation: 0, attempts: 0, decision: "", record_id: "att:1" });
  });

  it("enables on a database written before commit events, creating its tables on the first write", async () => {
    const db = await makeDb();
    const before = await serveCleanup(db, []);
    await before.attach("att:1", "obj-1");
    expect((await before.remove("att:1")).body.result.ok).toBe(true);
    await before.attach("att:2", "obj-2");
    expect(await events(db)).toEqual([]);

    const app = await serveCleanup(db);
    expect((await app.remove("att:2")).body.result.ok).toBe(true);
    expect(objectIdsOf(await events(db))).toEqual(["obj-2"]);
    expect(await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).toEqual([
      expect.objectContaining({ id: commitEventNamespaceKey("datafn"), namespace: "datafn" }),
    ]);
  });

  it("recreates a missing fence row inside the write", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    // A namespace restored without its fence row (the cache still says ready).
    await db.internal.delete(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: commitEventNamespaceKey("datafn") }]);
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect(await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).toHaveLength(1);
    expect(objectIdsOf(await events(db))).toEqual(["obj-1"]);
  });
});

/**
 * Folders whose parent relation cascades; with `integrity: "database"` the
 * database cascades it as well (ON DELETE CASCADE on PostgreSQL). Each doc
 * belongs to a folder, and only DataFn cascades that relation.
 */
const folderSchema = (integrity: "application" | "database") => ({
  resources: [
    { name: "folder", version: 1, fields: [{ name: "parentId", type: "string", required: false, nullable: true }] },
    { name: "doc", version: 1, fields: [{ name: "folderId", type: "string", required: false, nullable: true }] },
  ],
  relations: [
    { from: "folder", to: "folder", type: "many-one", relation: "parent", fkField: "parentId", onDelete: { to: "cascade" }, integrity },
    { from: "doc", to: "folder", type: "many-one", relation: "folder", fkField: "folderId", onDelete: { to: "cascade" }, integrity: "application" },
  ],
});

/** Watches `resources`; each event's payload names the deleted record. */
const recordEventsPlugin = (resources: string[]) => datafnCommitEventsPlugin({
  resources,
  async onDelete(ctx) {
    await ctx.enqueueCommitEvent({ type: "record.deleted", payload: { resource: ctx.resource, id: ctx.id } });
  },
});

/**
 * PGlite with folder and doc tables; `cascade` adds the ON DELETE CASCADE
 * foreign key DataFn's generators emit for the folder's parent.
 */
async function pgliteFolders(cascade: boolean): Promise<Adapter> {
  const pg = new PGlite();
  const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
  const db = kyselyAdapter({ db: kysely, dialect: "postgres", schema: { folder: "folder", doc: "doc" } }) as Adapter;
  await db.rawSql!.execute(
    `CREATE TABLE "folder" (id text primary key, "__ns" text, "parentId" text${cascade ? ` REFERENCES "folder"(id) ON DELETE CASCADE` : ""})`,
  );
  await db.rawSql!.execute(`CREATE TABLE "doc" (id text primary key, "__ns" text, "folderId" text)`);
  return db;
}

/** Boxes whose parts ("part" and "part:sub") DataFn cascades away. */
const partSchema = {
  resources: [
    { name: "box", version: 1, fields: [] },
    ...["part", "part:sub"].map((name) => ({
      name,
      version: 1,
      fields: [{ name: "boxId", type: "string", required: false, nullable: true }],
    })),
  ],
  relations: ["part", "part:sub"].map((from) => ({
    from,
    to: "box",
    type: "many-one",
    relation: from === "part" ? "box" : "subBox",
    fkField: "boxId",
    onDelete: { to: "cascade" },
  })),
};

/** PGlite with box, part and part:sub tables. */
async function pgliteParts(): Promise<Adapter> {
  const pg = new PGlite();
  const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "postgres",
    schema: { box: "box", part: "part", "part:sub": "part_sub" },
  }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "box" (id text primary key, "__ns" text)`);
  for (const table of ["part", "part_sub"]) {
    await db.rawSql!.execute(`CREATE TABLE "${table}" (id text primary key, "__ns" text, "boxId" text)`);
  }
  return db;
}

const folderIds = async (db: Adapter) =>
  (await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => String(row.id)).sort();

/** The deleted records the events name, as `resource:id`, sorted. */
const deletedRecords = async (db: Adapter) =>
  (await events(db))
    .map((row) => JSON.parse(String(row.payload)) as { resource: string; id: string })
    .map(({ resource, id }) => `${resource}:${id}`)
    .sort();

describe("DATA-54 commit events and database-enforced cascades", { timeout: 60_000 }, () => {
  const many = (from: string, to: string, onDelete: unknown, extra: Json = {}) =>
    ({ from, to, type: "many-one", relation: "owner", fkField: "ownerId", onDelete, ...extra });
  const resourcesOf = (...names: string[]) => names.map((name) => ({
    name,
    version: 1,
    fields: [
      { name: "ownerId", type: "string", required: false, nullable: true },
      { name: "parentId", type: "string", required: false, nullable: true },
    ],
  }));

  it.each<[string, Json, string[], string]>([
    ["a many-one relation with integrity database", { resources: resourcesOf("box", "part"), relations: [many("part", "box", { to: "cascade" }, { integrity: "database" })] }, ["part"], 'watch part: relation "owner"'],
    ["a many-one relation with a string onDelete", { resources: resourcesOf("box", "part"), relations: [many("part", "box", "cascade", { integrity: "database" })] }, ["part"], 'watch part: relation "owner"'],
    ["the schema's relationIntegrity", { relationIntegrity: "database", resources: resourcesOf("box", "part"), relations: [many("part", "box", { to: "cascade" })] }, ["part"], 'watch part: relation "owner"'],
    ["a polymorphic many-one relation", { resources: resourcesOf("box", "crate", "part"), relations: [many("part", ["box", "crate"], { to: "cascade" }, { integrity: "database" })] }, ["part"], 'watch part: relation "owner"'],
    ["a one-many relation", { resources: resourcesOf("box", "part"), relations: [{ from: "box", to: "part", type: "one-many", relation: "parts", inverse: "ownerId", fkField: "ownerId", onDelete: { from: "cascade" }, integrity: "database" }] }, ["part"], 'watch part: relation "parts"'],
    ["an htree relation", { resources: resourcesOf("folder"), relations: [{ from: "folder", to: "folder", type: "htree", relation: "children", fkField: "parentId", onDelete: "cascade", integrity: "database" }] }, ["folder"], 'watch folder: relation "children"'],
    ["a many-many relation's watched join table", { resources: resourcesOf("post", "tag"), relations: [{ from: "post", to: "tag", type: "many-many", relation: "tags", joinTable: "post_tags", onDelete: { from: "detach" }, integrity: "database" }] }, ["post_tags"], 'watch post_tags: relation "tags"'],
  ])("refuses to start while a watched resource is the referencing side of a database cascade: %s", async (_name, schema, resources, message) => {
    const started = serveCleanup(memoryAdapter() as Adapter, [recordEventsPlugin(resources)], { schema });
    await expect(started).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
    await expect(started).rejects.toThrow(message);
    // An existing database keeps the installed constraint until its migration drops it.
    await expect(started).rejects.toThrow(/apply the migration that drops its installed ON DELETE CASCADE before enabling commit events/);
    // The same schema starts without the plugin.
    await expect(serveCleanup(memoryAdapter() as Adapter, [], { schema })).resolves.toBeTruthy();
  });

  it.each<[string, Json, string[]]>([
    ["a relation that overrides the schema's database integrity with application", { relationIntegrity: "database", resources: resourcesOf("box", "part"), relations: [many("part", "box", { to: "cascade" }, { integrity: "application" })] }, ["part"]],
    ["a database relation that sets the watched side's key to null", { resources: resourcesOf("box", "part"), relations: [many("part", "box", { to: "setNull" }, { integrity: "database" })] }, ["part"]],
    ["a database relation that restricts", { resources: resourcesOf("box", "part"), relations: [many("part", "box", { to: "restrict" }, { integrity: "database" })] }, ["part"]],
    ["a database relation that cascades only when the watched side itself is deleted", { resources: resourcesOf("box", "part"), relations: [many("part", "box", { from: "cascade", to: "setNull" }, { integrity: "database" })] }, ["part"]],
    ["a database cascade whose referencing side is not watched", { resources: resourcesOf("box", "part"), relations: [many("part", "box", { to: "cascade" }, { integrity: "database" })] }, ["box"]],
    ["a database many-many relation whose join table is not watched", { resources: resourcesOf("post", "tag"), relations: [{ from: "post", to: "tag", type: "many-many", relation: "tags", joinTable: "post_tags", onDelete: { from: "detach" }, integrity: "database" }] }, ["post", "tag"]],
  ])("starts with %s", async (_name, schema, resources) => {
    await expect(serveCleanup(memoryAdapter() as Adapter, [recordEventsPlugin(resources)], { schema })).resolves.toBeTruthy();
  });

  it("deletes a database-cascaded folder tree, reporting the watched docs DataFn cascades from it", async () => {
    const db = await pgliteFolders(true);
    const app = await serveCleanup(db, [recordEventsPlugin(["doc"])], { schema: folderSchema("database") });
    const write = async (fields: Json) => {
      const res = await app.send("mutation", app.mutation(fields));
      expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
    };
    await write({ resource: "folder", operation: "insert", id: "f1", record: {} });
    await write({ resource: "folder", operation: "insert", id: "f2", record: { parentId: "f1" } });
    await write({ resource: "doc", operation: "insert", id: "d1", record: { folderId: "f1" } });
    await write({ resource: "doc", operation: "insert", id: "d2", record: { folderId: "f2" } });
    const deleted = await app.remove("f1", "folder");
    expect(deleted.body.result, JSON.stringify(deleted.body)).toMatchObject({ ok: true });
    expect(await folderIds(db)).toEqual([]);
    expect(await deletedRecords(db)).toEqual(["doc:d1", "doc:d2"]);
  });

  /** Serves the folder schema and writes the cycle f1.parent = f2, f2.parent = f1, with doc d1 in f1 and d2 in f2. */
  async function serveCycle(db: Adapter, integrity: "application" | "database", plugins: unknown[]) {
    const app = await serveCleanup(db, plugins, { schema: folderSchema(integrity) });
    const write = async (fields: Json) => {
      const res = await app.send("mutation", app.mutation({ resource: "folder", ...fields }));
      expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
    };
    await write({ operation: "insert", id: "f1", record: {} });
    await write({ operation: "insert", id: "f2", record: { parentId: "f1" } });
    await write({ operation: "merge", id: "f1", record: { parentId: "f2" } });
    await write({ resource: "doc", operation: "insert", id: "d1", record: { folderId: "f1" } });
    await write({ resource: "doc", operation: "insert", id: "d2", record: { folderId: "f2" } });
    return { app, write };
  }

  const idempotencyRows = async (db: Adapter) => {
    try {
      return await db.internal.findMany("__datafn_idempotency", []);
    } catch {
      return [];
    }
  };

  it.each<[string, () => Promise<Adapter>]>([
    ["memory", async () => memoryAdapter() as Adapter],
    ["PostgreSQL (PGlite) with ON DELETE CASCADE", () => pgliteFolders(true)],
  ])(
    "refuses a delete whose cascade reaches a row again through a database-cascaded relation, on /mutation, /transact and /push (%s)",
    async (_name, makeDb) => {
      const db = await makeDb();
      const { app, write } = await serveCycle(db, "database", [recordEventsPlugin(["doc"])]);
      const replay = () => app.send("mutation", { version: 1, clientId: "c", mutationId: "m1", resource: "folder", operation: "delete", id: "f1" });

      const refused = await replay();
      expect(refused.body.result).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
      expect(String(refused.body.result.errors[0].message)).toContain('reaches a folder row again through relation "parent"');
      const transacted = await app.transact([{ resource: "folder", operation: "delete", id: "f2" }]);
      expect(transacted.body).toMatchObject({ ok: false, error: { code: "INTERNAL", details: { retryable: false } } });
      expect(String(transacted.body.error.message)).toContain('reaches a folder row again through relation "parent"');
      const pushed = await app.push([{ resource: "folder", operation: "delete", id: "f1" }]);
      expect(pushed.body.result.errors).toMatchObject([{ code: "MUTATION_FAILED", retryable: false }]);
      expect(String(pushed.body.result.errors[0].message)).toContain('reaches a folder row again through relation "parent"');

      // Every refusal rolled back: the rows are kept, with no event, and
      // none of them is remembered for idempotency.
      expect(await folderIds(db)).toEqual(["f1", "f2"]);
      expect(await events(db)).toEqual([]);
      const remembered = (await idempotencyRows(db)).map((row) => JSON.parse(String(row.result)));
      expect(remembered.length).toBeGreaterThan(0);
      expect(remembered.filter((result) => !result.ok)).toEqual([]);

      // Once the cycle is broken, the same mutation deletes both folders
      // (one through the database's cascade where there is one) and both
      // docs, each doc with its event.
      await write({ operation: "merge", id: "f1", record: { parentId: null } });
      const applied = await replay();
      expect(applied.body.result, JSON.stringify(applied.body)).toMatchObject({ ok: true });
      expect(applied.body.result.deduped).not.toBe(true);
      expect(await folderIds(db)).toEqual([]);
      expect(await deletedRecords(db)).toEqual(["doc:d1", "doc:d2"]);
    },
  );

  /** Owners whose folders DataFn cascades away; folders cascade to their children in the database too. */
  const ownedFolderSchema = {
    resources: [
      { name: "owner", version: 1, fields: [] },
      {
        name: "folder",
        version: 1,
        fields: [
          { name: "parentId", type: "string", required: false, nullable: true },
          { name: "ownerId", type: "string", required: false, nullable: true },
        ],
      },
    ],
    relations: [
      { from: "folder", to: "folder", type: "many-one", relation: "parent", fkField: "parentId", onDelete: { to: "cascade" }, integrity: "database" },
      { from: "folder", to: "owner", type: "many-one", relation: "owner", fkField: "ownerId", onDelete: { to: "cascade" }, integrity: "application" },
    ],
  };

  /** PGlite with owner and folder tables, the folder's parent with ON DELETE CASCADE. */
  async function pgliteOwnedFolders(): Promise<Adapter> {
    const pg = new PGlite();
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
    const db = kyselyAdapter({ db: kysely, dialect: "postgres", schema: { owner: "owner", folder: "folder" } }) as Adapter;
    await db.rawSql!.execute(`CREATE TABLE "owner" (id text primary key, "__ns" text)`);
    await db.rawSql!.execute(
      `CREATE TABLE "folder" (id text primary key, "__ns" text, "parentId" text REFERENCES "folder"(id) ON DELETE CASCADE, "ownerId" text)`,
    );
    return db;
  }

  it.each<[string, () => Promise<Adapter>]>([
    ["memory", async () => memoryAdapter() as Adapter],
    ["PostgreSQL (PGlite) with ON DELETE CASCADE", pgliteOwnedFolders],
  ])(
    "refuses a cascade that reaches a cycle of descendants the caller never named without disclosing their ids, logging them for operators only, on /mutation, REST, /transact and /push (%s)",
    async (_name, makeDb) => {
      const db = await makeDb();
      const logged: Array<[string, Record<string, unknown> | undefined]> = [];
      const logger = { error: (message: string, context?: Record<string, unknown>) => void logged.push([message, context]) };
      const app = await serveCleanup(db, [recordEventsPlugin(["owner"])], { schema: ownedFolderSchema, rest: true, logger });
      const write = async (fields: Json) => {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      };
      // The caller names only owner o1. Its folder private-descendant-a and
      // that folder's child private-descendant-b reference each other.
      await write({ resource: "owner", operation: "insert", id: "o1", record: {} });
      await write({ resource: "folder", operation: "insert", id: "private-descendant-a", record: { ownerId: "o1" } });
      await write({ resource: "folder", operation: "insert", id: "private-descendant-b", record: { parentId: "private-descendant-a" } });
      await write({ resource: "folder", operation: "merge", id: "private-descendant-a", record: { parentId: "private-descendant-b" } });
      logged.length = 0;

      const refusals: Array<[string, () => Promise<{ status: number; body: Json }>, (body: Json) => Json]> = [
        ["/mutation", () => app.remove("o1", "owner"), (body) => body.result.errors[0]],
        ["REST DELETE", async () => {
          const res = await app.server.router.handle(
            new Request(`http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=rest-cycle-${Math.random().toString(36).slice(2)}`, { method: "DELETE" }),
          );
          return { status: res.status, body: (await res.json()) as Json };
        }, (body) => body.result?.errors?.[0] ?? body.error],
        ["/transact", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.error],
        ["/transact (atomic: false)", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }], false), (body) => body.result.results[0].errors[0]],
        ["/push", () => app.push([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.errors[0]],
      ];
      for (const [route, send, errorOf] of refusals) {
        const res = await send();
        const text = JSON.stringify(res.body);
        const error = errorOf(res.body);
        expect(String(error?.message), `${route}: ${text}`).toContain('the cascade reaches a folder row again through relation "parent"');
        expect(error.retryable ?? error.details?.retryable, `${route}: ${text}`).toBe(false);
        expect(text, route).not.toContain("private-descendant");
      }

      // Every refusal rolled back with no event, and each one's log entry
      // names the row the cycle reached.
      expect((await db.findMany({ model: "folder", where: [] })).map((row: any) => row.id).sort()).toEqual([
        "private-descendant-a",
        "private-descendant-b",
      ]);
      expect(await events(db)).toEqual([]);
      const diagnosed = logged.filter(([, context]) => context?.diagnostics !== undefined);
      expect(diagnosed.length).toBe(refusals.length);
      for (const [, context] of diagnosed) {
        expect(context!.diagnostics).toEqual({ resource: "folder", id: "private-descendant-a", relation: "parent" });
        expect(String(context!.error)).not.toContain("private-descendant");
      }
    },
  );

  it("keeps a cascade-cycle refusal's row id out of the error's message and serialized form", () => {
    const refusal = commitEventsCascadeCycle("folder", "private-descendant-a", "parent");
    expect(refusal).toBeInstanceOf(DatafnCommitEventsError);
    expect(refusal.code).toBe("DATAFN_COMMIT_EVENTS_INVALID");
    expect(refusal.message).not.toContain("private-descendant");
    expect(String(refusal)).not.toContain("private-descendant");
    expect(JSON.stringify(refusal)).not.toContain("private-descendant");
    expect(JSON.stringify({ ...refusal })).not.toContain("private-descendant");
    expect(refusal.diagnostics).toEqual({ resource: "folder", id: "private-descendant-a", relation: "parent" });
  });

  it.each<[string, () => Promise<Adapter>]>([
    ["memory", async () => memoryAdapter() as Adapter],
    ["PostgreSQL (PGlite) without a foreign key", () => pgliteFolders(false)],
  ])("deletes a cycle the application alone cascades, with one event per watched record (%s)", async (_name, makeDb) => {
    const db = await makeDb();
    const { app } = await serveCycle(db, "application", [recordEventsPlugin(["folder", "doc"])]);
    const deleted = await app.remove("f1", "folder");
    expect(deleted.body.result, JSON.stringify(deleted.body)).toMatchObject({ ok: true });
    expect(await folderIds(db)).toEqual([]);
    expect(await deletedRecords(db)).toEqual(["doc:d1", "doc:d2", "folder:f1", "folder:f2"]);
  });

  it("deletes a folder that is its own parent, and its children, under a database cascade with one event per doc", async () => {
    const db = await pgliteFolders(true);
    const app = await serveCleanup(db, [recordEventsPlugin(["doc"])], { schema: folderSchema("database") });
    const write = async (fields: Json) => {
      const res = await app.send("mutation", app.mutation(fields));
      expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
    };
    await write({ resource: "folder", operation: "insert", id: "f1", record: {} });
    await write({ resource: "folder", operation: "merge", id: "f1", record: { parentId: "f1" } });
    await write({ resource: "folder", operation: "insert", id: "f2", record: { parentId: "f1" } });
    await write({ resource: "folder", operation: "insert", id: "f3", record: { parentId: "f2" } });
    for (const n of [1, 2, 3]) await write({ resource: "doc", operation: "insert", id: `d${n}`, record: { folderId: `f${n}` } });
    const deleted = await app.remove("f1", "folder");
    expect(deleted.body.result, JSON.stringify(deleted.body)).toMatchObject({ ok: true });
    expect(await folderIds(db)).toEqual([]);
    expect(await deletedRecords(db)).toEqual(["doc:d1", "doc:d2", "doc:d3"]);
  });

  it.each<[string, () => Promise<Adapter>]>([
    ["memory", async () => memoryAdapter() as Adapter],
    ["PostgreSQL (PGlite) with ON DELETE CASCADE", () => pgliteFolders(true)],
  ])(
    "refuses a delete whose database cascade reaches a row without an id, on /mutation, /transact and /push (%s)",
    async (_name, makeDb) => {
      const db = await makeDb();
      const app = await serveCleanup(db, [recordEventsPlugin(["doc"])], { schema: folderSchema("database") });
      const inserted = await app.send("mutation", app.mutation({ resource: "folder", operation: "insert", id: "f1", record: {} }));
      expect(inserted.body.result?.ok, JSON.stringify(inserted.body)).toBe(true);
      // A child stored outside DataFn with an empty id: the traversal cannot
      // delete it on its own, but the database's cascade from f1 would.
      if (db.rawSql) {
        await db.rawSql.execute(`INSERT INTO "folder" (id, "__ns", "parentId") SELECT '', "__ns", 'f1' FROM "folder" WHERE id = 'f1'`);
      } else {
        // The memory adapter gives a row created without an id one, so clear it after.
        await db.create({ model: "folder", data: { id: "child", parentId: "f1" }, namespace: "datafn" } as any);
        await db.update({ model: "folder", where: [{ field: "id", operator: "eq", value: "child" }], data: { id: "" }, namespace: "datafn" } as any);
      }
      expect(await folderIds(db)).toEqual(["", "f1"]);
      const message = 'reaches a folder row without an id through relation "parent"';

      const refused = await app.send("mutation", { version: 1, clientId: "c", mutationId: "empty-id-m1", resource: "folder", operation: "delete", id: "f1" });
      expect(refused.body.result, JSON.stringify(refused.body)).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
      expect(String(refused.body.result.errors[0].message)).toContain(message);
      const transacted = await app.transact([{ resource: "folder", operation: "delete", id: "f1" }]);
      expect(transacted.body).toMatchObject({ ok: false, error: { code: "INTERNAL", details: { retryable: false } } });
      expect(String(transacted.body.error.message)).toContain(message);
      const pushed = await app.push([{ resource: "folder", operation: "delete", id: "f1" }]);
      expect(pushed.body.result.errors).toMatchObject([{ code: "MUTATION_FAILED", retryable: false }]);
      expect(String(pushed.body.result.errors[0].message)).toContain(message);

      expect(await folderIds(db)).toEqual(["", "f1"]);
      expect(await events(db)).toEqual([]);
    },
  );

  it.each<[string, () => Promise<Adapter>]>([
    ["memory", async () => memoryAdapter() as Adapter],
    ["PostgreSQL (PGlite)", () => pgliteParts()],
  ])(
    "tells apart resources whose name and id share a colon in a cascade, with one event each (%s)",
    async (_name, makeDb) => {
      const db = await makeDb();
      const app = await serveCleanup(db, [recordEventsPlugin(["part", "part:sub"])], { schema: partSchema });
      const write = async (fields: Json) => {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      };
      await write({ resource: "box", operation: "insert", id: "b1", record: {} });
      // "part" "sub:x" and "part:sub" "x" were both `part:sub:x` to the traversal.
      await write({ resource: "part", operation: "insert", id: "sub:x", record: { boxId: "b1" } });
      await write({ resource: "part:sub", operation: "insert", id: "x", record: { boxId: "b1" } });

      const deleted = await app.remove("b1", "box");
      expect(deleted.body.result, JSON.stringify(deleted.body)).toMatchObject({ ok: true });
      for (const model of ["part", "part:sub"]) {
        expect(await db.findMany({ model, where: [], namespace: "datafn" } as any)).toEqual([]);
      }
      expect((await events(db)).map((row) => JSON.parse(String(row.payload))).sort((a, b) => a.resource.localeCompare(b.resource)))
        .toEqual([{ resource: "part", id: "sub:x" }, { resource: "part:sub", id: "x" }]);
    },
  );

  it("deletes a database-cascaded cycle as before when commit events are not installed", async () => {
    const db = await pgliteFolders(true);
    const { app } = await serveCycle(db, "database", []);
    const deleted = await app.remove("f1", "folder");
    expect(deleted.body.result, JSON.stringify(deleted.body)).toMatchObject({ ok: true });
    expect(await folderIds(db)).toEqual([]);
  });
});

describe("DATA-54 commit events without transactions", () => {
  it("refuses deletes before any statement and leaves other writes working", async () => {
    const db = withoutTransactions(memoryAdapter() as Adapter);
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    await app.send("mutation", app.mutation({ resource: "note", operation: "insert", id: "note:1", record: { title: "n" } }));
    await app.attach("att:2", "obj-2", "note:1");

    const viaMutation = await app.remove("att:1");
    expect(viaMutation.body.result).toMatchObject({ ok: false, errors: [{ code: "DFQL_UNSUPPORTED", path: "operation" }] });
    // A note's cascade would reach a watched resource; deletes of any resource are refused.
    expect((await app.remove("note:1", "note")).body.result.errors[0].code).toBe("DFQL_UNSUPPORTED");
    const viaTransact = await app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }], false);
    expect(JSON.stringify(viaTransact.body)).toContain("DFQL_UNSUPPORTED");
    const viaAtomicTransact = await app.transact([
      { resource: "attachment", operation: "insert", id: "att:3", record: { objectId: "obj-3" } },
      { resource: "attachment", operation: "delete", id: "att:1" },
    ], true);
    expect(JSON.stringify(viaAtomicTransact.body)).toContain("DFQL_UNSUPPORTED");
    const viaPush = await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }]);
    expect(viaPush.body.result.errors[0]).toMatchObject({ code: "DFQL_UNSUPPORTED", retryable: false });

    expect(await attachmentIds(db)).toEqual(["att:1", "att:2"]);
    expect(await events(db)).toEqual([]);
  });

  it("does not remember a refused delete, so a replay applies it once transactions are available", async () => {
    const base = memoryAdapter() as Adapter;
    const refusing = await serveCleanup(withoutTransactions(base));
    for (const i of [1, 2, 3]) await refusing.attach(`att:${i}`, `obj-${i}`);
    const viaMutation = { version: 1, clientId: "c", mutationId: "replay-m", resource: "attachment", operation: "delete", id: "att:1" };
    const viaTransact = {
      atomic: false,
      steps: [{ mutation: { version: 1, clientId: "c", mutationId: "replay-t", resource: "attachment", operation: "delete", id: "att:2" } }],
    };
    const viaPush = {
      clientId: "client:push",
      mutations: [{ version: 1, clientId: "client:push", mutationId: "replay-p", resource: "attachment", operation: "delete", id: "att:3" }],
    };
    expect((await refusing.send("mutation", viaMutation)).body.result.errors[0].code).toBe("DFQL_UNSUPPORTED");
    expect(JSON.stringify((await refusing.send("transact", viaTransact)).body)).toContain("DFQL_UNSUPPORTED");
    expect((await refusing.send("push", viaPush)).body.result.errors[0].code).toBe("DFQL_UNSUPPORTED");

    // The same requests replayed once the host runs on an adapter with transactions.
    const app = await serveCleanup(base);
    const replayedMutation = await app.send("mutation", viaMutation);
    expect(replayedMutation.body.result, JSON.stringify(replayedMutation.body)).toMatchObject({ ok: true, deduped: false });
    const replayedTransact = await app.send("transact", viaTransact);
    expect(JSON.stringify(replayedTransact.body)).not.toContain("DFQL_UNSUPPORTED");
    const replayedPush = await app.send("push", viaPush);
    expect(replayedPush.body.result, JSON.stringify(replayedPush.body)).toMatchObject({ ok: true });
    expect(await attachmentIds(base)).toEqual([]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1", "obj-2", "obj-3"]);
  });

  it("deletes as before when commit events are not installed", async () => {
    const db = withoutTransactions(memoryAdapter() as Adapter);
    const app = await serveCleanup(db, []);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect(await attachmentIds(db)).toEqual([]);
  });
});

/**
 * Posts owned by a box, tagged through the watched join table `post_tags`
 * and labelled through the unwatched `post_labels`. An unrelate of `tags`
 * deletes a watched join row.
 */
const joinSchema = {
  resources: [
    { name: "box", version: 1, fields: [] },
    { name: "post", version: 1, fields: [{ name: "ownerId", type: "string", required: false, nullable: true }] },
    { name: "tag", version: 1, fields: [] },
    { name: "label", version: 1, fields: [] },
  ],
  relations: [
    { from: "post", to: "box", type: "many-one", relation: "owner", fkField: "ownerId" },
    { from: "post", to: "tag", type: "many-many", relation: "tags", joinTable: "post_tags" },
    { from: "post", to: "label", type: "many-many", relation: "labels", joinTable: "post_labels" },
  ],
};

describe("DATA-54 commit events and unrelate of a watched join table", () => {
  const rowsOf = async (db: Adapter, model: string) =>
    (await db.findMany({ model, where: [], namespace: "datafn" } as any)) as Array<Record<string, unknown>>;
  const failedRemembered = async (db: Adapter) => {
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = await db.internal.findMany("__datafn_idempotency", []);
    } catch {
      // No write was remembered at all.
    }
    return rows.map((row) => JSON.parse(String(row.result))).filter((result) => !result.ok);
  };
  /** Serves the join schema watching post_tags; post:1 is owned by box:1, tagged tag:1 and labelled label:1. */
  async function serveTagged(db: Adapter) {
    const app = await serveCleanup(db, [recordEventsPlugin(["post_tags"])], { schema: joinSchema });
    for (const fields of [
      { resource: "box", operation: "insert", id: "box:1", record: {} },
      { resource: "tag", operation: "insert", id: "tag:1", record: {} },
      { resource: "label", operation: "insert", id: "label:1", record: {} },
      { resource: "post", operation: "insert", id: "post:1", record: { ownerId: "box:1" } },
      { resource: "post", operation: "relate", id: "post:1", relations: { tags: "tag:1", labels: "label:1" } },
    ]) {
      const res = await app.send("mutation", app.mutation(fields));
      expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
    }
    expect(await rowsOf(db, "post_tags")).toHaveLength(1);
    return app;
  }

  it("refuses, without transactions, an unrelate that would delete a watched join row before any statement", async () => {
    const base = memoryAdapter() as Adapter;
    const db = withoutTransactions(base);
    const app = await serveTagged(db);
    // The owner link comes first: an unrelate that ran entry by entry would
    // clear it before reaching the watched join row.
    const unrelate = { resource: "post", operation: "unrelate", id: "post:1", relations: { owner: "box:1", tags: "tag:1" } };
    const viaMutation = { version: 1, clientId: "c", mutationId: "unrelate-m", ...unrelate };
    const viaTransact = { atomic: false, steps: [{ mutation: { version: 1, clientId: "c", mutationId: "unrelate-t", ...unrelate } }] };
    const viaPush = { clientId: "client:push", mutations: [{ version: 1, clientId: "client:push", mutationId: "unrelate-p", ...unrelate }] };

    const refused = await app.send("mutation", viaMutation);
    expect(refused.body.result).toMatchObject({ ok: false, errors: [{ code: "DFQL_UNSUPPORTED", path: "operation", retryable: false }] });
    expect(String(refused.body.result.errors[0].message)).toContain("unrelates of a watched join table");
    const transacted = await app.send("transact", viaTransact);
    expect(JSON.stringify(transacted.body)).toContain("DFQL_UNSUPPORTED");
    const pushed = await app.send("push", viaPush);
    expect(pushed.body.result.errors).toMatchObject([{ code: "DFQL_UNSUPPORTED", path: "operation", retryable: false }]);

    // Nothing was written: the owner link and the join row are both kept.
    expect((await rowsOf(db, "post"))[0]?.ownerId).toBe("box:1");
    expect(await rowsOf(db, "post_tags")).toHaveLength(1);
    expect(await events(db)).toEqual([]);
    expect(await failedRemembered(base)).toEqual([]);

    // An unrelate that removes no watched row keeps working.
    const unlabelled = await app.send("mutation", app.mutation({ resource: "post", operation: "unrelate", id: "post:1", relations: { labels: "label:1" } }));
    expect(unlabelled.body.result, JSON.stringify(unlabelled.body)).toMatchObject({ ok: true });
    expect(await rowsOf(db, "post_labels")).toEqual([]);

    // The refused request applies once the host runs on an adapter with transactions.
    const withTransactions = await serveCleanup(base, [recordEventsPlugin(["post_tags"])], { schema: joinSchema });
    const applied = await withTransactions.send("mutation", viaMutation);
    expect(applied.body.result, JSON.stringify(applied.body)).toMatchObject({ ok: true });
    expect(applied.body.result.deduped).not.toBe(true);
    expect((await rowsOf(base, "post"))[0]?.ownerId ?? null).toBeNull();
    expect(await rowsOf(base, "post_tags")).toEqual([]);
    expect((await deletedRecords(base)).map((record) => record.split(":")[0])).toEqual(["post_tags"]);
  });

  it("applies, without transactions, an unrelate whose watched join relation names no target", async () => {
    const db = withoutTransactions(memoryAdapter() as Adapter);
    const app = await serveTagged(db);
    const res = await app.send("mutation", app.mutation({
      resource: "post", operation: "unrelate", id: "post:1", relations: { owner: "box:1", tags: [] },
    }));
    expect(res.body.result, JSON.stringify(res.body)).toMatchObject({ ok: true });
    expect((await rowsOf(db, "post"))[0]?.ownerId ?? null).toBeNull();
    expect(await rowsOf(db, "post_tags")).toHaveLength(1);
    expect(await events(db)).toEqual([]);
  });

  it("reports a commit-event refusal on a watched join-row unrelate like a delete's: its message, not retryable, not remembered", async () => {
    const base = memoryAdapter() as Adapter;
    let cutShort = true;
    const truncating = interceptInternal(base, async (method, table, args, call) => {
      if (cutShort && method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
        const [row] = args;
        return call({ ...row, payload: String(row.payload).slice(0, 10) });
      }
      return call(...args);
    });
    const app = await serveTagged(truncating);
    const message = "did not store the commit event's payload as written";
    const unrelate = { resource: "post", operation: "unrelate", id: "post:1", relations: { tags: "tag:1" } };
    const replay = () => app.send("mutation", { version: 1, clientId: "c", mutationId: "unrelate-mismatch-m1", ...unrelate });

    const refused = await replay();
    expect(refused.body.result, JSON.stringify(refused.body)).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
    expect(String(refused.body.result.errors[0].message)).toContain(message);
    const transacted = await app.transact([unrelate]);
    expect(transacted.body).toMatchObject({ ok: false, error: { code: "INTERNAL", details: { retryable: false } } });
    expect(String(transacted.body.error.message)).toContain(message);
    const pushed = await app.push([unrelate]);
    expect(pushed.body.result.errors).toMatchObject([{ code: "MUTATION_FAILED", retryable: false }]);
    expect(String(pushed.body.result.errors[0].message)).toContain(message);
    expect(await rowsOf(base, "post_tags")).toHaveLength(1);
    expect(await events(base)).toEqual([]);
    expect(await failedRemembered(base)).toEqual([]);

    // Once the column holds the payload, the same mutation applies.
    cutShort = false;
    const applied = await replay();
    expect(applied.body.result, JSON.stringify(applied.body)).toMatchObject({ ok: true });
    expect(applied.body.result.deduped).not.toBe(true);
    expect(await rowsOf(base, "post_tags")).toEqual([]);
    expect(await events(base)).toHaveLength(1);
  });
});

/**
 * `db` as a server sees it when the process stops after a write commits but
 * before its result is stored outside the write's transaction: every
 * idempotency record written outside a transaction is lost, and those written
 * inside one are kept.
 */
function losingResultsStoredAfterCommit(db: Adapter): Adapter {
  const internal = new Proxy(db.internal as any, {
    get(target, method) {
      const value = Reflect.get(target, method, target);
      if (typeof value !== "function") return value;
      return (table: string, ...args: any[]) =>
        table === "__datafn_idempotency" && (method === "create" || method === "update")
          ? Promise.resolve(method === "update" ? 0 : undefined)
          : value.call(target, table, ...args);
    },
  });
  return new Proxy(db as any, {
    get(target, key) {
      if (key === "internal") return internal;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Adapter;
}

describe.each(variants)("DATA-54 commit events and a replay after a stop between commit and its stored result (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  type App = Awaited<ReturnType<typeof serveCleanup>>;
  const restDelete = async (app: App, id: string, mutationId: string) => {
    const res = await app.server.router.handle(
      new Request(`http://localhost/datafn/resources/attachment/${encodeURIComponent(id)}?clientId=c&mutationId=${encodeURIComponent(mutationId)}`, { method: "DELETE" }),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };
  // Each sends the same delete of att:1 every time it is called, and returns its result.
  const deletes: Array<[string, (app: App, mutationId: string) => Promise<Json>]> = [
    ["/mutation", async (app, mutationId) =>
      (await app.send("mutation", app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }))).body.result],
    ["/mutation with a guard", async (app, mutationId) =>
      (await app.send("mutation", app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId, if: { objectId: "obj-1" } }))).body.result],
    ["REST DELETE", async (app, mutationId) => { const res = await restDelete(app, "att:1", mutationId); return res.body.result ?? res; }],
    ["/transact (atomic: false)", async (app, mutationId) =>
      (await app.send("transact", { atomic: false, steps: [{ mutation: app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }) }] })).body.result.results[0]],
    ["/transact", async (app, mutationId) =>
      (await app.send("transact", { steps: [{ mutation: app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }) }] })).body.result.results[0]],
    ["/push", async (app, mutationId) => {
      const body = (await app.send("push", {
        clientId: "c",
        mutations: [{ version: 1, clientId: "c", mutationId, resource: "attachment", operation: "delete", id: "att:1" }],
      })).body;
      return { ok: body.result?.applied?.includes(mutationId) === true, errors: body.result?.errors ?? [] };
    }],
  ];

  it.each(deletes)("%s: the replay is settled by the result stored with the write, keeping a record recreated under the same id", async (_route, remove) => {
    const db = await makeDb();
    const app = await serveCleanup(losingResultsStoredAfterCommit(db), undefined, { rest: true });
    await app.attach("att:1", "obj-1");
    const mutationId = `replayed-delete-${Math.random().toString(36).slice(2)}`;

    const first = await remove(app, mutationId);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(await attachmentIds(db)).toEqual([]);
    // The id is used again, for a record that references another object.
    await app.attach("att:1", "obj-2");

    const replayed = await remove(app, mutationId);
    expect(replayed.ok, JSON.stringify(replayed)).toBe(true);
    expect(await attachmentIds(db)).toEqual(["att:1"]);
    expect(objectIdsOf(await events(db))).toEqual(["obj-1"]);
  });

  it("keeps storing the result after commit for a store that cannot bind to the write's transaction", async () => {
    const proto = DbIdempotencyStore.prototype as any;
    const withDb = proto.withDb;
    proto.withDb = undefined;
    try {
      const db = await makeDb();
      const app = await serveCleanup(losingResultsStoredAfterCommit(db));
      await app.attach("att:1", "obj-1");
      const mutationId = `replayed-delete-${Math.random().toString(36).slice(2)}`;
      expect((await deletes[0][1](app, mutationId)).ok).toBe(true);
      await app.attach("att:1", "obj-2");

      // Nothing was stored with the write, so the replay runs it again: the
      // window the guide describes for such a store.
      expect((await deletes[0][1](app, mutationId)).ok).toBe(true);
      expect(await attachmentIds(db)).toEqual([]);
      expect(objectIdsOf(await events(db))).toEqual(["obj-1", "obj-2"]);
    } finally {
      proto.withDb = withDb;
    }
  });

  it("/transact rolls the delete back when the store bound to its transaction silently drops the result", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    const proto = DbIdempotencyStore.prototype as any;
    const set = proto.set;
    // The store logs and swallows a failed write, as on MySQL, where the
    // transaction survives the failed statement. An atomic /transact writes
    // its result only inside its transaction.
    proto.set = async () => {};
    try {
      const mutationId = `dropped-receipt-${Math.random().toString(36).slice(2)}`;
      const res = await app.send("transact", {
        steps: [{ mutation: app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }) }],
      });
      expect(res.body.ok === true && res.body.result?.results?.[0]?.ok === true, JSON.stringify(res.body)).toBe(false);
      expect(await attachmentIds(db)).toEqual(["att:1"]);
      expect(await events(db)).toEqual([]);
    } finally {
      proto.set = set;
    }
  });

  it("stores the result once, with the write, so a replay without a stop is deduplicated", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    const mutationId = `replayed-delete-${Math.random().toString(36).slice(2)}`;
    expect((await deletes[0][1](app, mutationId)).ok).toBe(true);
    await app.attach("att:1", "obj-2");
    const replayed = await app.send("mutation", app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }));
    expect(replayed.body.result).toMatchObject({ ok: true, deduped: true });
    expect(await attachmentIds(db)).toEqual(["att:1"]);
    expect(objectIdsOf(await events(db))).toEqual(["obj-1"]);
  });
});

describe.each(variants)("DATA-54 commit events and a transient failure storing the event or result (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  type App = Awaited<ReturnType<typeof serveCleanup>>;
  type Outcome = { ok: boolean; deduped?: boolean; retryable?: boolean };
  // Each sends the same delete of att:1 under `mutationId`, and returns what the client sees.
  const deletes: Array<[string, (app: App, mutationId: string) => Promise<Outcome>]> = [
    ["/mutation", async (app, mutationId) => {
      const result = (await app.send("mutation", app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }))).body.result;
      return { ok: result.ok === true, deduped: result.deduped, retryable: result.errors?.[0]?.retryable };
    }],
    ["/transact", async (app, mutationId) => {
      const body = (await app.send("transact", {
        steps: [{ mutation: app.mutation({ resource: "attachment", operation: "delete", id: "att:1", mutationId }) }],
      })).body;
      const step = body.result?.results?.[0];
      return { ok: body.ok === true && body.result?.ok === true, deduped: step?.deduped, retryable: body.error?.details?.retryable };
    }],
    ["/push", async (app, mutationId) => {
      const result = (await app.send("push", {
        clientId: "c",
        mutations: [{ version: 1, clientId: "c", mutationId, resource: "attachment", operation: "delete", id: "att:1" }],
      })).body.result;
      return { ok: result?.applied?.includes(mutationId) === true, retryable: result?.errors?.[0]?.retryable };
    }],
  ];
  /** Stored idempotency results that name `mutationId`. */
  const receipts = async (db: Adapter, mutationId: string) =>
    (await db.internal.findMany("__datafn_idempotency", [])).filter((row: any) => String(row.result).includes(mutationId));

  it.each(deletes)("%s: a failed outbox insert is retryable and not stored, and the same request applies after recovery", async (_route, remove) => {
    const base = await makeDb();
    let failNext = false;
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (failNext && method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
        failNext = false;
        throw Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), { code: "ER_LOCK_DEADLOCK" });
      }
      return call(...args);
    });
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    const mutationId = `transient-enqueue-${Math.random().toString(36).slice(2)}`;

    failNext = true;
    const failed = await remove(app, mutationId);
    expect(failed, JSON.stringify(failed)).toMatchObject({ ok: false, retryable: true });
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);
    expect(await receipts(base, mutationId)).toEqual([]);

    const retried = await remove(app, mutationId);
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    expect(retried.deduped).toBeFalsy();
    expect(await attachmentIds(base)).toEqual([]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
    expect(await receipts(base, mutationId)).toHaveLength(1);
  });

  it.each(deletes)("%s: a result the store dropped inside the write is retryable and not stored, and the same request applies after recovery", async (_route, remove) => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    const mutationId = `dropped-receipt-${Math.random().toString(36).slice(2)}`;
    const proto = DbIdempotencyStore.prototype as any;
    const set = proto.set;
    // The store logs and swallows its first failed write of this request's
    // result, as on MySQL after a lock-wait timeout.
    let dropNext = true;
    proto.set = async function (this: unknown, clientId: string, id: string, ...rest: unknown[]) {
      if (dropNext && id === mutationId) {
        dropNext = false;
        return;
      }
      return set.call(this, clientId, id, ...rest);
    };
    try {
      const failed = await remove(app, mutationId);
      expect(failed, JSON.stringify(failed)).toMatchObject({ ok: false, retryable: true });
      expect(dropNext).toBe(false);
      expect(await attachmentIds(db)).toEqual(["att:1"]);
      expect(await events(db)).toEqual([]);
      expect(await receipts(db, mutationId)).toEqual([]);

      const retried = await remove(app, mutationId);
      expect(retried.ok, JSON.stringify(retried)).toBe(true);
      expect(retried.deduped).toBeFalsy();
      expect(await attachmentIds(db)).toEqual([]);
      expect(objectIdsOf(await events(db))).toEqual(["obj-1"]);
      expect(await receipts(db, mutationId)).toHaveLength(1);
    } finally {
      proto.set = set;
    }
  });

  it("keeps a failed enqueue retryable when the hook rethrows it wrapped in its own error", async () => {
    const base = await makeDb();
    let failNext = false;
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (failNext && method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
        failNext = false;
        throw new Error("Connection lost: The server closed the connection.");
      }
      return call(...args);
    });
    const app = await serveCleanup(db, [datafnCommitEventsPlugin({
      resources: ["attachment"],
      async onDelete(ctx) {
        try {
          await ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId: String(ctx.record.objectId) } });
        } catch (error) {
          throw new Error(`cleanup not scheduled: ${String(error)}`);
        }
      },
    })]);
    await app.attach("att:1", "obj-1");
    const mutationId = `wrapped-enqueue-${Math.random().toString(36).slice(2)}`;

    failNext = true;
    expect(await deletes[0][1](app, mutationId)).toMatchObject({ ok: false, retryable: true });
    expect(await receipts(base, mutationId)).toEqual([]);
    expect((await deletes[0][1](app, mutationId)).ok).toBe(true);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
  });
});

describe("DATA-54 commit event contract", () => {
  it("validates the plugin and finds it among the server plugins", () => {
    expect(() => datafnCommitEventsPlugin({ resources: [], onDelete: () => {} })).toThrow(DatafnCommitEventsError);
    expect(() => datafnCommitEventsPlugin({ resources: ["a"] } as any)).toThrow(/onDelete/);
    const plugin = attachmentCleanupPlugin();
    expect(getDatafnCommitEventsConfig([{ name: "other", runsOn: ["server"] }, plugin])?.resources).toEqual(["attachment"]);
    expect(getDatafnCommitEventsConfig([])).toBeNull();
  });

  it("keeps capture out of the package's public API until delivery ships: no export, and a forged plugin is ignored", async () => {
    const pkg = (await import("../src/index.js")) as Record<string, unknown>;
    for (const name of [
      "datafnCommitEventsPlugin",
      "drainCommitEvents",
      "takeCommitEventFence",
      "ensureCommitEventTables",
      "getDatafnCommitEventsConfig",
      "DATAFN_COMMIT_EVENTS_CAPABILITY",
    ]) {
      expect(pkg[name], name).toBeUndefined();
    }
    // A host cannot mint the capability: a plugin carrying the registered
    // symbol is not commit events, so its deletes neither take the fence
    // nor call its hook.
    let called = 0;
    const forged = {
      name: "forged-commit-events",
      runsOn: ["server"],
      [Symbol.for("datafn.commit-events")]: { resources: ["attachment"], onDelete: () => void (called += 1) },
    };
    expect(getDatafnCommitEventsConfig([forged as never])).toBeNull();
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db, [forged]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect(called).toBe(0);
    expect(await events(db)).toEqual([]);
    expect(await attachmentIds(db)).toEqual([]);
  });

  it("refuses a second commit events plugin when the server starts", async () => {
    const second = datafnCommitEventsPlugin({ resources: ["note"], onDelete: () => {} });
    expect(() => getDatafnCommitEventsConfig([attachmentCleanupPlugin(), second])).toThrow(/only one commit events plugin/);
    await expect(serveCleanup(memoryAdapter() as Adapter, [attachmentCleanupPlugin(), second]))
      .rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
  });

  it("never leaves an enqueue rejection unhandled, while the hook awaits other work or after it returned", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const base = memoryAdapter() as Adapter;
      const truncating = interceptInternal(base, async (method, table, args, call) => {
        if (method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
          const [row] = args;
          return call({ ...row, payload: String(row.payload).slice(0, -1) });
        }
        return call(...args);
      });
      let late: ((event: any) => Promise<string>) | undefined;
      const app = await serveCleanup(truncating, [
        datafnCommitEventsPlugin({
          resources: ["attachment"],
          async onDelete(ctx) {
            late = ctx.enqueueCommitEvent;
            // Not awaited: it rejects while the hook waits on a timer.
            void ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: 1234 });
            await new Promise((done) => setTimeout(done, 30));
          },
        }),
      ]);
      await app.attach("att:1", "obj-1");
      expect((await app.remove("att:1")).body.result.ok).toBe(false);
      expect((await app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result?.ok).not.toBe(true);
      expect((await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result.ok).toBe(false);
      // Called after its hook returned, and never awaited.
      void late!({ type: EVENT_TYPE });
      await new Promise((done) => setTimeout(done, 30));
      expect(await attachmentIds(base)).toEqual(["att:1"]);
      expect(await events(base)).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects an enqueue after its hook returned and an invalid event", async () => {
    const db = memoryAdapter() as Adapter;
    let late: ((event: any) => Promise<string>) | undefined;
    const app = await serveCleanup(db, [
      datafnCommitEventsPlugin({
        resources: ["attachment"],
        onDelete(ctx) {
          late = ctx.enqueueCommitEvent;
        },
      }),
    ]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    await expect(late!({ type: EVENT_TYPE })).rejects.toThrow(/after its onDelete hook returned/);

    const invalid = await serveCleanup(db, [
      datafnCommitEventsPlugin({
        resources: ["attachment"],
        async onDelete(ctx) {
          await ctx.enqueueCommitEvent({ type: "" });
        },
      }),
    ]);
    await invalid.attach("att:2", "obj-2");
    expect((await invalid.remove("att:2")).body.result.ok).toBe(false);
    expect(await attachmentIds(db)).toEqual(["att:2"]);
  });

  it("refuses Drizzle on MySQL, whose internal reads it cannot use, when the server starts", async () => {
    const drizzleMysql = new Proxy(memoryAdapter() as any, {
      get(target, key) {
        if (key === "id") return "drizzle";
        if (key === "capabilities") {
          return {
            ...target.capabilities,
            transactions: { supported: true, nested: false },
            operations: { ...target.capabilities?.operations, returning: false },
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Adapter;
    await expect(serveCleanup(drizzleMysql)).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER" });
    // Without the plugin the server starts as before.
    await expect(serveCleanup(drizzleMysql, [])).resolves.toBeTruthy();
  });

  it("converges when another process creates the commit-event tables at the same moment", async () => {
    const base = memoryAdapter() as Adapter;
    const raced = new Set<string>();
    const db = interceptInternal(base, async (method, table, args, call) => {
      const value = await call(...args);
      const commitEventTable = table === COMMIT_EVENT_OUTBOX_TABLE || table === COMMIT_EVENT_FENCE_TABLE;
      if (method === "ensureTable" && commitEventTable && !raced.has(table)) {
        // The other process's CREATE TABLE IF NOT EXISTS won; PostgreSQL fails this one.
        raced.add(table);
        throw new Error(`duplicate key value violates unique constraint "pg_type_typname_nsp_index" (${table})`);
      }
      return value;
    });
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    const removed = await app.remove("att:1");
    expect(removed.body.result, JSON.stringify(removed.body)).toMatchObject({ ok: true });
    expect([...raced].sort()).toEqual([COMMIT_EVENT_FENCE_TABLE, COMMIT_EVENT_OUTBOX_TABLE]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
  });

  it("refuses the delete on /mutation and /push, leaving no event and nothing remembered, when the database cuts the payload short", async () => {
    const base = memoryAdapter() as Adapter;
    let cutShort = true;
    const truncating = interceptInternal(base, async (method, table, args, call) => {
      if (cutShort && method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
        const [row] = args;
        return call({ ...row, payload: String(row.payload).slice(0, 10) });
      }
      return call(...args);
    });
    const app = await serveCleanup(truncating);
    await app.attach("att:1", "obj-1");
    const message = "did not store the commit event's payload as written";
    const replay = () => app.send("mutation", { version: 1, clientId: "c", mutationId: "mismatch-m1", resource: "attachment", operation: "delete", id: "att:1" });

    const removed = await replay();
    expect(removed.body.result, JSON.stringify(removed.body)).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
    expect(String(removed.body.result.errors[0].message)).toContain(message);
    const pushed = await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }]);
    expect(pushed.body.result.errors).toMatchObject([{ code: "MUTATION_FAILED", retryable: false }]);
    expect(String(pushed.body.result.errors[0].message)).toContain(message);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);
    // Neither refusal is remembered for idempotency.
    const remembered = (await base.internal.findMany("__datafn_idempotency", [])).map((row) => JSON.parse(String(row.result)));
    expect(remembered.filter((result) => !result.ok)).toEqual([]);

    // Once the column holds the payload, the same mutation applies.
    cutShort = false;
    const applied = await replay();
    expect(applied.body.result, JSON.stringify(applied.body)).toMatchObject({ ok: true });
    expect(applied.body.result.deduped).not.toBe(true);
    expect(await attachmentIds(base)).toEqual([]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
  });

  it("keeps look-alike namespaces' fences apart: each has its own row, and a fence locks only its own", async () => {
    const base = memoryAdapter() as Adapter;
    const db = foldingCollation(base);
    for (const namespace of ["tenant-a", ...LOOK_ALIKES]) await ensureCommitEventTables(db, namespace);
    const rows = await base.internal.findMany(COMMIT_EVENT_FENCE_TABLE, []);
    expect(rows.map((row) => row.namespace).sort()).toEqual(["tenant-a", ...LOOK_ALIKES].sort());
    const tokens = new Map(rows.map((row) => [String(row.namespace), String(row.token)]));
    await db.transaction(async (tx) => takeCommitEventFence(tx as unknown as Adapter, "Tenant-A"));
    const changed = (await base.internal.findMany(COMMIT_EVENT_FENCE_TABLE, []))
      .filter((row) => tokens.get(String(row.namespace)) !== String(row.token))
      .map((row) => row.namespace);
    expect(changed).toEqual(["Tenant-A"]);
  });

  it.each(["id", "namespace", "namespace_key", "type", "resource", "record_id", "state"])(
    "fails the delete, leaving no event, when the database stores the event's %s differently",
    async (column) => {
      const base = memoryAdapter() as Adapter;
      const truncating = interceptInternal(base, async (method, table, args, call) => {
        if (method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
          const [row] = args;
          // A cut-short column, or (for the id) a trigger that assigns another.
          const changed = column === "id" ? `${row.id}-changed` : String(row[column]).slice(0, 3);
          return call({ ...row, [column]: changed });
        }
        return call(...args);
      });
      const app = await serveCleanup(truncating);
      await app.attach("att:1", "obj-1");
      expect((await app.remove("att:1")).body.result.ok).toBe(false);
      expect(await attachmentIds(base)).toEqual(["att:1"]);
      expect(await events(base)).toEqual([]);
    },
  );

  it("refuses a namespace that is not well-formed, which would share its key with U+FFFD", async () => {
    const lone = "t-\uD800";
    const replacement = "t-\uFFFD";
    expect(() => commitEventNamespaceKey(lone)).toThrow(DatafnCommitEventsError);
    const db = memoryAdapter() as Adapter;
    await expect(ensureCommitEventTables(db, lone)).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
    await expect(db.transaction(async (tx) => takeCommitEventFence(tx as unknown as Adapter, lone)))
      .rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
    // Deletes in the ill-formed namespace fail on every route, enqueueing nothing.
    await db.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: lone } as any);
    const bad = await serveCleanup(db, undefined, { tenant: lone });
    expect((await bad.remove("att:1")).body.result.ok).toBe(false);
    expect((await bad.transact([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result?.ok).not.toBe(true);
    const pushed = await bad.push([{ resource: "attachment", operation: "delete", id: "att:1" }]);
    expect(pushed.status).not.toBe(500);
    expect(pushed.body.result).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
    expect(await events(db)).toEqual([]);

    // The lone surrogate's lossy UTF-8 key is U+FFFD's, which is why it is
    // refused; the U+FFFD namespace stores its event under its own key.
    const lossy = createHash("sha256").update(lone, "utf8").digest("hex");
    expect(lossy).toBe(commitEventNamespaceKey(replacement));
    const good = await serveCleanup(db, undefined, { tenant: replacement });
    await good.attach("att:2", "obj-2");
    expect((await good.remove("att:2")).body.result.ok).toBe(true);
    expect(await events(db)).toMatchObject([{ namespace: replacement, namespace_key: commitEventNamespaceKey(replacement) }]);
  });

  /**
   * The memory adapter presented as MySQL: its raw SQL answers the catalog
   * reads DataFn makes on MySQL, reporting `engines` for the commit-event
   * tables, and counts the engine reads.
   */
  function asMysql(engines: Record<string, string>) {
    const base = memoryAdapter() as Adapter;
    const reads = { engine: 0 };
    const rawSql = {
      dialect: "mysql" as const,
      async query(sql: string, params: readonly unknown[] = []) {
        if (/information_schema\.TABLES/i.test(sql)) {
          reads.engine += 1;
          return params.map((table) => ({ table_name: table, engine: engines[String(table)] ?? "InnoDB" }));
        }
        // __datafn_changes already has its late columns.
        if (/information_schema\.columns/i.test(sql)) return [{ present: 1 }];
        return [];
      },
      async execute() {},
    };
    const db = new Proxy(base, {
      get(target, prop) {
        if (prop === "rawSql") return rawSql;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Adapter;
    return { db, base, reads };
  }

  it.each([
    [COMMIT_EVENT_OUTBOX_TABLE, "MyISAM"],
    [COMMIT_EVENT_FENCE_TABLE, "MyISAM"],
    [COMMIT_EVENT_FENCE_TABLE, "MEMORY"],
  ])("refuses deletes on MySQL while %s uses %s, deleting nothing", async (table, engine) => {
    const { db, base } = asMysql({ [table]: engine });
    await base.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: "datafn" } as any);
    const app = await serveCleanup(db);
    const removed = await app.remove("att:1");
    expect(removed.body.result.ok).toBe(false);
    expect((await app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result?.ok).not.toBe(true);
    const pushed = await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }]);
    expect(pushed.status).not.toBe(500);
    expect(pushed.body.result).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
    expect(String(pushed.body.result.errors[0].message)).toContain(`${table} uses ${engine}`);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);

    await expect(ensureCommitEventTables(db, "datafn")).rejects.toThrow(`${table} uses ${engine}`);
  });

  const idempotencyRows = async (db: Adapter) => {
    try {
      return await db.internal.findMany("__datafn_idempotency", []);
    } catch {
      return [];
    }
  };

  it.each([
    ["unguarded", {}],
    ["guarded", { if: { objectId: "obj-1" } }],
  ])("does not store a /mutation engine refusal for idempotency (%s), so the same mutation applies after the fix", async (_path, guard) => {
    const engines: Record<string, string> = { [COMMIT_EVENT_OUTBOX_TABLE]: "MyISAM" };
    const { db, base } = asMysql(engines);
    await base.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: "datafn" } as any);
    const app = await serveCleanup(db);
    const replay = () => app.send("mutation", {
      version: 1,
      clientId: "c",
      mutationId: "m1",
      resource: "attachment",
      operation: "delete",
      id: "att:1",
      ...guard,
    });

    const refused = await replay();
    expect(refused.body.result).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
    expect(String(refused.body.result.errors[0].message)).toContain(`${COMMIT_EVENT_OUTBOX_TABLE} uses MyISAM`);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);
    // Nothing is stored for the refusal, so no later reading of the store
    // (or change to which results it replays) can return it.
    expect(await idempotencyRows(base)).toEqual([]);

    // ALTER TABLE ... ENGINE = InnoDB, then the client replays the same mutation.
    engines[COMMIT_EVENT_OUTBOX_TABLE] = "InnoDB";
    const applied = await replay();
    expect(applied.body.result, JSON.stringify(applied.body)).toMatchObject({ ok: true });
    expect(applied.body.result.deduped).not.toBe(true);
    expect(await attachmentIds(base)).toEqual([]);
    expect(await events(base)).toHaveLength(1);
    // Now the success is what a further replay returns.
    expect((await replay()).body.result).toMatchObject({ ok: true, deduped: true });
    expect(await events(base)).toHaveLength(1);
    expect(await idempotencyRows(base)).toHaveLength(1);
  });

  it("names the table and engine in a /transact engine refusal, and the same request applies after the fix", async () => {
    const engines: Record<string, string> = { [COMMIT_EVENT_FENCE_TABLE]: "MyISAM" };
    const { db, base } = asMysql(engines);
    await base.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: "datafn" } as any);
    const app = await serveCleanup(db);
    const body = {
      atomic: true,
      steps: [{ mutation: { version: 1, clientId: "c", mutationId: "t1", resource: "attachment", operation: "delete", id: "att:1" } }],
    };

    const refused = await app.send("transact", body);
    expect(refused.body).toMatchObject({ ok: false, error: { code: "INTERNAL", details: { retryable: false } } });
    expect(String(refused.body.error.message)).toContain(`${COMMIT_EVENT_FENCE_TABLE} uses MyISAM`);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);

    engines[COMMIT_EVENT_FENCE_TABLE] = "InnoDB";
    expect((await app.send("transact", body)).body.result).toMatchObject({ ok: true });
    expect(await attachmentIds(base)).toEqual([]);
    expect(await events(base)).toHaveLength(1);
  });

  it("accepts InnoDB in any letter case on MySQL, reading the catalog once per adapter", async () => {
    const { db, base, reads } = asMysql({ [COMMIT_EVENT_OUTBOX_TABLE]: "InnoDB", [COMMIT_EVENT_FENCE_TABLE]: "innodb" });
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    await app.attach("att:2", "obj-2");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect((await app.transact([{ resource: "attachment", operation: "delete", id: "att:2" }])).body.result?.ok).toBe(true);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1", "obj-2"]);
    expect(await attachmentIds(base)).toEqual([]);
    expect(reads.engine).toBe(1);
  });

  it("closes enqueue when a synchronous hook returns: a microtask it queued persists nothing", async () => {
    const db = memoryAdapter() as Adapter;
    const late: Array<Promise<string>> = [];
    const app = await serveCleanup(db, [
      datafnCommitEventsPlugin({
        resources: ["attachment"],
        onDelete(ctx) {
          queueMicrotask(() => {
            const enqueued = ctx.enqueueCommitEvent({ type: EVENT_TYPE });
            enqueued.catch(() => {});
            late.push(enqueued);
          });
        },
      }),
    ]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect(late).toHaveLength(1);
    await expect(late[0]).rejects.toThrow(/after its onDelete hook returned/);
    expect(await events(db)).toEqual([]);
  });

  it("pins an async hook's enqueue cutoff: its own microtask is stored with the write, its timer rejects", async () => {
    const db = memoryAdapter() as Adapter;
    const late: Array<Promise<string>> = [];
    const app = await serveCleanup(db, [
      datafnCommitEventsPlugin({
        resources: ["attachment"],
        // No await: the returned promise has settled before DataFn awaits it.
        async onDelete(ctx) {
          const objectId = String(ctx.record.objectId);
          queueMicrotask(() => {
            late.push(ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId, via: "microtask" } }));
          });
          setTimeout(() => {
            const enqueued = ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId, via: "timer" } });
            enqueued.catch(() => {});
            late.push(enqueued);
          }, 0);
        },
      }),
    ]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    await new Promise((done) => setTimeout(done, 20));
    expect(late).toHaveLength(2);
    await expect(late[0]).resolves.toEqual(expect.any(String));
    await expect(late[1]).rejects.toThrow(/after its onDelete hook returned/);
    const stored = await events(db);
    expect(stored.map((row) => JSON.parse(String(row.payload)).via)).toEqual(["microtask"]);
  });

  it.each([
    ["catches the rejection", "caught"],
    ["does not wait for it", "unawaited"],
  ] as const)("fails the delete when an enqueue fails and the hook %s, on /mutation, /transact and /push", async (_name, mode) => {
    const base = memoryAdapter() as Adapter;
    const truncating = interceptInternal(base, async (method, table, args, call) => {
      if (method === "create" && table === COMMIT_EVENT_OUTBOX_TABLE) {
        const [row] = args;
        // Still JSON once cut short: "1234" stored as "123".
        return call({ ...row, payload: String(row.payload).slice(0, -1) });
      }
      return call(...args);
    });
    const swallowing = datafnCommitEventsPlugin({
      resources: ["attachment"],
      async onDelete(ctx) {
        const enqueued = ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: 1234 });
        if (mode === "caught") await enqueued.catch(() => undefined);
      },
    });
    const app = await serveCleanup(truncating, [swallowing]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(false);
    expect((await app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result?.ok).not.toBe(true);
    expect((await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result.ok).toBe(false);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    expect(await events(base)).toEqual([]);
  });

  it("reports a fence that could not be taken as retryable and does not remember it, on /mutation, /transact and /push", async () => {
    const base = memoryAdapter() as Adapter;
    let failFence = 0;
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (method === "update" && table === COMMIT_EVENT_FENCE_TABLE && failFence > 0) {
        failFence -= 1;
        // What a writer that waited for the fence gets under PostgreSQL REPEATABLE READ.
        throw Object.assign(new Error("could not serialize access due to concurrent update"), { code: "40001" });
      }
      return call(...args);
    });
    const app = await serveCleanup(db);
    for (const i of [1, 2, 3]) await app.attach(`att:${i}`, `obj-${i}`);
    const viaMutation = app.mutation({ resource: "attachment", operation: "delete", id: "att:1" });
    const viaTransact = { atomic: true, steps: [{ mutation: app.mutation({ resource: "attachment", operation: "delete", id: "att:2" }) }] };
    const viaPush = {
      clientId: "client:push",
      mutations: [{ version: 1, clientId: "client:push", mutationId: `fence-p-${Date.now()}`, resource: "attachment", operation: "delete", id: "att:3" }],
    };

    failFence = 1;
    const mutation = await app.send("mutation", viaMutation);
    expect(mutation.body.result.errors[0]).toMatchObject({ code: "INTERNAL", retryable: true });
    failFence = 1;
    const transact = await app.send("transact", viaTransact);
    expect(JSON.stringify(transact.body)).toContain('"retryable":true');
    failFence = 1;
    const push = await app.send("push", viaPush);
    expect(push.body.result.errors[0]).toMatchObject({ retryable: true });
    expect(await attachmentIds(base)).toEqual(["att:1", "att:2", "att:3"]);
    expect(await events(base)).toEqual([]);

    // The same requests replayed apply the deletes once.
    expect((await app.send("mutation", viaMutation)).body.result).toMatchObject({ ok: true, deduped: false });
    expect((await app.send("transact", viaTransact)).body.result).toMatchObject({ ok: true });
    expect((await app.send("push", viaPush)).body.result).toMatchObject({ ok: true });
    expect(await attachmentIds(base)).toEqual([]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1", "obj-2", "obj-3"]);
  });

  it("reports commit-event tables that could not be created as retryable, and creates them on the replay", async () => {
    const base = memoryAdapter() as Adapter;
    let failCreate = true;
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (method === "ensureTable" && table === COMMIT_EVENT_OUTBOX_TABLE && failCreate) {
        throw new Error("permission denied for schema public");
      }
      return call(...args);
    });
    // A record written before the server enabled commit events.
    await base.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: "datafn" } as any);
    const app = await serveCleanup(db);
    const request = app.mutation({ resource: "attachment", operation: "delete", id: "att:1" });
    const failed = await app.send("mutation", request);
    expect(failed.body.result.errors[0]).toMatchObject({ code: "INTERNAL", retryable: true });
    failCreate = false;
    expect((await app.send("mutation", request)).body.result).toMatchObject({ ok: true, deduped: false });
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
  });

  it("reports commit-event tables that could not be created before a push as retryable, and applies the replayed push", async () => {
    const base = memoryAdapter() as Adapter;
    let failCreate = true;
    const db = interceptInternal(base, async (method, table, args, call) => {
      if (method === "ensureTable" && table === COMMIT_EVENT_OUTBOX_TABLE && failCreate) {
        throw new Error("permission denied for schema public");
      }
      return call(...args);
    });
    await base.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: "datafn" } as any);
    const app = await serveCleanup(db);
    const request = {
      clientId: "client:push",
      mutations: [{ version: 1, clientId: "client:push", mutationId: `bootstrap-p-${Date.now()}`, resource: "attachment", operation: "delete", id: "att:1" }],
    };
    const failed = await app.send("push", request);
    expect(failed.status).not.toBe(500);
    expect(failed.body.result).toMatchObject({ ok: false, applied: [] });
    expect(failed.body.result.errors).toEqual([expect.objectContaining({ code: "INTERNAL", retryable: true })]);
    expect(await attachmentIds(base)).toEqual(["att:1"]);
    failCreate = false;
    expect((await app.send("push", request)).body.result).toMatchObject({ ok: true });
    expect(await attachmentIds(base)).toEqual([]);
    expect(objectIdsOf(await events(base))).toEqual(["obj-1"]);
  });

  it("creates the commit-event tables and fence row through the Drizzle adapter on PostgreSQL, and takes the fence in a transaction", { timeout: 60_000 }, async () => {
    const db = drizzleAdapter({ db: drizzlePglite(new PGlite()), dialect: "postgres" } as any) as Adapter;
    await ensureCommitEventTables(db, "datafn");
    const fence = async () => db.internal.findOne(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: commitEventNamespaceKey("datafn") }]);
    const before = await fence();
    expect(before).toMatchObject({ namespace: "datafn" });
    await db.transaction(async (tx) => takeCommitEventFence(tx as unknown as Adapter, "datafn"));
    expect(String((await fence())?.token)).not.toBe(String(before?.token));
    // A fence taken in a transaction that rolls back changes nothing.
    const held = await fence();
    await expect(db.transaction(async (tx) => {
      await takeCommitEventFence(tx as unknown as Adapter, "datafn");
      throw new Error("roll back");
    })).rejects.toThrow("roll back");
    expect(await fence()).toEqual(held);
    expect(await db.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [])).toEqual([]);
  });
});

/**
 * Owner o1 cascades to its folder; a pin restricts deleting a folder, and so
 * does a folder's tag (a many-many join row). The caller names only o1, so
 * the folder and pin are private descendants it never named.
 */
const restrictedSchema = {
  resources: [
    { name: "owner", version: 1, fields: [] },
    { name: "folder", version: 1, fields: [{ name: "ownerId", type: "string", required: false, nullable: true }] },
    { name: "pin", version: 1, fields: [{ name: "folderId", type: "string", required: false, nullable: true }] },
    { name: "tag", version: 1, fields: [] },
  ],
  relations: [
    { from: "folder", to: "owner", type: "many-one", relation: "owner", fkField: "ownerId", onDelete: { to: "cascade" } },
    { from: "pin", to: "folder", type: "many-one", relation: "pins", fkField: "folderId", onDelete: { to: "restrict" } },
    { from: "folder", to: "tag", type: "many-many", relation: "tags", joinTable: "folder_tags", onDelete: { from: "restrict" } },
  ],
};

async function pgliteRestricted(): Promise<Adapter> {
  const pg = new PGlite();
  const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "postgres",
    schema: { owner: "owner", folder: "folder", pin: "pin", tag: "tag", folder_tags: "folder_tags" },
  }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "owner" (id text primary key, "__ns" text)`);
  await db.rawSql!.execute(`CREATE TABLE "folder" (id text primary key, "__ns" text, "ownerId" text)`);
  await db.rawSql!.execute(`CREATE TABLE "pin" (id text primary key, "__ns" text, "folderId" text)`);
  await db.rawSql!.execute(`CREATE TABLE "tag" (id text primary key, "__ns" text)`);
  await db.rawSql!.execute(`CREATE TABLE "folder_tags" (id text, "__ns" text, "from" text, "to" text, PRIMARY KEY ("__ns", id))`);
  return db;
}

const restrictedScenarios: Array<[string, string, Json[], Record<string, unknown>]> = [
  [
    "a foreign key",
    "pins",
    [{ resource: "pin", operation: "insert", id: "private-descendant-p", record: { folderId: "private-descendant-f" } }],
    { relation: "pins", id: "private-descendant-f", referencedBy: "pin" },
  ],
  [
    "a many-many join row",
    "tags",
    [
      { resource: "tag", operation: "insert", id: "t1", record: {} },
      { resource: "folder", operation: "relate", id: "private-descendant-f", relations: { tags: "t1" } },
    ],
    { relation: "tags", resource: "folder", id: "private-descendant-f", joinTable: "folder_tags" },
  ],
];

describe.each<[string, () => Promise<Adapter>]>([
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteRestricted],
])("DATA-54 relation refusals of a private descendant (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it.each(restrictedScenarios)(
    "refuses a cascade that reaches a descendant restricted by %s without disclosing its id, logging it for operators only, on /mutation, REST, /transact and /push",
    async (_scenario, relation, setup, diagnostics) => {
      const db = await makeDb();
      const logged: Array<[string, Record<string, unknown> | undefined]> = [];
      const log = (message: string, context?: Record<string, unknown>) => void logged.push([message, context]);
      const app = await serveCleanup(db, [recordEventsPlugin(["owner", "folder"])], {
        schema: restrictedSchema,
        rest: true,
        logger: { error: log, info: log },
      });
      for (const fields of [
        { resource: "owner", operation: "insert", id: "o1", record: {} },
        { resource: "folder", operation: "insert", id: "private-descendant-f", record: { ownerId: "o1" } },
        ...setup,
      ]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      logged.length = 0;

      const keyed = () => app.send("mutation", { version: 1, clientId: "c", mutationId: "restricted-1", resource: "owner", operation: "delete", id: "o1" });
      const refusals: Array<[string, () => Promise<{ status: number; body: Json }>, (body: Json) => Json]> = [
        ["/mutation", () => app.remove("o1", "owner"), (body) => body.result?.errors?.[0] ?? body.error],
        ["/mutation (keyed)", keyed, (body) => body.result?.errors?.[0] ?? body.error],
        ["/mutation (replayed)", keyed, (body) => body.result?.errors?.[0] ?? body.error],
        ["REST DELETE", async () => {
          const res = await app.server.router.handle(
            new Request("http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=rest-restricted-1", { method: "DELETE" }),
          );
          return { status: res.status, body: (await res.json()) as Json };
        }, (body) => body.result?.errors?.[0] ?? body.error],
        ["/transact", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.results[0].errors[0]],
        ["/transact (atomic: false)", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }], false), (body) => body.result.results[0].errors[0]],
        ["/push", () => app.push([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.errors[0]],
      ];
      for (const [route, send, errorOf] of refusals) {
        const res = await send();
        const text = JSON.stringify(res.body);
        expect(String(errorOf(res.body)?.message), `${route}: ${text}`).toBe(`Cannot delete the record; relation "${relation}" still references it`);
        expect(text, route).toContain("RELATION_RESTRICTED");
        expect(text, route).not.toContain("private-descendant");
      }

      // Every refusal kept the rows, with no event.
      expect((await db.findMany({ model: "owner", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["o1"]);
      expect((await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["private-descendant-f"]);
      expect(await events(db)).toEqual([]);
      // Each fresh refusal's log entry names the restricted row (a replay is
      // answered from the stored result, without running the delete).
      const diagnosed = logged.filter(([, context]) => context?.diagnostics !== undefined);
      expect(diagnosed.length).toBe(refusals.length - 1);
      for (const [message, context] of diagnosed) {
        expect(message).toMatch(/delete refused by a relation policy/);
        expect(context!.diagnostics).toEqual(diagnostics);
      }
    },
  );
});

// Messages an earlier release stored with a RELATION_RESTRICTED refusal (it
// named the restricted row), and the message a replay reports instead.
const legacyRestrictedReceipts: Array<[string, string, string]> = [
  [
    "a declared foreign-key relation",
    'Cannot delete private-descendant-f; relation "pins" still references it',
    'Cannot delete the record; relation "pins" still references it',
  ],
  [
    "a declared many-many relation",
    'Cannot delete private-descendant-f; relation "tags" still references it',
    'Cannot delete the record; relation "tags" still references it',
  ],
  [
    "a relation the schema does not declare",
    'Cannot delete x; relation "private-descendant-r" still references it',
    "Cannot delete the record; a relation still references it",
  ],
  [
    "an id that imitates the message",
    'Cannot delete private-descendant-f; relation "pins" still references it; relation "private-descendant-r" still references it',
    "Cannot delete the record; a relation still references it",
  ],
  [
    "an unrecognized message",
    "Cannot delete private-descendant-f",
    "Cannot delete the record; a relation still references it",
  ],
];

describe.each<[string, () => Promise<Adapter>]>([
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteRestricted],
])("DATA-54 replay of a relation refusal stored before upgrade (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it.each(legacyRestrictedReceipts)(
    "replays a stored refusal through %s without its id, deduplicated and not run again, on /mutation, REST, /transact and /push",
    async (_scenario, legacyMessage, expected) => {
      const db = await makeDb();
      const logged: Array<[string, Record<string, unknown> | undefined]> = [];
      const log = (message: string, context?: Record<string, unknown>) => void logged.push([message, context]);
      const app = await serveCleanup(db, [recordEventsPlugin(["owner", "folder"])], {
        schema: restrictedSchema,
        rest: true,
        logger: { error: log, info: log },
      });
      // Nothing restricts the delete now: running it again would delete the
      // owner, cascade to the folder and enqueue their events.
      for (const fields of [
        { resource: "owner", operation: "insert", id: "o1", record: {} },
        { resource: "folder", operation: "insert", id: "private-descendant-f", record: { ownerId: "o1" } },
      ]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      logged.length = 0;

      // The receipts an earlier release stored for each request, under the
      // request's own scope (the default namespace, no actor).
      const store = scopeIdempotencyStore(new DbIdempotencyStore(db, "datafn"), { namespace: "datafn" });
      const legacy = (mutationId: string): MutationResult => ({
        ok: false,
        mutationId,
        affectedIds: [],
        errors: [{ code: "RELATION_RESTRICTED", message: legacyMessage, path: "id", retryable: false }],
        deduped: false,
      });
      const keys: Array<[string, string]> = [
        ["c", "legacy-mutation"],
        ["c", "legacy-rest"],
        ["c", "legacy-transact"],
        ["c", "legacy-transact-non-atomic"],
        ["client:push", "legacy-push"],
      ];
      for (const [clientId, mutationId] of keys) await store.set(clientId, mutationId, legacy(mutationId));

      const remove = (clientId: string, mutationId: string) => ({ version: 1, clientId, mutationId, resource: "owner", operation: "delete", id: "o1" });
      // Each route's reply: the error with its terminal flag where the route
      // reports one, and the deduplication flag where it reports one.
      type Reply = { status: number; code: unknown; message: unknown; path: unknown; retryable?: unknown; deduped?: unknown };
      const replays: Array<[string, () => Promise<{ status: number; body: Json }>, (res: { status: number; body: Json }) => Reply]> = [
        // A single /mutation reports a RELATION_RESTRICTED result as a 409 error (REST, through it, as a 400).
        ["/mutation", () => app.send("mutation", remove("c", "legacy-mutation")),
          ({ status, body }) => ({ status, code: body.error.code, message: body.error.message, path: body.error.details.path })],
        ["REST DELETE", async () => {
          const res = await app.server.router.handle(
            new Request("http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=legacy-rest", { method: "DELETE" }),
          );
          return { status: res.status, body: (await res.json()) as Json };
        }, ({ status, body }) => ({ status, code: body.error.code, message: body.error.message, path: body.error.details.path })],
        ["/transact", () => app.send("transact", { atomic: true, steps: [{ mutation: remove("c", "legacy-transact") }] }),
          ({ status, body }) => ({ status, ...body.result.results[0].errors[0], deduped: body.result.results[0].deduped })],
        ["/transact (atomic: false)", () => app.send("transact", { atomic: false, steps: [{ mutation: remove("c", "legacy-transact-non-atomic") }] }),
          ({ status, body }) => ({ status, ...body.result.results[0].errors[0], deduped: body.result.results[0].deduped })],
        ["/push", () => app.send("push", { clientId: "client:push", mutations: [remove("client:push", "legacy-push")] }),
          ({ status, body }) => ({ status, ...body.result.errors[0] })],
      ];
      const expectedReplies: Record<string, Reply> = {
        "/mutation": { status: 409, code: "RELATION_RESTRICTED", message: expected, path: "id" },
        "REST DELETE": { status: 400, code: "RELATION_RESTRICTED", message: expected, path: "id" },
        "/transact": { status: 200, code: "RELATION_RESTRICTED", message: expected, path: "id", retryable: false, deduped: true },
        "/transact (atomic: false)": { status: 200, code: "RELATION_RESTRICTED", message: expected, path: "id", retryable: false, deduped: true },
        "/push": { status: 400, code: "RELATION_RESTRICTED", message: expected, path: "id", retryable: false },
      };
      for (const [route, send, replyOf] of replays) {
        // Twice: the stored receipt keeps settling the request.
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await send();
          const text = JSON.stringify(res.body);
          expect(replyOf(res), `${route}: ${text}`).toMatchObject(expectedReplies[route]);
          expect(text, route).not.toContain("private-descendant");
          expect(text, route).not.toContain("Cannot delete x");
        }
      }
      // /transact also reports the first error on the step.
      const step = (await app.send("transact", { atomic: true, steps: [{ mutation: remove("c", "legacy-transact") }] })).body.result.results[0];
      expect(step.error).toEqual({ code: "RELATION_RESTRICTED", message: expected, path: "id" });

      // Nothing ran again: the rows are kept, with no event and no fresh
      // refusal, and every stored receipt is unchanged.
      expect((await db.findMany({ model: "owner", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["o1"]);
      expect((await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["private-descendant-f"]);
      expect(await events(db)).toEqual([]);
      expect(logged.filter(([message]) => /delete refused by a relation policy/.test(message))).toEqual([]);
      for (const [clientId, mutationId] of keys) expect(await store.get(clientId, mutationId)).toEqual(legacy(mutationId));
    },
  );
});

describe("DATA-54 relation refusals in the delete's execution backstop", () => {
  it.each(restrictedScenarios)(
    "refuses a row %s gained after validation without its id in the message",
    async (_scenario, relation, setup, diagnostics) => {
      const db = memoryAdapter() as Adapter;
      const app = await serveCleanup(db, [], { schema: restrictedSchema });
      for (const fields of [{ resource: "folder", operation: "insert", id: "private-descendant-f", record: {} }, ...setup]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      // The restricting row appears after validation read the table (a
      // concurrent write), so only the execution pass finds it.
      const restricting = relation === "pins" ? "pin" : "folder_tags";
      let reads = 0;
      const racing = new Proxy(db as any, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key === "findMany") {
            return async (query: { model: string }) =>
              query.model === restricting && reads++ === 0 ? [] : value.call(target, query);
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Adapter;
      const result = await applyRelationDeletePolicies(racing, restrictedSchema as any, "folder", "private-descendant-f", "datafn");
      expect(reads).toBe(2);
      expect(result).toEqual({
        ok: false,
        code: "RELATION_RESTRICTED",
        message: `Cannot delete the record; relation "${relation}" still references it`,
        path: "id",
      });
      expect(JSON.stringify(result)).not.toContain("private-descendant");
      expect({ ...diagnostics, ...(result as any).diagnostics }).toEqual(diagnostics);
      expect((result as any).diagnostics.id).toBe("private-descendant-f");
    },
  );
});

describe.each(variants)("DATA-54 commit event payload refusals (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it("refuses a payload the hook cannot serialize with a stable message, keeping the serializer's error for operators only, on /mutation, REST, /transact and /push", async () => {
    const db = await makeDb();
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    const log = (message: string, context?: Record<string, unknown>) => void logged.push([message, context]);
    const rejections: unknown[] = [];
    const plugin = datafnCommitEventsPlugin({
      resources: ["attachment"],
      async onDelete(ctx) {
        // The payload's serializer fails with text naming a row the caller may not see.
        const payload = { toJSON: () => { throw new Error("cannot serialize private-descendant-x"); } };
        try {
          await ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: payload as never });
        } catch (error) {
          rejections.push(error);
          throw error;
        }
      },
    });
    const app = await serveCleanup(db, [plugin], { rest: true, logger: { error: log, info: log } });
    await app.attach("att:1", "obj-1");
    logged.length = 0;

    const refusals: Array<[string, () => Promise<{ status: number; body: Json }>, (body: Json) => Json]> = [
      ["/mutation", () => app.remove("att:1"), (body) => body.result.errors[0]],
      ["REST DELETE", async () => {
        const res = await app.server.router.handle(
          new Request("http://localhost/datafn/resources/attachment/att%3A1?clientId=c&mutationId=rest-payload-1", { method: "DELETE" }),
        );
        return { status: res.status, body: (await res.json()) as Json };
      }, (body) => body.result?.errors?.[0] ?? body.error],
      ["/transact", () => app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }]), (body) => body.error],
      ["/transact (atomic: false)", () => app.transact([{ resource: "attachment", operation: "delete", id: "att:1" }], false), (body) => body.result.results[0].errors[0]],
      ["/push", () => app.push([{ resource: "attachment", operation: "delete", id: "att:1" }]), (body) => body.result.errors[0]],
    ];
    for (const [route, send, errorOf] of refusals) {
      const res = await send();
      const text = JSON.stringify(res.body);
      const error = errorOf(res.body);
      expect(String(error?.message), `${route}: ${text}`).toContain("a commit event payload must be JSON");
      expect(error.retryable ?? error.details?.retryable, `${route}: ${text}`).toBe(false);
      expect(text, route).not.toContain("private-descendant");
    }

    // Every refusal rolled back with no event; the hook saw a refusal whose
    // serializer error is only its cause and diagnostics.
    expect(await attachmentIds(db)).toEqual(["att:1"]);
    expect(await events(db)).toEqual([]);
    expect(rejections).toHaveLength(refusals.length);
    for (const rejection of rejections) {
      expect(rejection).toBeInstanceOf(DatafnCommitEventsError);
      const refusal = rejection as DatafnCommitEventsError;
      expect(refusal.code).toBe("DATAFN_COMMIT_EVENTS_INVALID");
      expect(refusal.message).toBe("a commit event payload must be JSON");
      expect(JSON.stringify(refusal)).not.toContain("private-descendant");
      expect(JSON.stringify({ ...refusal })).not.toContain("private-descendant");
      expect(String((refusal.cause as Error).message)).toContain("private-descendant-x");
      expect(String(refusal.diagnostics?.serializerError)).toContain("private-descendant-x");
    }
    const diagnosed = logged.filter(([, context]) => context?.diagnostics !== undefined);
    expect(diagnosed.length).toBe(refusals.length);
    for (const [, context] of diagnosed) {
      expect(String((context!.diagnostics as Json).serializerError)).toContain("private-descendant-x");
    }
  });
});

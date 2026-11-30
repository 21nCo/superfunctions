/**
 * DATA-54: commit events enqueued with DataFn deletes and drained into an
 * application cleanup. Runs on the memory adapter (transactions with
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
  drainCommitEvents,
  ensureCommitEventTables,
  getDatafnCommitEventsConfig,
  MAX_COMMIT_EVENT_DELAY_MS,
  takeCommitEventFence,
  type DatafnCommitEvent,
} from "../src/execution/commit-events.js";
import {
  attachmentCleanupPlugin,
  attachObject,
  deliverObjectVersion,
  deliverTo,
  EVENT_TYPE,
  FakeObjectStore,
  type Json,
  namespaced,
  resolveByReferences,
  resolveOwnedObject,
  serveCleanup,
  uploadObject,
} from "./helpers/commit-events-fixture.js";
import { DbIdempotencyStore } from "../src/execution/idempotency-db.js";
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
    schema: { note: "note", attachment: "attachment", storedObject: "storedObject" },
  }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "note" (id text primary key, "__ns" text, title text)`);
  await db.rawSql!.execute(`CREATE TABLE "attachment" (id text primary key, "__ns" text, "objectId" text, "noteId" text)`);
  await db.rawSql!.execute(
    `CREATE TABLE "storedObject" (id text primary key, "__ns" text, "storageKey" text, "version" text, "state" text)`,
  );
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

/**
 * `db` as a MySQL driver reports it: an update counts only rows whose values
 * changed, and an internal create reads the inserted row back (Kysely and
 * Prisma on MySQL). Each transaction's statements are logged to `transactions`.
 */
function mysqlLike(db: Adapter, transactions: string[][]): Adapter {
  const internalOf = (source: Adapter, log?: string[]) =>
    new Proxy(source.internal as any, {
      get(internal, method) {
        const value = Reflect.get(internal, method, internal);
        if (typeof value !== "function") return value;
        return async (table: string, ...args: any[]) => {
          if (method === "update") {
            const [where, data] = args;
            const before = await internal.findMany(table, where);
            await value.call(internal, table, where, data);
            log?.push(`update ${table}`);
            return before.filter((row: Record<string, unknown>) =>
              Object.entries(data).some(([field, next]) => row[field] !== next)).length;
          }
          log?.push(`${method === "findOne" || method === "findMany" ? "read" : String(method)} ${table}`);
          const result = await value.call(internal, table, ...args);
          if (method === "create") log?.push(`read ${table}`);
          return result;
        };
      },
    });
  const traced = (tx: Adapter, log: string[]): Adapter =>
    new Proxy(tx as any, {
      get(target, key) {
        if (key === "internal") return internalOf(target, log);
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key === "findOne" || key === "findMany" || key === "count") {
          return (params: { model: string }) => {
            log.push(`read ${params.model}`);
            return value.call(target, params);
          };
        }
        return value.bind(target);
      },
    }) as Adapter;
  return new Proxy(db as any, {
    get(target, key) {
      if (key === "internal") return internalOf(target);
      if (key === "transaction") {
        return (fn: (tx: Adapter) => Promise<unknown>, ...rest: unknown[]) => {
          const log: string[] = [];
          transactions.push(log);
          return target.transaction((tx: Adapter) => fn(traced(tx, log)), ...rest);
        };
      }
      const value = Reflect.get(target, key, target);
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

/** `db` whose registry (`storedObject`) reads match ids ignoring letter case, as a `_ci` collation's equality does. */
function caseInsensitiveRegistryIds(db: Adapter): Adapter {
  const fold = (p: any) => p?.model !== "storedObject" ? p : {
    ...p,
    where: (p.where ?? []).map((w: any) => (w.field === "id" ? { ...w, value: String(w.value).toLowerCase() } : w)),
  };
  const wrap = (target: any): Adapter =>
    new Proxy(target, {
      get(obj, key) {
        if (key === "findOne" || key === "findMany") return (p: any) => obj[key](fold(p));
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

/** A queued outbox row as an enqueue stores it, written directly. */
async function insertQueuedEvent(
  db: Adapter,
  id: string,
  namespace: string,
  objectId: string,
  at: string,
  namespaceKey = commitEventNamespaceKey(namespace),
): Promise<void> {
  await db.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
    id,
    namespace,
    namespace_key: namespaceKey,
    type: EVENT_TYPE,
    resource: "attachment",
    record_id: `att:${objectId}`,
    payload: JSON.stringify({ objectId }),
    state: "queued",
    decision: "",
    generation: 0,
    fence_token: "",
    attempts: 0,
    next_attempt_at: at,
    last_error: "",
    created_at: at,
    updated_at: at,
  });
}

/** Namespaces a loose collation folds to "tenant-a": trailing space, case, accent. */
const LOOK_ALIKES = ["tenant-a ", "Tenant-A", "tenant-\u00e1"];

/** Due outbox rows of look-alike namespaces, all at one instant before any real event. */
async function insertLookAlikes(db: Adapter, count: number, at: string): Promise<void> {
  await ensureCommitEventTables(db);
  for (let i = 0; i < count; i++) {
    const id = `look-alike-${String(i).padStart(5, "0")}`;
    await insertQueuedEvent(db, id, LOOK_ALIKES[i % LOOK_ALIKES.length], `obj:${id}`, at);
  }
}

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

  it("delivers a committed deletion once to a drainer started after the server is gone", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    await app.server.close?.();

    const store = new FakeObjectStore(["obj-1"]);
    const result = await drainCommitEvents(db, { resolve: resolveByReferences, deliver: deliverTo(store) });
    expect(result).toMatchObject({ claimed: 1, delivered: 1, skipped: 0, retried: 0, lost: 0 });
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(store.objects.has("obj-1")).toBe(false);
    expect(await events(db)).toEqual([]);
    // Nothing is left to deliver again.
    expect((await drainCommitEvents(db, { resolve: resolveByReferences, deliver: deliverTo(store) })).claimed).toBe(0);
    expect(store.calls).toHaveLength(1);
  });

  it("drops an event whose object is referenced again, without calling the sink", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    // Reattached before the event is resolved.
    await app.attach("att:2", "obj-1");

    const store = new FakeObjectStore(["obj-1"]);
    const result = await drainCommitEvents(db, { resolve: resolveByReferences, deliver: deliverTo(store) });
    expect(result).toMatchObject({ claimed: 1, delivered: 0, skipped: 1 });
    expect(store.calls).toEqual([]);
    expect(store.objects.has("obj-1")).toBe(true);
    expect(await events(db)).toEqual([]);
  });

  it("defers an event and resolves it again when it is due", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    let now = Date.now();
    const resolutions: string[] = [];
    let busy = true;
    const options = {
      now: () => now,
      resolve: async (event: DatafnCommitEvent, ctx: { db: Adapter }) => {
        resolutions.push(event.id);
        return busy ? { action: "defer" as const, delayMs: 10_000 } : resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    };
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, deferred: 1, delivered: 0 });
    now += 9_000;
    expect((await drainCommitEvents(db, options)).claimed).toBe(0);
    busy = false;
    now += 1_000;
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(resolutions).toHaveLength(2);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
  });

  it("redelivers with the same idempotency key after an ambiguous delivery, without re-resolving", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    let now = Date.now();
    let resolves = 0;
    let dropReply = true;
    const options = {
      now: () => now,
      retry: { baseMs: 1_000, maxMs: 4_000 },
      resolve: async (event: DatafnCommitEvent, ctx: { db: Adapter }) => {
        resolves += 1;
        return resolveByReferences(event, ctx);
      },
      deliver: async (event: any, ctx: { idempotencyKey: string }) => {
        await store.delete(event.decision.objectId, ctx.idempotencyKey);
        if (dropReply) throw new Error("socket hang up");
      },
    };
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    const [pending] = await events(db);
    expect(pending).toMatchObject({ state: "authorized", attempts: 1, last_error: "Error: socket hang up" });
    // Not due before the backoff.
    now += 999;
    expect((await drainCommitEvents(db, options)).claimed).toBe(0);
    now += 1;
    dropReply = false;
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(resolves).toBe(1);
    expect(store.calls.map((call) => call.idempotencyKey)).toEqual([pending.id, pending.id]);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(await events(db)).toEqual([]);
  });

  it("fences a drainer whose lease expired: the next claimant delivers and the stale one cannot acknowledge", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    const start = Date.now();
    let releaseStale!: () => void;
    const staleWaits = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let staleEntered!: () => void;
    const staleInDelivery = new Promise<void>((resolve) => {
      staleEntered = resolve;
    });
    const generations: number[] = [];
    const stale = drainCommitEvents(db, {
      now: () => start,
      leaseMs: 1_000,
      resolve: resolveByReferences,
      deliver: async (event, ctx) => {
        generations.push(ctx.generation);
        staleEntered();
        await staleWaits;
        await deliverTo(store)(event, ctx);
      },
    });
    await staleInDelivery;
    const fresh = await drainCommitEvents(db, {
      now: () => start + 2_000,
      resolve: async () => {
        throw new Error("an authorized event is not resolved again");
      },
      deliver: async (event, ctx) => {
        generations.push(ctx.generation);
        await deliverTo(store)(event, ctx);
      },
    });
    releaseStale();
    expect(fresh).toMatchObject({ claimed: 1, delivered: 1 });
    expect(await stale).toMatchObject({ claimed: 1, delivered: 0, lost: 1 });
    expect(generations).toEqual([1, 2]);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(await events(db)).toEqual([]);
  });

  it("claims each event once across concurrent drainers", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    const keys = Array.from({ length: 8 }, (_, i) => `obj-${i}`);
    for (const [i, key] of keys.entries()) await app.attach(`att:${i}`, key);
    for (let i = 0; i < keys.length; i++) expect((await app.remove(`att:${i}`)).body.result.ok).toBe(true);
    const store = new FakeObjectStore(keys);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => drainCommitEvents(db, { resolve: resolveByReferences, deliver: deliverTo(store) })),
    );
    expect(results.reduce((sum, result) => sum + result.claimed, 0)).toBe(keys.length);
    expect(results.reduce((sum, result) => sum + result.delivered, 0)).toBe(keys.length);
    expect(store.calls).toHaveLength(keys.length);
    expect([...store.logicalDeletions].sort()).toEqual([...keys].sort());
  });

  it("retries a resolver failure with backoff and keeps the event", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    let now = Date.now();
    const result = await drainCommitEvents(db, {
      now: () => now,
      retry: { baseMs: 500 },
      resolve: async () => {
        throw new Error("reference index unavailable");
      },
      deliver: async () => {
        throw new Error("not authorized");
      },
    });
    expect(result).toMatchObject({ claimed: 1, retried: 1 });
    const [row] = await events(db);
    expect(row).toMatchObject({ state: "queued", attempts: 1, generation: 1, last_error: "Error: reference index unavailable" });
    expect(row.next_attempt_at).toBe(new Date(now + 500).toISOString());
  });

  it("counts a failure whose claim a later drainer took as lost, not retried", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const result = await drainCommitEvents(db, {
      resolve: resolveByReferences,
      deliver: async (event) => {
        // Another drainer claims the event (its lease expired) before this one fails.
        await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], {
          generation: event.generation + 1,
        });
        throw new Error("sink timeout");
      },
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 0, retried: 0, lost: 1 });
    const [row] = await events(db);
    expect(row.last_error).toBe("");
  });

  it("keeps an event delivered but not acknowledged, and redelivers it once with the same key", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    let failAck = true;
    const ackFails = new Proxy(db as any, {
      get(target, key) {
        if (key !== "internal") {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return new Proxy(target.internal, {
          get(internal, method) {
            const value = Reflect.get(internal, method, internal);
            if (method === "delete") {
              return async (table: string, where: unknown) => {
                if (failAck && table === COMMIT_EVENT_OUTBOX_TABLE) {
                  failAck = false;
                  throw new Error("connection reset during acknowledgment");
                }
                return value.call(internal, table, where);
              };
            }
            return typeof value === "function" ? value.bind(internal) : value;
          },
        });
      },
    }) as Adapter;
    const start = Date.now();
    const options = { leaseMs: 1_000, resolve: resolveByReferences, deliver: deliverTo(store) };
    expect(await drainCommitEvents(ackFails, { ...options, now: () => start })).toMatchObject({
      claimed: 1, delivered: 0, lost: 1, retried: 0,
    });
    const [pending] = await events(db);
    expect(pending).toMatchObject({ state: "authorized", generation: 1 });
    // Not claimable until the lease expires.
    expect((await drainCommitEvents(ackFails, { ...options, now: () => start + 500 })).claimed).toBe(0);
    expect(await drainCommitEvents(ackFails, { ...options, now: () => start + 1_000 })).toMatchObject({
      claimed: 1, delivered: 1,
    });
    expect(store.calls.map((call) => call.idempotencyKey)).toEqual([pending.id, pending.id]);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(await events(db)).toEqual([]);
  });

  it("decides from the event's namespace only: another tenant's reference to the same key does not keep the object", async () => {
    const db = await makeDb();
    const tenantA = await serveCleanup(db, undefined, { tenant: "tenant-a" });
    const tenantB = await serveCleanup(db, undefined, { tenant: "tenant-b" });
    await tenantA.attach("att:a", "obj-shared");
    await tenantB.attach("att:b", "obj-shared");
    expect((await tenantA.remove("att:a")).body.result.ok).toBe(true);
    const [event] = await events(db);
    expect(event.namespace).toBe("tenant-a");
    // The raw adapter ignores `namespace`: it would see tenant B's row.
    const unscoped = await db.findMany({
      model: "attachment",
      where: [{ field: "objectId", operator: "eq", value: "obj-shared" }],
      namespace: "tenant-a",
    } as any);
    expect(unscoped.map((row: any) => row.id)).toEqual(["att:b"]);

    // Each tenant has its own objects; the sink addresses them by namespace.
    const store = new FakeObjectStore(["tenant-a/obj-shared", "tenant-b/obj-shared"]);
    const result = await drainCommitEvents(namespaced(db), {
      resolve: resolveByReferences,
      deliver: async (authorized, ctx) =>
        store.delete(`${authorized.namespace}/${(authorized.decision as { objectId: string }).objectId}`, ctx.idempotencyKey),
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1, skipped: 0 });
    expect(store.logicalDeletions).toEqual(["tenant-a/obj-shared"]);
    expect(store.objects.has("tenant-b/obj-shared")).toBe(true);
  });

  describe("the guide's object protocol", () => {
    const setup = async () => {
      const db = await makeDb();
      const store = new FakeObjectStore();
      // The drainer, the upload path and the reference writer all use the
      // server's row-level namespace isolation.
      const scoped = namespaced(db);
      const drain = (deliver = deliverObjectVersion(store)) =>
        drainCommitEvents(scoped, { resolve: resolveOwnedObject, deliver });
      return { db, store, scoped, drain };
    };

    it("retires the object with its cleanup decision and refuses a new reference before and after delivery", async () => {
      const { db, store, scoped, drain } = await setup();
      const app = await serveCleanup(db, undefined, { tenant: "tenant-a" });
      await uploadObject(scoped, "tenant-a", store, "obj-1", "tenant-a/photo.png");
      await app.attach("att:1", "obj-1");
      expect((await app.remove("att:1")).body.result.ok).toBe(true);
      const refusals: string[] = [];
      const result = await drain(async (event, ctx) => {
        // Decided but not yet deleted: a reference now would outlive its object.
        await attachObject(scoped, "tenant-a", "att:2", "obj-1").catch((error) => refusals.push(String(error)));
        await deliverObjectVersion(store)(event, ctx);
      });
      expect(result).toMatchObject({ claimed: 1, delivered: 1 });
      await expect(attachObject(scoped, "tenant-a", "att:3", "obj-1")).rejects.toThrow(/obj-1 is not available/);
      expect(refusals).toEqual(["Error: object obj-1 is not available"]);
      expect(store.logicalDeletions).toEqual(["tenant-a/photo.png@v1"]);
      // A live object is still accepted.
      await uploadObject(scoped, "tenant-a", store, "obj-2", "tenant-a/other.png");
      await attachObject(scoped, "tenant-a", "att:4", "obj-2");
      expect((await db.findMany({ model: "attachment", where: [] } as any)).map((row: any) => row.id)).toEqual(["att:4"]);
    });

    it("settles every event for one object, one by a cascade, with one logical deletion", async () => {
      const { db, store, scoped, drain } = await setup();
      const app = await serveCleanup(db, undefined, { tenant: "tenant-a" });
      await uploadObject(scoped, "tenant-a", store, "obj-1", "tenant-a/photo.png");
      expect((await app.send("mutation", app.mutation({ resource: "note", operation: "insert", id: "note:1", record: { title: "n" } }))).body.result.ok).toBe(true);
      await app.attach("att:1", "obj-1", "note:1");
      await app.attach("att:2", "obj-1");
      expect((await app.remove("note:1", "note")).body.result.ok).toBe(true);
      expect((await app.remove("att:2")).body.result.ok).toBe(true);
      expect(objectIdsOf(await events(db))).toEqual(["obj-1", "obj-1"]);

      // The first event retires the object; the second finds it retired.
      expect(await drain()).toMatchObject({ claimed: 2, delivered: 1, skipped: 1, retried: 0 });
      expect(store.logicalDeletions).toEqual(["tenant-a/photo.png@v1"]);
      expect(await events(db)).toEqual([]);
    });

    it("scopes ownership, references and retirement to the event's namespace", async () => {
      const { db, store, scoped, drain } = await setup();
      const tenantA = await serveCleanup(db, undefined, { tenant: "tenant-a" });
      const tenantB = await serveCleanup(db, undefined, { tenant: "tenant-b" });
      await uploadObject(scoped, "tenant-a", store, "a:obj-1", "tenant-a/photo.png");
      await uploadObject(scoped, "tenant-b", store, "b:obj-1", "tenant-b/photo.png");
      await tenantA.attach("att:a1", "a:obj-1");
      // A reference the writer creates is stamped with its namespace.
      await attachObject(scoped, "tenant-a", "att:a2", "a:obj-1");
      await tenantB.attach("att:b1", "b:obj-1");
      // Tenant B does not own tenant A's object: the writer refuses it, and
      // a client mutation naming it is not a reference tenant A's resolver sees.
      await expect(attachObject(scoped, "tenant-b", "att:b2", "a:obj-1")).rejects.toThrow(/not available/);
      await tenantB.attach("att:b-forged", "a:obj-1");

      expect((await tenantA.remove("att:a1")).body.result.ok).toBe(true);
      expect((await tenantB.remove("att:b1")).body.result.ok).toBe(true);
      // att:a2 keeps tenant A's object; tenant B's own object is retired.
      expect(await drain()).toMatchObject({ claimed: 2, delivered: 1, skipped: 1 });
      expect(store.logicalDeletions).toEqual(["tenant-b/photo.png@v2"]);

      expect((await tenantA.remove("att:a2")).body.result.ok).toBe(true);
      expect(await drain()).toMatchObject({ claimed: 1, delivered: 1 });
      expect(store.logicalDeletions).toEqual(["tenant-b/photo.png@v2", "tenant-a/photo.png@v1"]);
      expect(await events(db)).toEqual([]);
    });

    it("stores the registry's own id when a looser comparison matched the caller's spelling, so the live reference keeps the upload", async () => {
      const { db, store, scoped, drain } = await setup();
      const app = await serveCleanup(db, undefined, { tenant: "tenant-a" });
      await uploadObject(scoped, "tenant-a", store, "object-a", "tenant-a/photo.png");
      await app.attach("att:1", "object-a");
      // A registry whose id comparison ignores case, as a _ci collation does.
      await attachObject(namespaced(caseInsensitiveRegistryIds(db)), "tenant-a", "att:2", "OBJECT-A");
      const stored = await db.findMany({ model: "attachment", where: [{ field: "id", operator: "eq", value: "att:2" }] } as any);
      expect(stored.map((row: any) => row.objectId)).toEqual(["object-a"]);

      expect((await app.remove("att:1")).body.result.ok).toBe(true);
      expect(await drain()).toMatchObject({ claimed: 1, skipped: 1, delivered: 0 });
      expect(store.logicalDeletions).toEqual([]);
      expect(store.objects.has("tenant-a/photo.png")).toBe(true);
    });

    it("deletes only the authorized upload: a byte-identical upload to the same storage key survives a delayed delivery", async () => {
      const { db, store, scoped, drain } = await setup();
      const app = await serveCleanup(db, undefined, { tenant: "tenant-a" });
      await uploadObject(scoped, "tenant-a", store, "obj-1", "tenant-a/photo.png", "same-bytes");
      const firstEtag = store.etags.get("tenant-a/photo.png");
      await app.attach("att:1", "obj-1");
      expect((await app.remove("att:1")).body.result.ok).toBe(true);
      const result = await drain(async (event, ctx) => {
        // Between the decision and the delivery, the user uploads the same
        // bytes to the same path: a new object with a new version, but the
        // same content ETag, which therefore cannot tell the uploads apart.
        await uploadObject(scoped, "tenant-a", store, "obj-2", "tenant-a/photo.png", "same-bytes");
        expect(store.etags.get("tenant-a/photo.png")).toBe(firstEtag);
        await app.attach("att:2", "obj-2");
        await deliverObjectVersion(store)(event, ctx);
      });
      expect(result).toMatchObject({ claimed: 1, delivered: 1 });
      expect(store.logicalDeletions).toEqual([]);
      expect(store.versions.get("tenant-a/photo.png")).toBe("v2");
    });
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
    await expect(started).rejects.toThrow("commit-events#enqueue-events-with-the-delete");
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
    await expect(
      drainCommitEvents(db, { resolve: resolveByReferences, deliver: deliverTo(new FakeObjectStore()) }),
    ).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS" });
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

  it.each([0.5, 0, -1, Number.NaN, 1.5])("rejects limit %s before claiming anything", async (limit) => {
    const db = memoryAdapter() as Adapter;
    await insertQueuedEvent(db, "event:limit", "datafn", "obj-1", new Date(Date.now() - 1_000).toISOString());
    let resolved = false;
    await expect(drainCommitEvents(db, {
      limit,
      resolve: async () => {
        resolved = true;
        return { action: "skip" };
      },
      deliver: async () => {},
    })).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
    expect(resolved).toBe(false);
    expect(await events(db)).toHaveLength(1);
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

  it("takes the namespace fence before any read when resolving, and settles under a fixed clock with changed-row counts", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    const transactions: string[][] = [];
    const fixed = Date.now() + 1_000;
    const drained = await drainCommitEvents(mysqlLike(db, transactions), {
      now: () => fixed,
      fenceNamespaces: () => ["zz-shared", "aa-shared"],
      resolve: resolveByReferences,
      deliver: deliverTo(store),
    });
    expect(drained).toMatchObject({ claimed: 1, delivered: 1, lost: 0 });
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    const [resolveTx] = transactions;
    // Under MySQL InnoDB REPEATABLE READ the first plain read fixes the
    // snapshot, so nothing may be read before the fence is held.
    const firstRead = resolveTx.findIndex((step) => step.startsWith("read "));
    expect(firstRead).toBeGreaterThan(0);
    const beforeRead = resolveTx.slice(0, firstRead);
    expect(beforeRead[0]).toBe(`update ${COMMIT_EVENT_OUTBOX_TABLE}`);
    // The event's fence and the extra ones, all before the snapshot. The
    // extra ones had no row yet: it was created before the transaction, since
    // an insert's read-back would fix the snapshot before the later fences.
    expect(beforeRead.filter((step) => step === `update ${COMMIT_EVENT_FENCE_TABLE}`)).toHaveLength(3);
    expect(resolveTx.some((step) => step.startsWith("create "))).toBe(false);
    expect(resolveTx.slice(firstRead).some((step) => step.includes(COMMIT_EVENT_FENCE_TABLE))).toBe(false);
    const fenceRows = await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, []);
    expect(fenceRows.map((row) => row.namespace).sort()).toEqual(["aa-shared", "datafn", "zz-shared"]);
    expect(fenceRows.every((row) => row.id === commitEventNamespaceKey(String(row.namespace)))).toBe(true);
  });

  it("never creates a fence row inside the decision: a row removed after it was ensured retries the event", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const transactions: string[][] = [];
    const traced = mysqlLike(db, transactions);
    // Ensured earlier (the cache says it exists), then removed.
    await ensureCommitEventTables(traced, "aa-shared");
    await db.internal.delete(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: commitEventNamespaceKey("aa-shared") }]);
    const store = new FakeObjectStore(["obj-1"]);
    let now = Date.now() + 1_000;
    const options = {
      now: () => now,
      retry: { baseMs: 1_000, maxMs: 1_000 },
      fenceNamespaces: () => ["aa-shared"],
      resolve: resolveByReferences,
      deliver: deliverTo(store),
    };
    expect(await drainCommitEvents(traced, options)).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(transactions[0].some((step) => step.startsWith("create ") || step.startsWith("read "))).toBe(false);
    expect((await events(db))[0].last_error).toMatch(/fence row of namespace "aa-shared" is missing/);
    // The retry recreates the row before its transaction and settles the event.
    now += 1_000;
    expect(await drainCommitEvents(traced, options)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(transactions[1].some((step) => step.startsWith("create "))).toBe(false);
    expect((await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).map((row) => row.namespace).sort()).toEqual([
      "aa-shared", "datafn",
    ]);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
  });

  it("gives every attempt the stored event and decision, whatever a callback changed or returned", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    let now = Date.now() + 1_000;
    const seen: Array<{ payload: unknown; decision: unknown; idempotencyKey: string }> = [];
    const options = {
      now: () => now,
      retry: { baseMs: 1_000, maxMs: 1_000 },
      fenceNamespaces: (event: DatafnCommitEvent) => {
        (event.payload as any).objectId = "changed-by-fenceNamespaces";
        return [];
      },
      resolve: async (event: DatafnCommitEvent) => {
        (event.payload as any).objectId = "changed-by-resolve";
        // Not JSON as given: undefined fields and non-finite numbers.
        return { action: "cleanup" as const, payload: { objectId: "obj-1", size: Infinity, etag: undefined } as any };
      },
      deliver: async (event: any, ctx: { idempotencyKey: string }) => {
        seen.push({ payload: structuredClone(event.payload), decision: structuredClone(event.decision), idempotencyKey: ctx.idempotencyKey });
        event.payload.objectId = "changed-by-deliver";
        event.decision.objectId = "changed-by-deliver";
        if (seen.length === 1) throw new Error("socket hang up");
      },
    };
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, retried: 1 });
    now += 1_000;
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0].payload).toEqual({ objectId: "obj-1" });
    expect(seen[0].decision).toEqual({ objectId: "obj-1", size: null });
  });

  it("claims an event only in the state it scanned", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    // A scan that saw a state the row does not have (a dirty read of a
    // decision that later rolled back) claims nothing.
    const dirty = new Proxy(db as any, {
      get(target, key) {
        if (key === "internal") {
          return new Proxy(target.internal, {
            get(internal, method) {
              const value = Reflect.get(internal, method, internal);
              if (method !== "findMany") return typeof value === "function" ? value.bind(internal) : value;
              return async (...args: any[]) =>
                (await value.apply(internal, args)).map((row: any) => ({ ...row, state: "authorized", decision: "{}" }));
            },
          });
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Adapter;
    const deliveries: unknown[] = [];
    expect(await drainCommitEvents(dirty, {
      now: () => Date.now() + 1_000,
      resolve: resolveByReferences,
      deliver: async (event) => void deliveries.push(event),
    })).toMatchObject({ claimed: 0 });
    expect(deliveries).toEqual([]);
    expect((await events(db))[0]).toMatchObject({ state: "queued", generation: 0 });
  });

  it("refuses Drizzle on MySQL, whose internal reads it cannot use, when the server starts and when draining", async () => {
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
    await expect(
      drainCommitEvents(drizzleMysql, { resolve: resolveByReferences, deliver: async () => {} }),
    ).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER" });
    // Without the plugin the server starts as before.
    await expect(serveCleanup(drizzleMysql, [])).resolves.toBeTruthy();
  });

  it("drains only the exact namespace asked for, even when the database matches others", async () => {
    const base = memoryAdapter() as Adapter;
    for (const tenant of ["tenant-a", ...LOOK_ALIKES]) {
      const app = await serveCleanup(base, undefined, { tenant });
      await app.attach(`att:${tenant}`, `obj:${tenant}`);
      expect((await app.remove(`att:${tenant}`)).body.result.ok).toBe(true);
    }
    const folding = foldingCollation(base);
    const store = new FakeObjectStore();
    const resolved: string[] = [];
    const result = await drainCommitEvents(folding, {
      namespace: "tenant-a",
      now: () => Date.now() + 1_000,
      resolve: async (event, ctx) => {
        resolved.push(event.namespace);
        return resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1 });
    expect(resolved).toEqual(["tenant-a"]);
    expect(store.logicalDeletions).toEqual(["obj:tenant-a"]);
    expect((await events(base)).map((row) => row.namespace).sort()).toEqual([...LOOK_ALIKES].sort());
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

  it("delivers the decision as stored: one the database cuts short is never delivered", async () => {
    const base = memoryAdapter() as Adapter;
    const app = await serveCleanup(base);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const truncating = interceptInternal(base, async (method, table, args, call) => {
      if (method === "update" && table === COMMIT_EVENT_OUTBOX_TABLE && typeof args[1]?.decision === "string") {
        return call(args[0], { ...args[1], decision: args[1].decision.slice(0, 10) });
      }
      return call(...args);
    });
    const deliveries: unknown[] = [];
    const result = await drainCommitEvents(truncating, {
      now: () => Date.now() + 1_000,
      resolve: async () => ({ action: "cleanup", payload: { objectId: "obj-1", note: "x".repeat(100) } }),
      deliver: async (event) => void deliveries.push(event.decision),
    });
    expect(result).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(deliveries).toEqual([]);
    const [row] = await events(base);
    expect(row).toMatchObject({ state: "queued", decision: "" });
    expect(String(row.last_error)).toContain("did not store the commit event's decision");
  });

  it("rolls the authorization back when the database cuts its state short, then delivers the event once", async () => {
    const base = memoryAdapter() as Adapter;
    const app = await serveCleanup(base);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    // A too-small state column (non-strict MySQL) would keep "author".
    const truncating = interceptInternal(base, async (method, table, args, call) => {
      if (method === "update" && table === COMMIT_EVENT_OUTBOX_TABLE && args[1]?.state === "authorized") {
        return call(args[0], { ...args[1], state: "author" });
      }
      return call(...args);
    });
    const sink: unknown[] = [];
    const options = {
      resolve: async () => ({ action: "cleanup" as const, payload: { objectId: "obj-1" } }),
      deliver: async (event: { decision: unknown }) => void sink.push(event.decision),
    };
    expect(await drainCommitEvents(truncating, { ...options, now: () => Date.now() + 1_000 }))
      .toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(sink).toEqual([]);
    const [row] = await events(base);
    expect(row).toMatchObject({ state: "queued", decision: "" });
    expect(String(row.last_error)).toContain("did not store the commit event's state");
    const later = () => Date.now() + 10 * 60_000;
    expect(await drainCommitEvents(base, { ...options, now: later })).toMatchObject({ claimed: 1, delivered: 1 });
    expect(await drainCommitEvents(base, { ...options, now: later })).toMatchObject({ claimed: 0 });
    expect(sink).toEqual([{ objectId: "obj-1" }]);
    expect(await events(base)).toEqual([]);
  });

  it("retries an event, without resolving it, when a configured fenceNamespaces returns no array", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    let resolved = 0;
    const result = await drainCommitEvents(db, {
      now: () => Date.now() + 1_000,
      fenceNamespaces: () => null as any,
      resolve: async (event, ctx) => {
        resolved += 1;
        return resolveByReferences(event, ctx);
      },
      deliver: async () => {},
    });
    expect(result).toMatchObject({ claimed: 1, retried: 1 });
    expect(resolved).toBe(0);
    expect(String((await events(db))[0].last_error)).toContain("fenceNamespaces must return an array");
  });

  it("rejects an unknown decision and retries the event", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const result = await drainCommitEvents(db, {
      resolve: async () => ({ action: "delete-now" }) as any,
      deliver: async () => {},
    });
    expect(result).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect((await events(db))[0]).toMatchObject({ state: "queued" });
  });

  it.each([
    ["limit 1 behind one older look-alike", 1, 1],
    ["the default limit behind more look-alikes than it", 60, undefined],
  ])("is not starved by look-alike namespaces: %s", async (_name, lookAlikes, limit) => {
    const base = memoryAdapter() as Adapter;
    const app = await serveCleanup(base, undefined, { tenant: "tenant-a" });
    await app.attach("att:a", "obj:a");
    expect((await app.remove("att:a")).body.result.ok).toBe(true);
    await insertLookAlikes(base, lookAlikes, new Date(Date.now() - 60_000).toISOString());
    const store = new FakeObjectStore();
    const result = await drainCommitEvents(foldingCollation(base), {
      namespace: "tenant-a",
      limit,
      now: () => Date.now() + 1_000,
      resolve: resolveByReferences,
      deliver: deliverTo(store),
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1 });
    expect(store.logicalDeletions).toEqual(["obj:a"]);
    // The look-alikes stay for their own drainers, unclaimed.
    const left = await events(base);
    expect(left).toHaveLength(lookAlikes);
    expect(left.every((row) => Number(row.generation) === 0)).toBe(true);
  });

  it("claims at most limit events of the exact namespace among look-alikes", async () => {
    const base = memoryAdapter() as Adapter;
    const app = await serveCleanup(base, undefined, { tenant: "tenant-a" });
    for (const i of [1, 2, 3]) {
      await app.attach(`att:${i}`, `obj:${i}`);
      expect((await app.remove(`att:${i}`)).body.result.ok).toBe(true);
    }
    await insertLookAlikes(base, 5, new Date(Date.now() - 60_000).toISOString());
    const result = await drainCommitEvents(foldingCollation(base), {
      namespace: "tenant-a",
      limit: 2,
      now: () => Date.now() + 1_000,
      resolve: resolveByReferences,
      deliver: async () => {},
    });
    expect(result).toMatchObject({ claimed: 2, delivered: 2 });
    expect((await events(base)).filter((row) => row.namespace === "tenant-a")).toHaveLength(1);
  });

  it("scans a namespace in one bounded query, whatever the backlog of look-alikes at the same deadline", async () => {
    const base = memoryAdapter() as Adapter;
    const app = await serveCleanup(base, undefined, { tenant: "tenant-a" });
    await app.attach("att:a", "obj:a");
    expect((await app.remove("att:a")).body.result.ok).toBe(true);
    // Thousands of look-alikes, all due at one instant before the real event.
    await insertLookAlikes(base, 3_000, new Date(Date.now() - 60_000).toISOString());
    const seen = { scans: [] as any[][] };
    const result = await drainCommitEvents(foldingCollation(base, seen), {
      namespace: "tenant-a",
      now: () => Date.now() + 1_000,
      resolve: resolveByReferences,
      deliver: async () => {},
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1 });
    // One scan, with a fixed number of scalar parameters.
    expect(seen.scans).toHaveLength(1);
    expect(seen.scans[0]).toEqual([
      { field: "next_attempt_at", op: "lte", value: expect.any(String) },
      { field: "namespace_key", op: "eq", value: commitEventNamespaceKey("tenant-a") },
    ]);
    const left = await events(base);
    expect(left).toHaveLength(3_000);
    expect(left.every((row) => Number(row.generation) === 0 && Number(row.attempts) === 0)).toBe(true);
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

  it.each([
    ["scoped to tenant-a", "tenant-a"],
    ["unscoped", undefined],
  ])("never resolves a row whose namespace does not match its key (%s), and retries it out of the scan", async (_mode, namespace) => {
    const db = memoryAdapter() as Adapter;
    await ensureCommitEventTables(db);
    const old = new Date(Date.now() - 2_000).toISOString();
    await insertQueuedEvent(db, "forged", "tenant-b", "obj-b", old, commitEventNamespaceKey("tenant-a"));
    await insertQueuedEvent(db, "real", "tenant-a", "obj-a", new Date(Date.now() - 1_000).toISOString());
    const resolved: string[] = [];
    const drain = () => drainCommitEvents(db, {
      namespace,
      limit: 1,
      resolve: async (event) => {
        resolved.push(event.id);
        return { action: "skip" };
      },
      deliver: async () => {},
    });
    // The older forged row takes the one slot once, then waits out its backoff.
    expect(await drain()).toMatchObject({ claimed: 1, retried: 1 });
    expect(resolved).toEqual([]);
    const forged = (await events(db)).find((row) => row.id === "forged")!;
    expect(String(forged.last_error)).toContain("does not match its namespace_key");
    expect(String(forged.next_attempt_at) > new Date().toISOString()).toBe(true);
    expect(await drain()).toMatchObject({ claimed: 1, skipped: 1 });
    expect(resolved).toEqual(["real"]);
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
    const drain = (namespace: string) => drainCommitEvents(db, {
      namespace,
      limit: 1,
      resolve: async () => ({ action: "cleanup" }),
      deliver: async () => {},
    });
    await expect(drain(lone)).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });

    // Deletes in the ill-formed namespace fail on every route, enqueueing nothing.
    await db.create({ model: "attachment", data: { id: "att:1", objectId: "obj-1" }, namespace: lone } as any);
    const bad = await serveCleanup(db, undefined, { tenant: lone });
    expect((await bad.remove("att:1")).body.result.ok).toBe(false);
    expect((await bad.transact([{ resource: "attachment", operation: "delete", id: "att:1" }])).body.result?.ok).not.toBe(true);
    const pushed = await bad.push([{ resource: "attachment", operation: "delete", id: "att:1" }]);
    expect(pushed.status).not.toBe(500);
    expect(pushed.body.result).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
    expect(await events(db)).toEqual([]);

    // The U+FFFD namespace drains its own event at limit 1, even behind an
    // older row stored with the lossy key of the lone surrogate.
    const good = await serveCleanup(db, undefined, { tenant: replacement });
    await good.attach("att:2", "obj-2");
    expect((await good.remove("att:2")).body.result.ok).toBe(true);
    const lossy = createHash("sha256").update(lone, "utf8").digest("hex");
    expect(lossy).toBe(commitEventNamespaceKey(replacement));
    await insertQueuedEvent(db, "lossy", lone, "obj-x", new Date(Date.now() - 60_000).toISOString(), lossy);
    expect(await drain(replacement)).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(await drain(replacement)).toMatchObject({ claimed: 1, delivered: 1 });
    expect((await events(db)).map((row) => row.id)).toEqual(["lossy"]);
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
  ])("refuses deletes and drains on MySQL while %s uses %s, deleting nothing", async (table, engine) => {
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

    // A queued event (written before the table was converted, say) is not claimed.
    await insertQueuedEvent(base, "queued", "datafn", "obj-1", new Date(Date.now() - 60_000).toISOString());
    let resolved = 0;
    const drain = drainCommitEvents(db, {
      resolve: async () => {
        resolved += 1;
        return { action: "cleanup" };
      },
      deliver: async () => {},
    });
    await expect(drain).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
    await expect(ensureCommitEventTables(db, "datafn")).rejects.toThrow(`${table} uses ${engine}`);
    expect(resolved).toBe(0);
    expect(await events(base)).toMatchObject([{ id: "queued", state: "queued", generation: 0, attempts: 0 }]);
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
    const delivered: string[] = [];
    const result = await drainCommitEvents(db, {
      resolve: async () => ({ action: "cleanup" }),
      deliver: async (event) => {
        delivered.push((event.payload as { objectId: string }).objectId);
      },
    });
    expect(result).toMatchObject({ claimed: 2, delivered: 2 });
    expect(delivered.sort()).toEqual(["obj-1", "obj-2"]);
    expect(await attachmentIds(base)).toEqual([]);
    expect(reads.engine).toBe(1);
  });

  it("retries an event whose fenceNamespaces names a namespace that is not well-formed, without resolving it", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    let resolved = 0;
    const result = await drainCommitEvents(db, {
      fenceNamespaces: () => ["t-\uDC00"],
      resolve: async () => {
        resolved += 1;
        return { action: "skip" };
      },
      deliver: async () => {},
    });
    expect(result).toMatchObject({ claimed: 1, retried: 1 });
    expect(resolved).toBe(0);
    expect(String((await events(db))[0].last_error)).toContain("well-formed");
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

  it("leaves an event whose claim failed for a later drain and settles the others", async () => {
    const base = memoryAdapter() as Adapter;
    const app = await serveCleanup(base);
    for (const i of [1, 2]) {
      await app.attach(`att:${i}`, `obj-${i}`);
      expect((await app.remove(`att:${i}`)).body.result.ok).toBe(true);
    }
    let failClaims = 1;
    const db = interceptInternal(base, async (method, table, args, call) => {
      const isClaim = method === "update" && table === COMMIT_EVENT_OUTBOX_TABLE &&
        args[0].some((clause: any) => clause.field === "state");
      if (isClaim && failClaims > 0) {
        failClaims -= 1;
        throw new Error("could not serialize access due to concurrent update");
      }
      return call(...args);
    });
    const errors: string[] = [];
    const store = new FakeObjectStore(["obj-1", "obj-2"]);
    const options = {
      now: () => Date.now() + 1_000,
      logger: { error: (message: string) => errors.push(message) } as any,
      resolve: resolveByReferences,
      deliver: deliverTo(store),
    };
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(errors).toEqual(["Commit event could not be claimed"]);
    expect(await events(base)).toHaveLength(1);
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 1, delivered: 1 });
    expect([...store.logicalDeletions].sort()).toEqual(["obj-1", "obj-2"]);
  });

  it.each([
    ["leaseMs", { leaseMs: 1e20 }],
    ["retry.baseMs", { retry: { baseMs: MAX_COMMIT_EVENT_DELAY_MS + 1 } }],
    ["retry.maxMs", { retry: { maxMs: Infinity } }],
  ])("refuses a %s beyond the longest delay before claiming", async (_name, extra) => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    await expect(drainCommitEvents(db, {
      ...extra,
      now: () => Date.now() + 1_000,
      resolve: resolveByReferences,
      deliver: async () => {},
    })).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
    expect((await events(db))[0]).toMatchObject({ generation: 0 });
  });

  it("defers an event asked to wait longer than the longest delay by that delay", async () => {
    const db = memoryAdapter() as Adapter;
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const now = Date.now() + 1_000;
    const result = await drainCommitEvents(db, {
      now: () => now,
      resolve: async () => ({ action: "defer", delayMs: Infinity }),
      deliver: async () => {},
    });
    expect(result).toMatchObject({ claimed: 1, deferred: 1, retried: 0 });
    expect((await events(db))[0].next_attempt_at).toBe(new Date(now + MAX_COMMIT_EVENT_DELAY_MS).toISOString());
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

  it("drains through the Drizzle adapter on PostgreSQL: claims, decides, delivers and acknowledges each event once", { timeout: 60_000 }, async () => {
    const db = drizzleAdapter({ db: drizzlePglite(new PGlite()), dialect: "postgres" } as any) as Adapter;
    await ensureCommitEventTables(db, "datafn");
    const at = new Date(Date.now() - 1_000).toISOString();
    for (const objectId of ["obj-clean", "obj-kept", "obj-later"]) {
      await insertQueuedEvent(db, `event:${objectId}`, "datafn", objectId, at);
    }
    const store = new FakeObjectStore();
    const drain = () => drainCommitEvents(db, {
      namespace: "datafn",
      now: () => Date.now() + 1_000,
      resolve: async (event, ctx) => {
        // The decision's transaction sees the event row it fenced.
        expect(await ctx.db.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }])).toBeTruthy();
        const { objectId } = event.payload as { objectId: string };
        if (objectId === "obj-kept") return { action: "skip" };
        if (objectId === "obj-later") return { action: "defer", delayMs: 60_000 };
        return { action: "cleanup", payload: { objectId } };
      },
      deliver: deliverTo(store),
    });
    expect(await drain()).toMatchObject({ claimed: 3, delivered: 1, skipped: 1, deferred: 1, retried: 0, lost: 0 });
    expect(await drain()).toMatchObject({ claimed: 0 });
    expect(store.logicalDeletions).toEqual(["obj-clean"]);
    const left = await db.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, []);
    expect(objectIdsOf(left)).toEqual(["obj-later"]);
    expect(left[0]).toMatchObject({ state: "queued", generation: 1 });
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

/**
 * `db` whose outbox rows a database trigger rewrites whenever a drainer
 * claims one (the claim's update sets `attempts`): `rewrite` returns the
 * columns written after the claim's own update, or nothing to leave the row.
 */
function rewritingClaims(db: Adapter, rewrite: (row: Record<string, unknown>) => Record<string, unknown> | undefined): Adapter {
  const internal = new Proxy(db.internal as any, {
    get(target, method) {
      const value = Reflect.get(target, method, target);
      if (typeof value !== "function") return value;
      if (method !== "update") return value.bind(target);
      return async (table: string, where: any[], data: Record<string, unknown>, ...rest: any[]) => {
        const updated = await value.call(target, table, where, data, ...rest);
        if (table === COMMIT_EVENT_OUTBOX_TABLE && "attempts" in data && updated > 0) {
          const id = where.find((condition) => condition.field === "id")!.value;
          const row = await target.findOne(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: id }]);
          const changes = row ? rewrite(row) : undefined;
          if (changes) await target.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: id }], changes);
        }
        return updated;
      };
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

describe.each(variants)("DATA-54 commit event claims read back the stored row (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  const outboxRow = async (db: Adapter) => {
    const rows = await events(db);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it("does not resolve or deliver a queued event whose payload changed in its claim, and retries it", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1", "obj-rewritten"]);
    const resolved: string[] = [];
    const resolve = async (event: DatafnCommitEvent, ctx: { db: Adapter }) => {
      resolved.push(JSON.stringify(event.payload));
      return resolveByReferences(event, ctx);
    };
    let now = Date.now();
    const rewritten = rewritingClaims(db, () => ({ payload: JSON.stringify({ objectId: "obj-rewritten" }) }));

    const first = await drainCommitEvents(rewritten, { now: () => now, resolve, deliver: deliverTo(store) });
    expect(first).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(resolved).toEqual([]);
    expect(store.calls).toEqual([]);
    expect(await outboxRow(db)).toMatchObject({ state: "queued" });
    expect(String((await outboxRow(db)).last_error)).toContain("payload changed while it was claimed");

    // The next claim reads the stored row back unchanged, so the event is
    // resolved and delivered from exactly what is stored.
    now += 24 * 60 * 60 * 1000;
    const second = await drainCommitEvents(db, { now: () => now, resolve, deliver: deliverTo(store) });
    expect(second).toMatchObject({ claimed: 1, delivered: 1 });
    expect(resolved).toEqual([JSON.stringify({ objectId: "obj-rewritten" })]);
    expect(store.logicalDeletions).toEqual(["obj-rewritten"]);
  });

  it("does not deliver an authorized event whose decision changed in its claim", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    let now = Date.now();
    // Authorized, but the first delivery fails before the sink acts.
    const failing = await drainCommitEvents(db, {
      now: () => now,
      resolve: resolveByReferences,
      deliver: async () => { throw new Error("sink unavailable"); },
    });
    expect(failing).toMatchObject({ claimed: 1, retried: 1 });
    const authorized = await outboxRow(db);
    expect(authorized.state).toBe("authorized");

    now += 24 * 60 * 60 * 1000;
    const delivered: unknown[] = [];
    const deliver = async (event: any, receipt: any) => {
      delivered.push(event.decision);
      return deliverTo(store)(event, receipt);
    };
    const rewritten = rewritingClaims(db, () => ({ decision: JSON.stringify({ objectId: "obj-other" }) }));
    expect(await drainCommitEvents(rewritten, { now: () => now, resolve: resolveByReferences, deliver }))
      .toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(delivered).toEqual([]);
    expect(store.calls).toEqual([]);
    expect(String((await outboxRow(db)).last_error)).toContain("decision changed while it was claimed");
  });

  it("rolls back an authorization when the event's stored payload changed while it was resolved, without delivering", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const before = await outboxRow(db);
    const store = new FakeObjectStore(["obj-1"]);
    const result = await drainCommitEvents(db, {
      resolve: async (event, ctx) => {
        const decision = await resolveByReferences(event, ctx);
        // A trigger rewrites the payload in the decision's transaction.
        await ctx.db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], {
          payload: JSON.stringify({ objectId: "obj-rewritten" }),
        });
        return decision;
      },
      deliver: deliverTo(store),
    });
    expect(result).toMatchObject({ claimed: 1, retried: 1, delivered: 0 });
    expect(store.calls).toEqual([]);
    // The authorization and the rewrite rolled back together.
    const after = await outboxRow(db);
    expect(after).toMatchObject({ state: "queued", payload: before.payload });
    expect(String(after.decision ?? "")).toBe(String(before.decision ?? ""));
    expect(String(after.last_error)).toContain("payload changed while it was claimed");
  });
});

/**
 * DATA-54: commit events enqueued with DataFn deletes and drained into an
 * application cleanup. Runs on the memory adapter (transactions with
 * rollback) and on PostgreSQL through PGlite; truly concurrent PostgreSQL
 * sessions are in commit-events-postgres.test.ts.
 */
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect, type PostgresPool, type PostgresPoolClient, type PostgresQueryResult } from "kysely";
import { kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { describe, expect, it } from "vitest";
import {
  COMMIT_EVENT_FENCE_TABLE,
  COMMIT_EVENT_OUTBOX_TABLE,
  DatafnCommitEventsError,
  datafnCommitEventsPlugin,
  drainCommitEvents,
  getDatafnCommitEventsConfig,
  type DatafnCommitEvent,
} from "../src/execution/commit-events.js";
import {
  attachmentCleanupPlugin,
  attachUnlessRetired,
  deliverTo,
  EVENT_TYPE,
  FakeObjectStore,
  namespaced,
  resolveAndRetire,
  resolveByReferences,
  serveCleanup,
} from "./helpers/commit-events-fixture.js";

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
    schema: { note: "note", attachment: "attachment", retiredObject: "retiredObject" },
  }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "note" (id text primary key, "__ns" text, title text)`);
  await db.rawSql!.execute(`CREATE TABLE "attachment" (id text primary key, "__ns" text, "objectKey" text, "noteId" text)`);
  await db.rawSql!.execute(`CREATE TABLE "retiredObject" (id text primary key, "__ns" text, "eventId" text)`);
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
 * changed. Each transaction's statements are logged to `transactions`.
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
          return value.call(internal, table, ...args);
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

const events = async (db: Adapter) => {
  try {
    return await db.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, []);
  } catch {
    return [];
  }
};

const objectKeysOf = (rows: Array<Record<string, unknown>>) =>
  rows.map((row) => (JSON.parse(String(row.payload)) as { objectKey: string }).objectKey).sort();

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
    expect(objectKeysOf(rows)).toEqual(["obj-1", "obj-2", "obj-3"]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    for (const row of rows) {
      expect(row).toMatchObject({ namespace: "datafn", type: EVENT_TYPE, resource: "attachment", state: "queued" });
    }
    expect(rows.map((row) => row.record_id).sort()).toEqual(["att:1", "att:2", "att:3"]);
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
    expect(objectKeysOf(await events(db))).toEqual(["obj-1", "obj-2"]);
  });

  it("leaves no event when the deleting write rolls back", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    await app.attach("att:2", "obj-2");

    // /transact: the delete's step commits only with the failing insert after it.
    const rolledBack = await app.transact([
      { resource: "attachment", operation: "delete", id: "att:1" },
      { resource: "attachment", operation: "insert", id: "att:2", record: { objectKey: "dup" } },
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
        await store.delete(event.decision.objectKey, ctx.idempotencyKey);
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
      where: [{ field: "objectKey", operator: "eq", value: "obj-shared" }],
      namespace: "tenant-a",
    } as any);
    expect(unscoped.map((row: any) => row.id)).toEqual(["att:b"]);

    // Each tenant has its own objects; the sink addresses them by namespace.
    const store = new FakeObjectStore(["tenant-a/obj-shared", "tenant-b/obj-shared"]);
    const result = await drainCommitEvents(namespaced(db), {
      resolve: resolveByReferences,
      deliver: async (authorized, ctx) =>
        store.delete(`${authorized.namespace}/${(authorized.decision as { objectKey: string }).objectKey}`, ctx.idempotencyKey),
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1, skipped: 0 });
    expect(store.logicalDeletions).toEqual(["tenant-a/obj-shared"]);
    expect(store.objects.has("tenant-b/obj-shared")).toBe(true);
  });

  it("refuses a new reference to an object once its cleanup is decided, before and after delivery", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const store = new FakeObjectStore(["obj-1"]);
    const refusals: string[] = [];
    const result = await drainCommitEvents(db, {
      resolve: resolveAndRetire,
      deliver: async (event, ctx) => {
        // Decided but not yet deleted: a reference now would outlive its object.
        await attachUnlessRetired(db, "datafn", "att:2", "obj-1").catch((error) => refusals.push(String(error)));
        await deliverTo(store)(event, ctx);
      },
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1 });
    await expect(attachUnlessRetired(db, "datafn", "att:3", "obj-1")).rejects.toThrow(/obj-1 is retired/);
    expect(refusals).toEqual(["Error: object obj-1 is retired"]);
    expect(await attachmentIds(db)).toEqual([]);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    // A key that was never retired is still accepted.
    await attachUnlessRetired(db, "datafn", "att:4", "obj-2");
    expect(await attachmentIds(db)).toEqual(["att:4"]);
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
    expect(objectKeysOf(await events(db))).toEqual(["obj-2"]);
    expect(await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).toEqual([
      expect.objectContaining({ id: "datafn", namespace: "datafn" }),
    ]);
  });

  it("recreates a missing fence row inside the write", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    await app.attach("att:1", "obj-1");
    // A namespace restored without its fence row (the cache still says ready).
    await db.internal.delete(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: "datafn" }]);
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect(await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).toHaveLength(1);
    expect(objectKeysOf(await events(db))).toEqual(["obj-1"]);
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
    expect(objectKeysOf(await events(base))).toEqual(["obj-1", "obj-2", "obj-3"]);
  });

  it("deletes as before when commit events are not installed", async () => {
    const db = withoutTransactions(memoryAdapter() as Adapter);
    const app = await serveCleanup(db, []);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    expect(await attachmentIds(db)).toEqual([]);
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
    // The event's fence and the extra ones (created on first use), all before the snapshot.
    expect(beforeRead.filter((step) => step === `update ${COMMIT_EVENT_FENCE_TABLE}`)).toHaveLength(3);
    expect(resolveTx.slice(firstRead).some((step) => step.includes(COMMIT_EVENT_FENCE_TABLE))).toBe(false);
    expect((await db.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).map((row) => row.id).sort()).toEqual([
      "aa-shared", "datafn", "zz-shared",
    ]);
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
});

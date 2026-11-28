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
  deliverTo,
  EVENT_TYPE,
  FakeObjectStore,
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
  const db = kyselyAdapter({ db: kysely, dialect: "postgres", schema: { note: "note", attachment: "attachment" } }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "note" (id text primary key, "__ns" text, title text)`);
  await db.rawSql!.execute(`CREATE TABLE "attachment" (id text primary key, "__ns" text, "objectKey" text, "noteId" text)`);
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

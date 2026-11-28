/**
 * DATA-54: commit events under truly concurrent PostgreSQL sessions. PGlite
 * has one session, so these run only against a PostgreSQL server named by
 * DATAFN_TEST_POSTGRES_URL (skipped otherwise), at its default READ COMMITTED
 * isolation. Each "process" is its own connection pool; a restart is a new
 * pool over the same database.
 */
import pg from "pg";
import { Kysely, PostgresDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMMIT_EVENT_OUTBOX_TABLE,
  datafnCommitEventsPlugin,
  drainCommitEvents,
  ensureCommitEventTables,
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

const url = process.env.DATAFN_TEST_POSTGRES_URL;
// CI (.github/workflows/datafn-postgres.yml) sets this, so a missing server
// fails the suite instead of skipping it.
if (!url && process.env.DATAFN_TEST_POSTGRES_REQUIRED === "1") {
  throw new Error("DATAFN_TEST_POSTGRES_REQUIRED is set but DATAFN_TEST_POSTGRES_URL is not");
}
const run = `${process.pid}_${Date.now()}`;
const noteTable = `data54_note_${run}`;
const attachmentTable = `data54_attachment_${run}`;

const processes = new Map<Adapter, Kysely<any>>();

/** A new connection pool over the database, as a separate process would have. */
function startProcess(max = 4): Adapter {
  const kysely = new Kysely<any>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max }) }),
  });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "postgres",
    schema: { note: noteTable, attachment: attachmentTable },
  }) as Adapter;
  processes.set(db, kysely);
  return db;
}

async function stopProcess(db: Adapter): Promise<void> {
  const kysely = processes.get(db);
  processes.delete(db);
  await kysely?.destroy();
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Whether `promise` is still pending after `ms`. */
async function stillPending(promise: Promise<unknown>, ms = 300): Promise<boolean> {
  const marker = Symbol("pending");
  const winner = await Promise.race([promise.then(() => null, () => null), new Promise((done) => setTimeout(() => done(marker), ms))]);
  return winner === marker;
}

let admin: Adapter;

describe.skipIf(!url)("DATA-54 commit events on a PostgreSQL server", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    admin = startProcess();
    await admin.rawSql!.execute(`CREATE TABLE "${noteTable}" (id text primary key, "__ns" text, title text)`);
    await admin.rawSql!.execute(`CREATE TABLE "${attachmentTable}" (id text primary key, "__ns" text, "objectId" text, "noteId" text)`);
  });

  afterAll(async () => {
    const failures: unknown[] = [];
    const attempt = async (step: () => Promise<unknown> | undefined) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    try {
      await attempt(() => admin?.rawSql?.execute(`DROP TABLE IF EXISTS "${noteTable}"`));
      await attempt(() => admin?.rawSql?.execute(`DROP TABLE IF EXISTS "${attachmentTable}"`));
      await attempt(() => admin?.rawSql?.query(`DELETE FROM "${COMMIT_EVENT_OUTBOX_TABLE}" WHERE "type" = ?`, [EVENT_TYPE]));
    } finally {
      await Promise.all([...processes.values()].map((kysely) => kysely.destroy()));
    }
    if (failures.length > 0) throw new AggregateError(failures, "PostgreSQL cleanup failed");
  });

  /** Removes events and rows left by an earlier test. */
  async function reset(): Promise<void> {
    await admin.rawSql!.execute(`DELETE FROM "${attachmentTable}"`);
    await admin.rawSql!.execute(`DELETE FROM "${noteTable}"`);
    await ensureCommitEventTables(admin);
    await admin.rawSql!.query(`DELETE FROM "${COMMIT_EVENT_OUTBOX_TABLE}" WHERE "type" = ?`, [EVENT_TYPE]);
  }

  const events = async () =>
    (await admin.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "type", op: "eq", value: EVENT_TYPE }]));

  it("resolves only after an in-flight write that reattaches the object commits, and then skips it", async () => {
    await reset();
    const writer = startProcess();
    const app = await serveCleanup(writer, [
      datafnCommitEventsPlugin({
        resources: ["attachment"],
        async onDelete(ctx) {
          if (ctx.record.objectId === "obj-hold") {
            holdEntered.resolve();
            await holdRelease.promise;
            return;
          }
          await ctx.enqueueCommitEvent({ type: EVENT_TYPE, payload: { objectId: ctx.record.objectId as string } });
        },
      }),
    ]);
    const holdEntered = deferred();
    const holdRelease = deferred();
    await app.attach("att:1", "obj-1");
    await app.attach("att:hold", "obj-hold");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);

    // One write reattaches obj-1 and is held open, before it commits, by a
    // second step's delete hook. Its transaction holds the namespace fence.
    const reattach = app.transact([
      { resource: "attachment", operation: "insert", id: "att:2", record: { objectId: "obj-1" } },
      { resource: "attachment", operation: "delete", id: "att:hold" },
    ]);
    await holdEntered.promise;

    const drainer = startProcess();
    const store = new FakeObjectStore(["obj-1"]);
    let resolveCalled = false;
    const drained = drainCommitEvents(drainer, {
      resolve: async (event, ctx) => {
        resolveCalled = true;
        return resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    });
    // The resolver waits for the fence: it has not been asked to decide.
    expect(await stillPending(drained)).toBe(true);
    expect(resolveCalled).toBe(false);

    holdRelease.resolve();
    expect((await reattach).body.result.ok).toBe(true);
    expect(await drained).toMatchObject({ claimed: 1, skipped: 1, delivered: 0 });
    expect(store.calls).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("makes a write that reaches the fence during a decision wait until the decision commits", async () => {
    await reset();
    const writer = startProcess();
    const app = await serveCleanup(writer);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);

    const decided = deferred();
    const finish = deferred();
    const drainer = startProcess();
    const store = new FakeObjectStore(["obj-1"]);
    const drained = drainCommitEvents(drainer, {
      resolve: async (event, ctx) => {
        const decision = await resolveByReferences(event, ctx);
        decided.resolve();
        await finish.promise;
        return decision;
      },
      deliver: deliverTo(store),
    });
    await decided.promise;

    const write = app.attach("att:2", "obj-other");
    expect(await stillPending(write)).toBe(true);
    finish.resolve();
    await drained;
    await write;
    // The decision committed first; the write was ordered after it.
    expect(store.logicalDeletions).toEqual(["obj-1"]);
  });

  it("delivers each event once across concurrent drainers in separate processes", async () => {
    await reset();
    const writer = startProcess();
    const app = await serveCleanup(writer);
    const keys = Array.from({ length: 12 }, (_, i) => `obj-${i}`);
    for (const [i, key] of keys.entries()) await app.attach(`att:${i}`, key);
    for (let i = 0; i < keys.length; i++) expect((await app.remove(`att:${i}`)).body.result.ok).toBe(true);

    const store = new FakeObjectStore(keys);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        drainCommitEvents(startProcess(2), { resolve: resolveByReferences, deliver: deliverTo(store) })),
    );
    expect(results.reduce((sum, result) => sum + result.delivered, 0)).toBe(keys.length);
    expect(store.calls).toHaveLength(keys.length);
    expect([...store.logicalDeletions].sort()).toEqual([...keys].sort());
    expect(await events()).toEqual([]);
  });

  it("recovers after a restart: a committed deletion survives, and a delivery cut off by a crash is redelivered once", async () => {
    await reset();
    const writer = startProcess();
    const app = await serveCleanup(writer, [attachmentCleanupPlugin()]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    await app.server.close?.();
    await stopProcess(writer);

    // The first worker authorizes the cleanup, deletes the object, and dies
    // before acknowledging it.
    const store = new FakeObjectStore(["obj-1"]);
    const crashed = deferred<string>();
    const doomed = startProcess();
    const start = Date.now();
    const doomedDrain = drainCommitEvents(doomed, {
      now: () => start,
      leaseMs: 1_000,
      resolve: resolveByReferences,
      deliver: async (event, ctx) => {
        await deliverTo(store)(event, ctx);
        crashed.resolve(ctx.idempotencyKey);
        await new Promise(() => {});
      },
    });
    void doomedDrain;
    const firstKey = await crashed.promise;
    const [orphaned] = await events();
    expect(orphaned).toMatchObject({ id: firstKey, state: "authorized", generation: 1 });

    // A restarted worker, after the lease, delivers it again with the same key.
    const restarted = startProcess();
    let resolvedAgain = false;
    const result = await drainCommitEvents(restarted, {
      now: () => start + 2_000,
      resolve: async (event: DatafnCommitEvent, ctx) => {
        resolvedAgain = true;
        return resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1 });
    expect(resolvedAgain).toBe(false);
    expect(store.calls.map((call) => call.idempotencyKey)).toEqual([firstKey, firstKey]);
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(await events()).toEqual([]);
    await stopProcess(doomed);
  });

  it("keeps the decision of a drainer whose lease expired while it resolved", async () => {
    await reset();
    const writer = startProcess();
    const app = await serveCleanup(writer);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);

    const store = new FakeObjectStore(["obj-1"]);
    const start = Date.now();
    const resolving = deferred();
    const finish = deferred();
    const slow = drainCommitEvents(startProcess(), {
      now: () => start,
      leaseMs: 1_000,
      resolve: async (event, ctx) => {
        const decision = await resolveByReferences(event, ctx);
        resolving.resolve();
        await finish.promise;
        return decision;
      },
      deliver: deliverTo(store),
    });
    await resolving.promise;

    // Past the lease: the next drainer reads the event as unresolved, and its
    // claim waits on the row until the slow drainer's decision commits. The
    // claim is conditional on the state it read, so it then claims nothing,
    // and the slow drainer, whose claim is still the latest, delivers.
    let resolvedAgain = false;
    const next = drainCommitEvents(startProcess(), {
      now: () => start + 2_000,
      resolve: async () => {
        resolvedAgain = true;
        return { action: "skip" };
      },
      deliver: deliverTo(store),
    });
    expect(await stillPending(next)).toBe(true);
    finish.resolve();

    expect(await next).toMatchObject({ claimed: 0, delivered: 0, skipped: 0 });
    expect(resolvedAgain).toBe(false);
    expect(await slow).toMatchObject({ claimed: 1, delivered: 1, lost: 0 });
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(await events()).toEqual([]);
  });

  it("enqueues one event when two processes delete the same record at once", async () => {
    await reset();
    const writer = startProcess();
    const other = startProcess();
    const app = await serveCleanup(writer);
    const second = await serveCleanup(other);
    await app.attach("att:1", "obj-1");
    await Promise.all([app.remove("att:1"), second.remove("att:1")]);
    expect((await events()).map((row) => row.record_id)).toEqual(["att:1"]);
  });
});

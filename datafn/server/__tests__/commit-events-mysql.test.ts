/**
 * DATA-54: commit events on a MySQL server (InnoDB at its default REPEATABLE
 * READ), through the Kysely adapter, with truly concurrent sessions. Opt-in:
 * runs only when DATAFN_TEST_MYSQL_URL names a scratch database
 * (mysql://user@host:port/database) and the `mysql2` driver is installed,
 * which @datafn/server does not depend on (`npm install --no-save mysql2`).
 * DATAFN_TEST_MYSQL_PASSWORD supplies the password, if any.
 * The guide's MySQL DDL (documentation/server/commit-events.mdx) is checked
 * on tables named for this run, then creates the shared commit-event tables
 * if they are missing; existing shared tables and other runs' rows are never
 * dropped or deleted. With DATAFN_TEST_MYSQL_COLLATION (for example the
 * case-, accent- and trailing-space-insensitive utf8mb4_general_ci), the
 * shared tables are created with that collation and must have it, which
 * shows DataFn's own tables need no particular one. Every write, drain and cleanup is scoped to a namespace
 * unique to this run. Each "process" is its own connection pool; a restart
 * is a new pool over the same database.
 */
import { INTERNAL_TABLE_SCHEMAS } from "../src/execution/internal-tables.js";
import { Kysely, MysqlDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMMIT_EVENT_FENCE_TABLE,
  COMMIT_EVENT_OUTBOX_TABLE,
  commitEventNamespaceKey,
  datafnCommitEventsPlugin,
  drainCommitEvents,
  ensureCommitEventTables,
  takeCommitEventFence,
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

const url = process.env.DATAFN_TEST_MYSQL_URL;
const collation = process.env.DATAFN_TEST_MYSQL_COLLATION;
// A run that must not skip sets this, so a missing server fails the suite.
if (!url && process.env.DATAFN_TEST_MYSQL_REQUIRED === "1") {
  throw new Error("DATAFN_TEST_MYSQL_REQUIRED is set but DATAFN_TEST_MYSQL_URL is not");
}

/** The guide's MySQL DDL for the commit-event tables, as statements. */
function guideDdl(): string[] {
  const guide = readFileSync(
    fileURLToPath(new URL("../../docs/content/docs/documentation/server/commit-events.mdx", import.meta.url)),
    "utf8",
  );
  const block = /```sql\n([\s\S]*?)```/.exec(guide)?.[1];
  if (!block) throw new Error("The commit-events guide has no sql block");
  return block.split(";").map((statement) => statement.trim()).filter(Boolean);
}

// Loaded at run time: the driver is not a dependency of @datafn/server.
let createPool: (config: Record<string, unknown>) => unknown;
const run = `${process.pid}_${Date.now()}`;
const noteTable = `data54_note_${run}`;
const attachmentTable = `data54_attachment_${run}`;
const NS = `data54-${run}`;
/** An extra fence namespace that sorts before NS. */
const EARLIER_NS = `aa-${run}`;
/** The namespace of the collation tests, and look-alikes a loose collation folds to it. */
const PAD_NS = `pad-${run}`;
const LOOK_ALIKES = [`${PAD_NS} `, PAD_NS.toUpperCase(), `p\u00e1d-${run}`];
const ddlOutbox = `data54_ddl_events_${run}`;
const ddlFences = `data54_ddl_fences_${run}`;
const runNamespaces = [NS, EARLIER_NS, PAD_NS, ...LOOK_ALIKES];

const processes = new Map<Adapter, Kysely<any>>();

/** A new connection pool over the database, as a separate process would have. */
function startProcess(max = 4): Adapter {
  const kysely = new Kysely<any>({
    dialect: new MysqlDialect({ pool: createPool({ ...connection(), connectionLimit: max }) as any }),
  });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "mysql",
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

/** Pool settings from DATAFN_TEST_MYSQL_URL, with the password from DATAFN_TEST_MYSQL_PASSWORD. */
function connection(): Record<string, unknown> {
  const parsed = new URL(url!);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username),
    password: process.env.DATAFN_TEST_MYSQL_PASSWORD ?? decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.slice(1)),
  };
}

let admin: Adapter;

describe.skipIf(!url)("DATA-54 commit events on a MySQL server", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const driver = "mysql2";
    try {
      ({ createPool } = (await import(/* @vite-ignore */ driver)) as { createPool: typeof createPool });
    } catch (error) {
      throw new Error(`DATAFN_TEST_MYSQL_URL is set but the mysql2 driver is not installed (npm install --no-save mysql2): ${String(error)}`);
    }
    admin = startProcess();
    // The guide's DDL must run as written: check it on tables named for this
    // run, which are dropped again, so the shared tables are never replaced.
    const ddl = guideDdl();
    const scratch = (statement: string) =>
      statement
        .replaceAll(`\`${COMMIT_EVENT_OUTBOX_TABLE}\``, `\`${ddlOutbox}\``)
        .replaceAll(`\`${COMMIT_EVENT_FENCE_TABLE}\``, `\`${ddlFences}\``);
    for (const statement of ddl) {
      expect(scratch(statement)).not.toBe(statement);
      await admin.rawSql!.execute(scratch(statement));
    }
    await admin.rawSql!.execute(`DROP TABLE IF EXISTS \`${ddlOutbox}\``);
    await admin.rawSql!.execute(`DROP TABLE IF EXISTS \`${ddlFences}\``);
    // Then the shared tables, as a migration would create them, if missing.
    for (const statement of ddl) {
      expect(statement).toMatch(/^CREATE TABLE IF NOT EXISTS /);
      expect(statement).toMatch(/DEFAULT CHARSET = utf8mb4;?$/);
      await admin.rawSql!.execute(collation ? `${statement} COLLATE = ${collation}` : statement);
    }
    const shared = await admin.rawSql!.query(
      "SELECT TABLE_NAME AS name, TABLE_COLLATION AS coll, " +
        "(SELECT COUNT(*) FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME AND c.COLUMN_NAME = 'namespace_key') AS keyed " +
        "FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME IN (?, ?) ORDER BY TABLE_NAME",
      [COMMIT_EVENT_FENCE_TABLE, COMMIT_EVENT_OUTBOX_TABLE],
    );
    // Tables kept from a build before namespace keys must be recreated.
    expect(Number(shared.find((table) => table.name === COMMIT_EVENT_OUTBOX_TABLE)?.keyed), "outbox has namespace_key").toBe(1);
    if (collation) expect(shared.map((table) => table.coll)).toEqual([collation, collation]);
    for (const [table, columns] of Object.entries(INTERNAL_TABLE_SCHEMAS)) {
      const cols = columns.map((c) => "\`" + c.name + "\` " + (c.primaryKey ? "VARCHAR(191) NOT NULL PRIMARY KEY" : c.type === "integer" ? "BIGINT" : "TEXT")).join(", ");
      await admin.rawSql!.execute("CREATE TABLE IF NOT EXISTS \`" + table + "\` (" + cols + ")");
    }
    await admin.rawSql!.execute(`CREATE TABLE \`${noteTable}\` (id varchar(191) primary key, \`__ns\` text, title text)`);
    await admin.rawSql!.execute(`CREATE TABLE \`${attachmentTable}\` (id varchar(191) primary key, \`__ns\` text, \`objectId\` text, \`noteId\` text)`);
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
      await attempt(() => admin?.rawSql?.execute(`DROP TABLE IF EXISTS \`${noteTable}\``));
      await attempt(() => admin?.rawSql?.execute(`DROP TABLE IF EXISTS \`${attachmentTable}\``));
      await attempt(() => admin?.rawSql?.execute(`DROP TABLE IF EXISTS \`${ddlOutbox}\``));
      await attempt(() => admin?.rawSql?.execute(`DROP TABLE IF EXISTS \`${ddlFences}\``));
      for (const namespace of runNamespaces) {
        // By namespace key: only this run's exact namespaces.
        const key = commitEventNamespaceKey(namespace);
        await attempt(() => admin?.rawSql?.query(`DELETE FROM \`${COMMIT_EVENT_OUTBOX_TABLE}\` WHERE \`namespace_key\` = ?`, [key]));
        await attempt(() => admin?.rawSql?.query(`DELETE FROM \`${COMMIT_EVENT_FENCE_TABLE}\` WHERE \`id\` = ?`, [key]));
      }
    } finally {
      await Promise.all([...processes.values()].map((kysely) => kysely.destroy()));
    }
    if (failures.length > 0) throw new AggregateError(failures, "MySQL cleanup failed");
  });

  /** Removes events and rows left by an earlier test. */
  async function reset(): Promise<void> {
    await admin.rawSql!.execute(`DELETE FROM \`${attachmentTable}\``);
    await admin.rawSql!.execute(`DELETE FROM \`${noteTable}\``);
    await ensureCommitEventTables(admin);
    for (const namespace of runNamespaces) {
      await admin.rawSql!.query(`DELETE FROM \`${COMMIT_EVENT_OUTBOX_TABLE}\` WHERE \`namespace_key\` = ?`, [commitEventNamespaceKey(namespace)]);
    }
  }

  const eventsOf = async (namespace: string) =>
    admin.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "namespace_key", op: "eq", value: commitEventNamespaceKey(namespace) }]);
  const events = () => eventsOf(NS);

  /** This run's server on `db`. */
  const serve = (db: Adapter, plugins?: unknown[]) => serveCleanup(db, plugins, { tenant: NS });
  /** Drains this run's events only. */
  const drain = (db: Adapter, options: Parameters<typeof drainCommitEvents>[1]) =>
    drainCommitEvents(db, { namespace: NS, ...options });

  it("resolves only after an in-flight write that reattaches the object commits, and then skips it", async () => {
    await reset();
    const writer = startProcess();
    const app = await serve(writer, [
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
    const drained = drain(drainer, {
      resolve: async (event, ctx) => {
        resolveCalled = true;
        return resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    });
    // The resolver waits for the fence: it has not been asked to decide.
    // Released before asserting, so a failure never leaves the write open.
    const waited = await stillPending(drained);
    const resolvedWhileHeld = resolveCalled;
    holdRelease.resolve();
    expect(waited).toBe(true);
    expect(resolvedWhileHeld).toBe(false);
    expect((await reattach).body.result.ok).toBe(true);
    expect(await drained).toMatchObject({ claimed: 1, skipped: 1, delivered: 0 });
    expect(store.calls).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("never fixes the snapshot before a later fence: a missing earlier-sorted fence row is created before the decision", async () => {
    await reset();
    // First use of the extra namespace: no fence row yet.
    await admin.rawSql!.query(`DELETE FROM \`${COMMIT_EVENT_FENCE_TABLE}\` WHERE \`id\` = ?`, [commitEventNamespaceKey(EARLIER_NS)]);
    const writer = startProcess();
    const holdEntered = deferred();
    const holdRelease = deferred();
    const app = await serve(writer, [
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
    await app.attach("att:1", "obj-1");
    await app.attach("att:hold", "obj-hold");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    // The reattaching write holds the event namespace's (NS) fence.
    const reattach = app.transact([
      { resource: "attachment", operation: "insert", id: "att:2", record: { objectId: "obj-1" } },
      { resource: "attachment", operation: "delete", id: "att:hold" },
    ]);
    await holdEntered.promise;

    const store = new FakeObjectStore(["obj-1"]);
    const drained = drain(startProcess(), {
      fenceNamespaces: () => [EARLIER_NS],
      resolve: resolveByReferences,
      deliver: deliverTo(store),
    });
    const waited = await stillPending(drained);
    holdRelease.resolve();
    expect(waited).toBe(true);
    expect((await reattach).body.result.ok).toBe(true);
    expect(await drained).toMatchObject({ claimed: 1, skipped: 1, delivered: 0 });
    expect(store.calls).toEqual([]);
    const [fence] = await admin.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: commitEventNamespaceKey(EARLIER_NS) }]);
    expect(fence).toMatchObject({ namespace: EARLIER_NS });
  });

  it("makes a write that reaches the fence during a decision wait until the decision commits", async () => {
    await reset();
    const writer = startProcess();
    const app = await serve(writer);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);

    const decided = deferred();
    const finish = deferred();
    const drainer = startProcess();
    const store = new FakeObjectStore(["obj-1"]);
    const drained = drain(drainer, {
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
    const waited = await stillPending(write);
    finish.resolve();
    expect(waited).toBe(true);
    await drained;
    await write;
    // The decision committed first; the write was ordered after it.
    expect(store.logicalDeletions).toEqual(["obj-1"]);
  });

  it("delivers each event once across concurrent drainers in separate processes", async () => {
    await reset();
    const writer = startProcess();
    const app = await serve(writer);
    const keys = Array.from({ length: 12 }, (_, i) => `obj-${i}`);
    for (const [i, key] of keys.entries()) await app.attach(`att:${i}`, key);
    for (let i = 0; i < keys.length; i++) expect((await app.remove(`att:${i}`)).body.result.ok).toBe(true);

    const store = new FakeObjectStore(keys);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        drain(startProcess(2), { resolve: resolveByReferences, deliver: deliverTo(store) })),
    );
    expect(results.reduce((sum, result) => sum + result.delivered, 0)).toBe(keys.length);
    expect(store.calls).toHaveLength(keys.length);
    expect([...store.logicalDeletions].sort()).toEqual([...keys].sort());
    expect(await events()).toEqual([]);
  });

  it("recovers after a restart: a committed deletion survives, and a delivery cut off by a crash is redelivered once", async () => {
    await reset();
    const writer = startProcess();
    const app = await serve(writer, [attachmentCleanupPlugin()]);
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
    const doomedDrain = drain(doomed, {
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
    const result = await drain(restarted, {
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
    const app = await serve(writer);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);

    const store = new FakeObjectStore(["obj-1"]);
    const start = Date.now();
    const resolving = deferred();
    const finish = deferred();
    const slow = drain(startProcess(), {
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
    // claim waits on the row until the slow drainer's decision commits.
    let resolvedAgain = false;
    const next = drain(startProcess(), {
      now: () => start + 2_000,
      resolve: async () => {
        resolvedAgain = true;
        return { action: "skip" };
      },
      deliver: deliverTo(store),
    });
    const waited = await stillPending(next);
    finish.resolve();
    expect(waited).toBe(true);

    expect(await next).toMatchObject({ claimed: 0, delivered: 0, skipped: 0 });
    expect(resolvedAgain).toBe(false);
    expect(await slow).toMatchObject({ claimed: 1, delivered: 1, lost: 0 });
    expect(store.logicalDeletions).toEqual(["obj-1"]);
    expect(await events()).toEqual([]);
  });

  it("drains only the exact namespace, past older look-alikes the collation matches, and stores a 100 KB decision whole", async () => {
    await reset();
    const ns = PAD_NS;
    // The look-alikes are older, so a scan by namespace text limited to one
    // row would read one of them first.
    const rows = [[`e0-${run}`, ns, 1_000], ...LOOK_ALIKES.map((namespace, i) => [`e${i + 1}-${run}`, namespace, 2_000 + i])] as const;
    for (const [id, namespace, ageMs] of rows) {
      const now = new Date(Date.now() - ageMs).toISOString();
      await admin.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
        id, namespace, namespace_key: commitEventNamespaceKey(namespace), type: "pad-test", resource: "attachment", record_id: id,
        payload: "{}", state: "queued", decision: "", generation: 0, fence_token: "", attempts: 0, next_attempt_at: now,
        last_error: "", created_at: now, updated_at: now,
      });
    }
    // A case-insensitive collation (the guide's default included) matches look-alikes by namespace text.
    const byText = await admin.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: ns }]);
    if (!collation || /_ci$/.test(collation)) expect(byText.length).toBeGreaterThan(1);
    const big = "x".repeat(100_000);
    const decisions: unknown[] = [];
    const resolved: string[] = [];
    const result = await drain(startProcess(), {
      namespace: ns,
      limit: 1,
      resolve: async (event) => {
        resolved.push(event.namespace);
        return { action: "cleanup", payload: { big } };
      },
      deliver: async (event) => void decisions.push(event.decision),
    });
    expect(result).toMatchObject({ claimed: 1, delivered: 1 });
    expect(resolved).toEqual([ns]);
    expect(decisions).toEqual([{ big }]);
    expect(await eventsOf(ns)).toEqual([]);
    for (const namespace of LOOK_ALIKES) {
      expect((await eventsOf(namespace)).map((row) => [row.namespace, Number(row.generation)])).toEqual([[namespace, 0]]);
    }
  });

  it("gives look-alike namespaces separate fences: one held does not block another's decision, its own does", async () => {
    await reset();
    const lookAlike = PAD_NS.toUpperCase();
    for (const namespace of [PAD_NS, lookAlike]) await ensureCommitEventTables(admin, namespace);
    const keys = (await admin.internal.findMany(COMMIT_EVENT_FENCE_TABLE, [])).map((row) => row.id);
    expect(keys).toEqual(expect.arrayContaining([commitEventNamespaceKey(PAD_NS), commitEventNamespaceKey(lookAlike)]));
    const now = new Date(Date.now() - 1_000).toISOString();
    const enqueue = async (id: string) => admin.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
      id, namespace: PAD_NS, namespace_key: commitEventNamespaceKey(PAD_NS), type: "fence-test", resource: "attachment",
      record_id: id, payload: "{}", state: "queued", decision: "", generation: 0, fence_token: "", attempts: 0,
      next_attempt_at: now, last_error: "", created_at: now, updated_at: now,
    });
    /** Holds `namespace`'s fence in an open transaction until released. */
    const hold = async (namespace: string) => {
      const entered = deferred();
      const release = deferred();
      const done = startProcess().transaction(async (tx) => {
        await takeCommitEventFence(tx as unknown as Adapter, namespace);
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      return async () => {
        release.resolve();
        await done;
      };
    };
    const options = {
      namespace: PAD_NS,
      resolve: async () => ({ action: "skip" as const }),
      deliver: async () => {},
    };

    await enqueue(`f1-${run}`);
    const releaseLookAlike = await hold(lookAlike);
    let notBlocked: unknown;
    try {
      notBlocked = await Promise.race([
        drainCommitEvents(startProcess(), options),
        new Promise((done) => setTimeout(() => done("blocked"), 5_000)),
      ]);
    } finally {
      await releaseLookAlike();
    }
    expect(notBlocked).toMatchObject({ claimed: 1, skipped: 1 });

    await enqueue(`f2-${run}`);
    const releaseOwn = await hold(PAD_NS);
    const drained = drainCommitEvents(startProcess(), options);
    const waited = await stillPending(drained);
    await releaseOwn();
    expect(waited).toBe(true);
    expect(await drained).toMatchObject({ claimed: 1, skipped: 1 });
  });

  it("enqueues one event when two processes delete the same record at once", async () => {
    await reset();
    const writer = startProcess();
    const other = startProcess();
    const app = await serve(writer);
    const second = await serve(other);
    await app.attach("att:1", "obj-1");
    await Promise.all([app.remove("att:1"), second.remove("att:1")]);
    expect((await events()).map((row) => row.record_id)).toEqual(["att:1"]);
  });
});

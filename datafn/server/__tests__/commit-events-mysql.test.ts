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
 * shared tables, their namespace columns included, are created with that
 * collation and must have it, which shows DataFn's own scan, claim and fence
 * need no particular one. (Namespace storage tooling selects by the namespace
 * text, so the guide's DDL gives that column utf8mb4_0900_bin.) Every write, drain and cleanup is scoped to a namespace
 * unique to this run. Each "process" is its own connection pool; a restart
 * is a new pool over the same database. DATAFN_TEST_MYSQL_ENGINE_DATABASE
 * names a second, empty scratch database on the same server for the engine
 * test. Before any DDL there, the test checks through the server that it is
 * not the suite's database (as the server compares names, letter case
 * included) and holds no table, and refuses it otherwise. It then creates the
 * commit-event tables, DataFn's internal tables and this run's attachment
 * table there, each without IF NOT EXISTS (a run that did not create a table
 * never owns it, also when two runs share the database), converts the
 * commit-event tables to MyISAM and back, and teardown drops exactly the
 * tables it created; the database itself is kept.
 */
import { INTERNAL_TABLE_SCHEMAS } from "../src/execution/internal-tables.js";
import { CompiledQuery, Kysely, MysqlDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
import {
  deferred,
  endEach,
  HOOK_MS,
  liveWork,
  SQL_LIMIT_SECONDS,
  stillPending,
  within,
  withAdminSession,
} from "./helpers/live-db-work.js";

const url = process.env.DATAFN_TEST_MYSQL_URL;
const collation = process.env.DATAFN_TEST_MYSQL_COLLATION;
const engineDatabase = process.env.DATAFN_TEST_MYSQL_ENGINE_DATABASE;
// A run that must not skip sets this, so a missing server fails the suite.
if (!url && process.env.DATAFN_TEST_MYSQL_REQUIRED === "1") {
  throw new Error("DATAFN_TEST_MYSQL_REQUIRED is set but DATAFN_TEST_MYSQL_URL is not");
}

/** The collation of each table's `namespace` column, in the order given. */
async function namespaceCollations(tables: string[]): Promise<string[]> {
  const rows = await admin.rawSql!.query(
    "SELECT TABLE_NAME AS name, COLLATION_NAME AS coll FROM information_schema.COLUMNS " +
      `WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'namespace' AND TABLE_NAME IN (${tables.map(() => "?").join(", ")})`,
    tables,
  );
  return tables.map((table) => String(rows.find((row) => row.name === table)?.coll));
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
let createConnection: (config: Record<string, unknown>) => {
  promise(): { query(sql: string, params?: unknown[]): Promise<unknown>; end(): Promise<void>; destroy(): void };
};
const run = `${process.pid}_${Date.now()}`;
const noteTable = `data54_note_${run}`;
const attachmentTable = `data54_attachment_${run}`;
const NS = `data54-${run}`;
/** An extra fence namespace whose key sorts before NS's, so the drainer takes its fence first. */
const EARLIER_NS = (() => {
  for (let i = 0; ; i++) {
    const candidate = `earlier-${run}-${i}`;
    if (commitEventNamespaceKey(candidate) < commitEventNamespaceKey(NS)) return candidate;
  }
})();
/** The namespace of the collation tests, and look-alikes a loose collation folds to it. */
const PAD_NS = `pad-${run}`;
const LOOK_ALIKES = [`${PAD_NS} `, PAD_NS.toUpperCase(), `p\u00e1d-${run}`];
const ddlOutbox = `data54_ddl_events_${run}`;
const ddlFences = `data54_ddl_fences_${run}`;
const runNamespaces = [NS, EARLIER_NS, PAD_NS, ...LOOK_ALIKES];

const processes = new Map<Adapter, Kysely<any>>();

/** Tracked writes, drains and checked-out connections of this suite. */
const work = liveWork();
const { gate, track } = work;

/** A new connection pool over the database, as a separate process would have. */
function startProcess(max = 4, database?: string): Adapter {
  const kysely = new Kysely<any>({
    dialect: work.countConnections(new MysqlDialect({
      pool: createPool({ ...connection(), ...(database ? { database } : {}), connectionLimit: max }) as any,
      // Per-session limits, so a lock a test or a leaked transaction holds
      // ends the waiting statement instead of blocking the suite, its reset
      // or its cleanup: row locks (innodb_lock_wait_timeout), metadata locks
      // a DELETE, DROP or CREATE waits on (lock_wait_timeout), and plain
      // reads (max_execution_time).
      onCreateConnection: async (session) => {
        await session.executeQuery(CompiledQuery.raw(`SET SESSION innodb_lock_wait_timeout = ${SQL_LIMIT_SECONDS}`));
        await session.executeQuery(CompiledQuery.raw(`SET SESSION lock_wait_timeout = ${SQL_LIMIT_SECONDS}`));
        await session.executeQuery(CompiledQuery.raw(`SET SESSION max_execution_time = ${SQL_LIMIT_SECONDS * 1000}`));
        // Recorded so a teardown can end the session if work is left running.
        const { rows } = await session.executeQuery<{ id: number }>(CompiledQuery.raw("SELECT CONNECTION_ID() AS id"));
        work.session(Number(rows[0].id));
      },
    })),
  });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "mysql",
    schema: { note: noteTable, attachment: attachmentTable },
  }) as Adapter;
  processes.set(db, kysely);
  work.addPool(kysely);
  return db;
}

/** Closes the process's pool; it stays registered with `work` until the close settles. */
async function stopProcess(db: Adapter): Promise<void> {
  const kysely = processes.get(db);
  if (!kysely) return;
  try {
    await work.closePool(kysely);
  } finally {
    processes.delete(db);
  }
}

/** MySQL's error for a KILL of a session that has already ended. */
const ER_NO_SUCH_THREAD = 1094;

/**
 * Ends those of this run's fixture sessions still open, from a short-lived
 * connection outside the pools (a teardown after a leak or a hung
 * statement). MySQL never reuses a session id while the server runs.
 */
async function terminateSessions(ids: readonly number[], signal: AbortSignal): Promise<void> {
  // Abortable until its end() settles: once the teardown's bound passes, the
  // admin connection is dropped, not waited for; an end() failure is reported.
  await withAdminSession(createConnection({ ...connection(), connectTimeout: 3_000 }).promise(), signal, (session) =>
    endEach(ids, (id) => session.query("KILL ?", [id]), {
      isGone: (error) => (error as { errno?: number }).errno === ER_NO_SUCH_THREAD,
      signal,
    }),
  );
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

/**
 * `db` whose transactions call `onUpdate` with the fence row id just before
 * each fence update is sent, so a test can tell which fence a drainer is
 * waiting on.
 */
function watchFenceUpdates(db: Adapter, onUpdate: (fenceId: string) => void): Adapter {
  const watchTx = (tx: any): Adapter =>
    new Proxy(tx, {
      get(obj, key) {
        const value = Reflect.get(obj, key, obj);
        if (key !== "internal") return typeof value === "function" ? value.bind(obj) : value;
        return new Proxy(value, {
          get(internal, method) {
            const call = Reflect.get(internal, method, internal);
            if (method !== "update" || typeof call !== "function") return typeof call === "function" ? call.bind(internal) : call;
            return (table: string, where: Array<{ value: unknown }>, ...rest: unknown[]) => {
              if (table === COMMIT_EVENT_FENCE_TABLE) onUpdate(String(where[0]?.value));
              return call.call(internal, table, where, ...rest);
            };
          },
        });
      },
    }) as Adapter;
  return new Proxy(db as any, {
    get(obj, key) {
      if (key === "transaction") {
        return (fn: (tx: Adapter) => Promise<unknown>, ...rest: unknown[]) =>
          obj.transaction((tx: Adapter) => fn(watchTx(tx)), ...rest);
      }
      const value = Reflect.get(obj, key, obj);
      return typeof value === "function" ? value.bind(obj) : value;
    },
  }) as Adapter;
}

let admin: Adapter;
/** The engine test's adapter on DATAFN_TEST_MYSQL_ENGINE_DATABASE, once it ran. */
let engineAdmin: Adapter | undefined;

/**
 * The tables teardown drops from the engine test's database: each added only
 * once this run's own CREATE TABLE of it succeeded.
 */
const engineOwned: string[] = [];

/**
 * Runs `statement`, a CREATE TABLE, without IF NOT EXISTS, so it fails on a
 * table another run created there, and owns the table once it succeeds.
 */
async function createOwnedTable(target: Adapter, statement: string): Promise<void> {
  const table = /^CREATE TABLE (?:IF NOT EXISTS )?`?([^`\s(]+)`?/i.exec(statement)?.[1];
  if (!table) throw new Error(`not a CREATE TABLE: ${statement}`);
  if (engineOwned.includes(table)) return;
  await target.rawSql!.execute(statement.replace(/^CREATE TABLE IF NOT EXISTS /i, "CREATE TABLE "));
  engineOwned.push(table);
}

/**
 * Claims DATAFN_TEST_MYSQL_ENGINE_DATABASE for the engine test, reading only:
 * it must be another database than the suite's, as the server resolves and
 * compares names (case-insensitively when lower_case_table_names is 1 or 2),
 * and hold no table, so every table there afterwards is one this run created.
 */
async function claimEngineDatabase(target: Adapter): Promise<void> {
  const [suite] = await admin.rawSql!.query("SELECT DATABASE() AS name, @@lower_case_table_names AS folding");
  const [engine] = await target.rawSql!.query(
    "SELECT DATABASE() AS name, (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()) AS tables",
  );
  const fold = (name: unknown) => (Number(suite.folding) === 0 ? String(name) : String(name).toLowerCase());
  if (engine.name == null || fold(engine.name) === fold(suite.name)) {
    throw new Error(
      `DATAFN_TEST_MYSQL_ENGINE_DATABASE (${engineDatabase}) is the suite's database ${String(suite.name)}; name a disposable one`,
    );
  }
  if (Number(engine.tables) !== 0) {
    throw new Error(
      `DATAFN_TEST_MYSQL_ENGINE_DATABASE (${engineDatabase}) holds ${String(engine.tables)} table(s); name an empty disposable database`,
    );
  }
}

/** DataFn's internal tables as the suite creates them on MySQL (string keys, InnoDB). */
function internalTableDdl(): string[] {
  return Object.entries(INTERNAL_TABLE_SCHEMAS).map(([table, columns]) => {
    const cols = columns.map((c) => "\`" + c.name + "\` " + (c.primaryKey ? "VARCHAR(191) NOT NULL PRIMARY KEY" : c.type === "integer" ? "BIGINT" : "TEXT")).join(", ");
    return "CREATE TABLE IF NOT EXISTS \`" + table + "\` (" + cols + ") ENGINE = InnoDB";
  });
}

const attachmentDdl = () =>
  `CREATE TABLE IF NOT EXISTS \`${attachmentTable}\` (id varchar(191) primary key, \`__ns\` text, \`objectId\` text, \`noteId\` text) ENGINE = InnoDB`;

describe.skipIf(!url)("DATA-54 commit events on a MySQL server", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    const driver = "mysql2";
    try {
      ({ createPool, createConnection } = (await import(/* @vite-ignore */ driver)) as {
        createPool: typeof createPool;
        createConnection: typeof createConnection;
      });
    } catch (error) {
      throw new Error(`DATAFN_TEST_MYSQL_URL is set but the mysql2 driver is not installed (npm install --no-save mysql2): ${String(error)}`);
    }
    admin = startProcess();
    // Every fixture session bounds its lock waits and reads.
    const [limits] = await admin.rawSql!.query(
      "SELECT @@SESSION.innodb_lock_wait_timeout AS innodb, @@SESSION.lock_wait_timeout AS metadata, @@SESSION.max_execution_time AS execution",
    );
    expect(Object.values(limits).map(Number)).toEqual([SQL_LIMIT_SECONDS, SQL_LIMIT_SECONDS, SQL_LIMIT_SECONDS * 1000]);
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
    // Namespace storage tooling selects both tables by the namespace text, so
    // the guide gives that column an exact collation.
    expect(await namespaceCollations([ddlFences, ddlOutbox])).toEqual(["utf8mb4_0900_bin", "utf8mb4_0900_bin"]);
    await admin.rawSql!.execute(`DROP TABLE IF EXISTS \`${ddlOutbox}\``);
    await admin.rawSql!.execute(`DROP TABLE IF EXISTS \`${ddlFences}\``);
    // Then the shared tables, as a migration would create them, if missing.
    for (const statement of ddl) {
      expect(statement).toMatch(/^CREATE TABLE IF NOT EXISTS /);
      expect(statement).toMatch(/DEFAULT CHARSET = utf8mb4;?$/);
      await admin.rawSql!.execute(
        collation ? `${statement.replaceAll("COLLATE utf8mb4_0900_bin", `COLLATE ${collation}`)} COLLATE = ${collation}` : statement,
      );
    }
    const shared = await admin.rawSql!.query(
      "SELECT TABLE_NAME AS name, TABLE_COLLATION AS coll, " +
        "(SELECT COUNT(*) FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME AND c.COLUMN_NAME = 'namespace_key') AS keyed " +
        "FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME IN (?, ?) ORDER BY TABLE_NAME",
      [COMMIT_EVENT_FENCE_TABLE, COMMIT_EVENT_OUTBOX_TABLE],
    );
    // Tables kept from a build before namespace keys must be recreated.
    expect(Number(shared.find((table) => table.name === COMMIT_EVENT_OUTBOX_TABLE)?.keyed), "outbox has namespace_key").toBe(1);
    if (collation) {
      expect(shared.map((table) => table.coll)).toEqual([collation, collation]);
      expect(await namespaceCollations([COMMIT_EVENT_FENCE_TABLE, COMMIT_EVENT_OUTBOX_TABLE])).toEqual([collation, collation]);
    }
    for (const statement of internalTableDdl()) await admin.rawSql!.execute(statement);
    await admin.rawSql!.execute(`CREATE TABLE \`${noteTable}\` (id varchar(191) primary key, \`__ns\` text, title text) ENGINE = InnoDB`);
    await admin.rawSql!.execute(attachmentDdl());
    // The guide's precondition: every table a watched write, its cascade or
    // the resolver writes is transactional, or the event and the delete (or
    // the decision and the resolver's writes) do not commit together.
    const written = [noteTable, attachmentTable, ...Object.keys(INTERNAL_TABLE_SCHEMAS)];
    const engines = await admin.rawSql!.query(
      `SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${written.map(() => "?").join(", ")})`,
      written,
    );
    expect(Object.fromEntries(engines.map((table) => [table.name, table.engine]))).toEqual(
      Object.fromEntries(written.map((table) => [table, "InnoDB"])),
    );
  }, HOOK_MS);

  // Before any later reset and before afterAll drops tables or closes pools;
  // the hook timeout is above settle's window.
  afterEach(() => work.settle(), HOOK_MS);

  afterAll(async () => {
    // One deadline below the hook: while database work is still running no
    // cleanup statement runs, the run's sessions are ended and the leak is
    // reported; otherwise each cleanup statement runs only while time for it
    // remains (sessions are ended after one hangs). Every pool always closes.
    const ddl = (statement: string) => () => admin?.rawSql?.execute(statement);
    const sql = (query: string, params: string[]) => () => admin?.rawSql?.query(query, params);
    await work.teardown({
      label: "MySQL cleanup",
      steps: [
        ...[noteTable, attachmentTable, ddlOutbox, ddlFences].map((table) => ({
          label: `drop ${table}`,
          run: ddl(`DROP TABLE IF EXISTS \`${table}\``),
        })),
        // By namespace key: only this run's exact namespaces.
        ...runNamespaces.flatMap((namespace) => {
          const key = commitEventNamespaceKey(namespace);
          return [
            { label: `delete events of ${key}`, run: sql(`DELETE FROM \`${COMMIT_EVENT_OUTBOX_TABLE}\` WHERE \`namespace_key\` = ?`, [key]) },
            { label: `delete fence ${key}`, run: sql(`DELETE FROM \`${COMMIT_EVENT_FENCE_TABLE}\` WHERE \`id\` = ?`, [key]) },
          ];
        }),
        // Only the tables the engine test created, in the empty database it claimed.
        ...engineOwned.map((table) => ({
          label: `drop ${engineDatabase}.${table}`,
          run: () => engineAdmin?.rawSql?.execute(`DROP TABLE IF EXISTS \`${table}\``),
        })),
      ],
      terminate: terminateSessions,
    });
  }, HOOK_MS);

  /** Removes events and rows left by an earlier test. */
  async function reset(): Promise<void> {
    work.assertNoLeak("this test's reset");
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
  const serve = (db: Adapter, plugins?: unknown[]) => serveCleanup(db, plugins, { tenant: NS, track });
  /** Drains this run's events only, tracked. */
  const drain = (db: Adapter, options: Parameters<typeof drainCommitEvents>[1]) =>
    track(drainCommitEvents(db, { namespace: NS, ...options }));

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
    const holdRelease = gate();
    await app.attach("att:1", "obj-1");
    await app.attach("att:hold", "obj-hold");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);

    // One write reattaches obj-1 and is held open, before it commits, by a
    // second step's delete hook. Its transaction holds the namespace fence.
    const reattach = track(app.transact([
      { resource: "attachment", operation: "insert", id: "att:2", record: { objectId: "obj-1" } },
      { resource: "attachment", operation: "delete", id: "att:hold" },
    ]));
    await within(holdEntered.promise, "the held write to enter its hook");

    const drainer = startProcess();
    const store = new FakeObjectStore(["obj-1"]);
    let resolveCalled = false;
    const drained = track(drain(drainer, {
      resolve: async (event, ctx) => {
        resolveCalled = true;
        return resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    }));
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
    const holdRelease = gate();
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
    const reattach = track(app.transact([
      { resource: "attachment", operation: "insert", id: "att:2", record: { objectId: "obj-1" } },
      { resource: "attachment", operation: "delete", id: "att:hold" },
    ]));
    await within(holdEntered.promise, "the held write to enter its hook");

    const store = new FakeObjectStore(["obj-1"]);
    const nsKey = commitEventNamespaceKey(NS);
    const earlierKey = commitEventNamespaceKey(EARLIER_NS);
    expect(earlierKey < nsKey).toBe(true);
    const fencesTaken: string[] = [];
    const reachedNsFence = deferred();
    const drainer = watchFenceUpdates(startProcess(), (fenceId) => {
      fencesTaken.push(fenceId);
      if (fenceId === nsKey) reachedNsFence.resolve();
    });
    let resolveCalled = false;
    const drained = track(drain(drainer, {
      fenceNamespaces: () => [EARLIER_NS],
      resolve: async (event, ctx) => {
        resolveCalled = true;
        return resolveByReferences(event, ctx);
      },
      deliver: deliverTo(store),
    }));
    // The drainer holds the earlier fence and waits on NS's, which the
    // reattaching write holds; only then is the write released.
    await within(reachedNsFence.promise, "the drainer to reach the contended fence");
    const waited = await stillPending(drained);
    const resolvedWhileHeld = resolveCalled;
    holdRelease.resolve();
    expect(fencesTaken).toEqual([earlierKey, nsKey]);
    expect(waited).toBe(true);
    expect(resolvedWhileHeld).toBe(false);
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
    const finish = gate();
    const drainer = startProcess();
    const store = new FakeObjectStore(["obj-1"]);
    const drained = track(drain(drainer, {
      resolve: async (event, ctx) => {
        const decision = await resolveByReferences(event, ctx);
        decided.resolve();
        await finish.promise;
        return decision;
      },
      deliver: deliverTo(store),
    }));
    await within(decided.promise, "the resolver to decide");

    const write = track(app.attach("att:2", "obj-other"));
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
    const results = await work.all(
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
    const revive = gate();
    const doomed = startProcess();
    const start = Date.now();
    const doomedDrain = track(drain(doomed, {
      now: () => start,
      leaseMs: 1_000,
      resolve: resolveByReferences,
      deliver: async (event, ctx) => {
        await deliverTo(store)(event, ctx);
        crashed.resolve(ctx.idempotencyKey);
        // "Dead" until the end of the test, holding no transaction.
        await revive.promise;
      },
    }));
    const firstKey = await within(crashed.promise, "the first delivery");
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
    // Revived, the first worker's acknowledgment finds a later claim's
    // event gone: lost, not a second deletion.
    revive.resolve();
    expect(await doomedDrain).toMatchObject({ delivered: 0, lost: 1 });
    expect(store.logicalDeletions).toEqual(["obj-1"]);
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
    const finish = gate();
    const slow = track(drain(startProcess(), {
      now: () => start,
      leaseMs: 1_000,
      resolve: async (event, ctx) => {
        const decision = await resolveByReferences(event, ctx);
        resolving.resolve();
        await finish.promise;
        return decision;
      },
      deliver: deliverTo(store),
    }));
    await within(resolving.promise, "the slow resolver");

    // Past the lease: the next drainer reads the event as unresolved, and its
    // claim waits on the row until the slow drainer's decision commits.
    let resolvedAgain = false;
    const next = track(drain(startProcess(), {
      now: () => start + 2_000,
      resolve: async () => {
        resolvedAgain = true;
        return { action: "skip" };
      },
      deliver: deliverTo(store),
    }));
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
    const rows: Array<[string, string, number]> = [[`e0-${run}`, ns, 1_000], ...LOOK_ALIKES.map((namespace, i): [string, string, number] => [`e${i + 1}-${run}`, namespace, 2_000 + i])];
    for (const [id, namespace, ageMs] of rows) {
      const now = new Date(Date.now() - ageMs).toISOString();
      await admin.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
        id, namespace, namespace_key: commitEventNamespaceKey(namespace), type: "pad-test", resource: "attachment", record_id: id,
        payload: "{}", state: "queued", decision: "", generation: 0, fence_token: "", attempts: 0, next_attempt_at: now,
        last_error: "", created_at: now, updated_at: now,
      });
    }
    // A folding collation matches look-alikes by namespace text; the guide's
    // utf8mb4_0900_bin (or any binary one) matches only the exact namespace.
    const byText = await admin.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: ns }]);
    const [outboxCollation] = await namespaceCollations([COMMIT_EVENT_OUTBOX_TABLE]);
    if (/_ci$/.test(outboxCollation)) expect(byText.length).toBeGreaterThan(1);
    if (/_bin$/.test(outboxCollation)) expect(byText.map((row) => row.namespace)).toEqual([ns]);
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
    for (const namespace of [PAD_NS, lookAlike]) {
      const key = commitEventNamespaceKey(namespace);
      expect(await admin.internal.findOne(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: key }])).toMatchObject({ id: key, namespace });
    }
    const now = new Date(Date.now() - 1_000).toISOString();
    const enqueue = async (id: string) => admin.internal.create(COMMIT_EVENT_OUTBOX_TABLE, {
      id, namespace: PAD_NS, namespace_key: commitEventNamespaceKey(PAD_NS), type: "fence-test", resource: "attachment",
      record_id: id, payload: "{}", state: "queued", decision: "", generation: 0, fence_token: "", attempts: 0,
      next_attempt_at: now, last_error: "", created_at: now, updated_at: now,
    });
    /** Holds `namespace`'s fence in an open transaction until released. */
    const hold = async (namespace: string) => {
      const entered = deferred();
      const release = gate();
      const done = track(startProcess().transaction(async (tx) => {
        await takeCommitEventFence(tx as unknown as Adapter, namespace);
        entered.resolve();
        await release.promise;
      }));
      // A fence that could not be taken fails here rather than hanging.
      await within(Promise.race([entered.promise, done.then(() => Promise.reject(new Error("fence holder ended early")))]), "the fence holder");
      return async () => {
        release.resolve();
        await within(done, "the fence holder to commit");
      };
    };
    const options = {
      namespace: PAD_NS,
      resolve: async () => ({ action: "skip" as const }),
      deliver: async () => {},
    };

    await enqueue(`f1-${run}`);
    const releaseLookAlike = await hold(lookAlike);
    const first = track(drainCommitEvents(startProcess(), options));
    let notBlocked: unknown;
    try {
      notBlocked = await Promise.race([first, new Promise((done) => setTimeout(() => done("blocked"), 5_000))]);
    } finally {
      await releaseLookAlike();
      // A drain that was blocked after all ends before the next step.
      await within(first.catch(() => undefined), "the first drain");
    }
    expect(notBlocked).toMatchObject({ claimed: 1, skipped: 1 });

    await enqueue(`f2-${run}`);
    const releaseOwn = await hold(PAD_NS);
    const drained = track(drainCommitEvents(startProcess(), options));
    let waited: boolean;
    try {
      waited = await stillPending(drained);
    } finally {
      await releaseOwn();
    }
    expect(waited).toBe(true);
    expect(await within(drained, "the second drain")).toMatchObject({ claimed: 1, skipped: 1 });
  });

  it("enqueues one event when two processes delete the same record at once", async () => {
    await reset();
    const writer = startProcess();
    const other = startProcess();
    const app = await serve(writer);
    const second = await serve(other);
    await app.attach("att:1", "obj-1");
    await work.all([app.remove("att:1"), second.remove("att:1")]);
    expect((await events()).map((row) => row.record_id)).toEqual(["att:1"]);
  });

  it.skipIf(!engineDatabase)("refuses a delete, keeping the record, while a commit-event table is MyISAM", async () => {
    // The test creates, converts and drops tables there, so before any DDL
    // the database must be a disposable empty one, never the suite's.
    engineAdmin = startProcess(1, engineDatabase);
    await claimEngineDatabase(engineAdmin);
    const exec = (statement: string) => engineAdmin!.rawSql!.execute(statement);
    for (const statement of [...guideDdl(), ...internalTableDdl(), attachmentDdl()]) {
      await createOwnedTable(engineAdmin, statement);
    }
    const attachments = async () =>
      (await engineAdmin!.rawSql!.query(`SELECT id FROM \`${attachmentTable}\``)).map((row) => String(row.id));
    const storedEvents = async () =>
      Number((await engineAdmin!.rawSql!.query(`SELECT COUNT(*) AS n FROM \`${COMMIT_EVENT_OUTBOX_TABLE}\``))[0].n);
    // Seeded through a server without commit events, which never checks the engine.
    const seeder = startProcess(1, engineDatabase);
    await (await serveCleanup(seeder, [], { tenant: NS, track })).attach("att:1", "obj-1");
    await stopProcess(seeder);

    for (const [myisam, innodb] of [
      [COMMIT_EVENT_OUTBOX_TABLE, COMMIT_EVENT_FENCE_TABLE],
      [COMMIT_EVENT_FENCE_TABLE, COMMIT_EVENT_OUTBOX_TABLE],
    ]) {
      await exec(`ALTER TABLE \`${innodb}\` ENGINE = InnoDB`);
      await exec(`ALTER TABLE \`${myisam}\` ENGINE = MyISAM`);
      // A new process, so nothing is cached from the previous engine.
      const db = startProcess(2, engineDatabase);
      const app = await serve(db);
      expect((await app.remove("att:1")).body.result.ok).toBe(false);
      const pushed = await app.push([{ resource: "attachment", operation: "delete", id: "att:1" }]);
      expect(pushed.body.result).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: false }] });
      expect(String(pushed.body.result.errors[0].message)).toContain(`${myisam} uses MyISAM`);
      await expect(drain(db, { resolve: async () => ({ action: "cleanup" }), deliver: async () => {} }))
        .rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
      expect(await attachments()).toEqual(["att:1"]);
      expect(await storedEvents()).toBe(0);
      await stopProcess(db);
    }

    // Converted back, the same delete goes through and enqueues its event.
    await exec(`ALTER TABLE \`${COMMIT_EVENT_FENCE_TABLE}\` ENGINE = InnoDB`);
    const db = startProcess(2, engineDatabase);
    expect((await (await serve(db)).remove("att:1")).body.result.ok).toBe(true);
    expect(await attachments()).toEqual([]);
    expect(await storedEvents()).toBe(1);
    await stopProcess(db);
    // Teardown drops engineOwned, which covers every table now there.
    const present = await engineAdmin!.rawSql!.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()");
    expect(present.map((row) => String(row.name)).filter((name) => !engineOwned.includes(name))).toEqual([]);
  });
});

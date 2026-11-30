/**
 * DATA-54: commit events on a MySQL server (InnoDB at its default REPEATABLE
 * READ), through the Kysely adapter, with truly concurrent sessions. Opt-in:
 * runs only when DATAFN_TEST_MYSQL_URL names a scratch database
 * (mysql://user@host:port/database). @datafn/server does not depend on the
 * `mysql2` driver: install its locked copy, without install scripts, with
 * `npm ci --prefix .github/datafn-mysql-test-driver --ignore-scripts` from
 * the repository root (the suite loads it from there, else from the usual
 * module path). DATAFN_TEST_MYSQL_PASSWORD supplies the password, if any.
 * The MySQL DDL below is checked on tables named for this run, then creates
 * the shared commit-event tables
 * if they are missing; existing shared tables and other runs' rows are never
 * dropped or deleted. With DATAFN_TEST_MYSQL_COLLATION (for example the
 * case-, accent- and trailing-space-insensitive utf8mb4_general_ci), the
 * shared tables, their namespace columns included, are created with that
 * collation and must have it, which shows DataFn's own keys and fence need
 * no particular one. (Namespace storage tooling selects by the namespace
 * text, so the DDL gives that column utf8mb4_0900_bin.) Every write and
 * cleanup is scoped to a namespace unique to this run. Each "process" is its own connection pool; a restart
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
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { CompiledQuery, Kysely, MysqlDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  COMMIT_EVENT_FENCE_TABLE,
  COMMIT_EVENT_OUTBOX_TABLE,
  commitEventNamespaceKey,
  datafnCommitEventsPlugin,
  ensureCommitEventTables,
  takeCommitEventFence,
} from "../src/execution/commit-events.js";
import {
  attachmentCleanupPlugin,
  EVENT_TYPE,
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
/** The locked, script-free install of the test-only driver. */
const LOCKED_DRIVER = new URL("../../../.github/datafn-mysql-test-driver/package.json", import.meta.url);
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

/**
 * MySQL DDL for the commit-event tables, as a migration would run it (MySQL
 * rejects the TEXT primary keys DataFn's own CREATE TABLE uses). The host
 * guide that publishes it ships with the delivery slice (DATA-109).
 */
function mysqlDdl(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS \`${COMMIT_EVENT_OUTBOX_TABLE}\` (
  \`id\` VARCHAR(191) NOT NULL PRIMARY KEY,
  \`namespace\` TEXT COLLATE utf8mb4_0900_bin, \`namespace_key\` VARCHAR(64), \`type\` TEXT, \`resource\` TEXT, \`record_id\` TEXT,
  \`payload\` LONGTEXT, \`state\` TEXT, \`decision\` LONGTEXT,
  \`generation\` INTEGER, \`fence_token\` TEXT, \`attempts\` INTEGER,
  \`next_attempt_at\` VARCHAR(32), \`last_error\` LONGTEXT, \`created_at\` TEXT, \`updated_at\` TEXT,
  KEY \`__datafn_commit_events_due\` (\`namespace_key\`, \`next_attempt_at\`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4`,
    `CREATE TABLE IF NOT EXISTS \`${COMMIT_EVENT_FENCE_TABLE}\` (
  \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
  \`namespace\` TEXT COLLATE utf8mb4_0900_bin, \`token\` TEXT, \`updated_at\` TEXT
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4`,
  ];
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
/** The namespace of the collation tests, and look-alikes a loose collation folds to it. */
const PAD_NS = `pad-${run}`;
const LOOK_ALIKES = [`${PAD_NS} `, PAD_NS.toUpperCase(), `p\u00e1d-${run}`];
const ddlOutbox = `data54_ddl_events_${run}`;
const ddlFences = `data54_ddl_fences_${run}`;
const runNamespaces = [NS, PAD_NS, ...LOOK_ALIKES];

const processes = new Map<Adapter, Kysely<any>>();

/** Tracked writes and checked-out connections of this suite. */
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
    // The locked install (see above) when present, else the usual module path.
    let driver = "mysql2";
    try {
      driver = pathToFileURL(createRequire(LOCKED_DRIVER).resolve("mysql2")).href;
    } catch {
      // Not installed there.
    }
    try {
      ({ createPool, createConnection } = (await import(/* @vite-ignore */ driver)) as {
        createPool: typeof createPool;
        createConnection: typeof createConnection;
      });
    } catch (error) {
      throw new Error(
        "DATAFN_TEST_MYSQL_URL is set but the mysql2 driver is not installed " +
          `(npm ci --prefix .github/datafn-mysql-test-driver --ignore-scripts): ${String(error)}`,
      );
    }
    admin = startProcess();
    // Every fixture session bounds its lock waits and reads.
    const [limits] = await admin.rawSql!.query(
      "SELECT @@SESSION.innodb_lock_wait_timeout AS innodb, @@SESSION.lock_wait_timeout AS metadata, @@SESSION.max_execution_time AS execution",
    );
    expect(Object.values(limits).map(Number)).toEqual([SQL_LIMIT_SECONDS, SQL_LIMIT_SECONDS, SQL_LIMIT_SECONDS * 1000]);
    // The DDL must run as written: check it on tables named for this
    // run, which are dropped again, so the shared tables are never replaced.
    const ddl = mysqlDdl();
    const scratch = (statement: string) =>
      statement
        .replaceAll(`\`${COMMIT_EVENT_OUTBOX_TABLE}\``, `\`${ddlOutbox}\``)
        .replaceAll(`\`${COMMIT_EVENT_FENCE_TABLE}\``, `\`${ddlFences}\``);
    for (const statement of ddl) {
      expect(scratch(statement)).not.toBe(statement);
      await admin.rawSql!.execute(scratch(statement));
    }
    // Namespace storage tooling selects both tables by the namespace text, so
    // the DDL gives that column an exact collation.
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
    // The precondition: every table a watched write or its cascade writes is
    // transactional, or the event and the delete do not commit together.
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

  it("keeps a committed deletion's event across a restart, unchanged by the next process's writes", async () => {
    await reset();
    const writer = startProcess();
    const app = await serve(writer, [attachmentCleanupPlugin()]);
    await app.attach("att:1", "obj-1");
    expect((await app.remove("att:1")).body.result.ok).toBe(true);
    const [stored] = await events();
    await app.server.close?.();
    await stopProcess(writer);

    // A restarted process reads the same event and adds its own beside it.
    const restarted = await serve(startProcess(), [attachmentCleanupPlugin()]);
    await restarted.attach("att:2", "obj-2");
    expect((await restarted.remove("att:2")).body.result.ok).toBe(true);
    const rows = await events();
    expect(rows.map((row) => row.record_id).sort()).toEqual(["att:1", "att:2"]);
    expect(rows.find((row) => row.id === stored.id)).toEqual(stored);
    expect(stored).toMatchObject({ type: EVENT_TYPE, state: "queued", payload: JSON.stringify({ objectId: "obj-1" }) });
  });

  it("stores each namespace's event under its exact key among look-alikes the collation matches, with a 100 KB payload whole", async () => {
    await reset();
    const big = "x".repeat(100_000);
    const bigPayload = datafnCommitEventsPlugin({
      resources: ["attachment"],
      async onDelete(ctx) {
        await ctx.enqueueCommitEvent({ type: "pad-test", payload: { objectId: ctx.record.objectId as string, big } });
      },
    });
    const namespaces = [PAD_NS, ...LOOK_ALIKES];
    for (const [i, namespace] of namespaces.entries()) {
      const app = await serveCleanup(startProcess(), [bigPayload], { tenant: namespace, track });
      await app.attach(`pad-att:${i}`, `obj-${i}`);
      expect((await app.remove(`pad-att:${i}`)).body.result.ok).toBe(true);
    }
    // A folding collation matches look-alikes by namespace text; a binary
    // one (utf8mb4_0900_bin) matches only the exact namespace.
    const byText = await admin.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "namespace", op: "eq", value: PAD_NS }]);
    const [outboxCollation] = await namespaceCollations([COMMIT_EVENT_OUTBOX_TABLE]);
    if (/_ci$/.test(outboxCollation)) expect(byText.length).toBeGreaterThan(1);
    if (/_bin$/.test(outboxCollation)) expect(byText.map((row) => row.namespace)).toEqual([PAD_NS]);
    // By key, each namespace has exactly its own event, stored whole.
    for (const [i, namespace] of namespaces.entries()) {
      const rows = await eventsOf(namespace);
      expect(rows.map((row) => [row.namespace, row.record_id])).toEqual([[namespace, `pad-att:${i}`]]);
      expect(JSON.parse(String(rows[0].payload))).toEqual({ objectId: `obj-${i}`, big });
    }
  });

  it("gives look-alike namespaces separate fences: one held does not block another's deleting write, its own does", async () => {
    await reset();
    const lookAlike = PAD_NS.toUpperCase();
    for (const namespace of [PAD_NS, lookAlike]) await ensureCommitEventTables(admin, namespace);
    for (const namespace of [PAD_NS, lookAlike]) {
      const key = commitEventNamespaceKey(namespace);
      expect(await admin.internal.findOne(COMMIT_EVENT_FENCE_TABLE, [{ field: "id", op: "eq", value: key }])).toMatchObject({ id: key, namespace });
    }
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
    const app = await serveCleanup(startProcess(), undefined, { tenant: PAD_NS, track });
    await app.attach("fence-att:1", "obj-1");
    await app.attach("fence-att:2", "obj-2");

    const releaseLookAlike = await hold(lookAlike);
    const first = track(app.remove("fence-att:1"));
    let notBlocked: unknown;
    try {
      notBlocked = await Promise.race([first, new Promise((done) => setTimeout(() => done("blocked"), 5_000))]);
    } finally {
      await releaseLookAlike();
      // A write that was blocked after all ends before the next step.
      await within(first.catch(() => undefined), "the first write");
    }
    expect(notBlocked).toMatchObject({ body: { result: { ok: true } } });

    const releaseOwn = await hold(PAD_NS);
    const second = track(app.remove("fence-att:2"));
    let waited: boolean;
    try {
      waited = await stillPending(second);
    } finally {
      await releaseOwn();
    }
    expect(waited).toBe(true);
    expect((await within(second, "the second write")).body.result.ok).toBe(true);
    expect((await eventsOf(PAD_NS)).map((row) => row.record_id).sort()).toEqual(["fence-att:1", "fence-att:2"]);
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
    for (const statement of [...mysqlDdl(), ...internalTableDdl(), attachmentDdl()]) {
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
      await expect(ensureCommitEventTables(db, NS)).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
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

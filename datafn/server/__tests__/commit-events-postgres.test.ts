/**
 * DATA-54: commit-event capture under truly concurrent PostgreSQL sessions
 * (draining them is DATA-109's). PGlite
 * has one session, so these run only against a PostgreSQL server named by
 * DATAFN_TEST_POSTGRES_URL (skipped otherwise), at its default READ COMMITTED
 * isolation unless a test says otherwise. Each "process" is its own
 * connection pool; a restart is a new pool over the same database. Every
 * write and cleanup is scoped to a namespace unique to this run, so
 * runs sharing a database never touch each other's events.
 */
import pg from "pg";
import { CompiledQuery, Kysely, PostgresDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  COMMIT_EVENT_FENCE_TABLE,
  COMMIT_EVENT_OUTBOX_TABLE,
  commitEventNamespaceKey,
  datafnCommitEventsPlugin,
  ensureCommitEventTables,
} from "../src/execution/commit-events.js";
import {
  attachmentCleanupPlugin,
  EVENT_TYPE,
  serveCleanup,
} from "./helpers/commit-events-fixture.js";
import {
  deferred,
  HOOK_MS,
  liveWork,
  SQL_LIMIT_SECONDS,
  stillPending,
  within,
  withAdminSession,
} from "./helpers/live-db-work.js";

const url = process.env.DATAFN_TEST_POSTGRES_URL;
// CI (.github/workflows/datafn-postgres.yml) sets this, so a missing server
// fails the suite instead of skipping it.
if (!url && process.env.DATAFN_TEST_POSTGRES_REQUIRED === "1") {
  throw new Error("DATAFN_TEST_POSTGRES_REQUIRED is set but DATAFN_TEST_POSTGRES_URL is not");
}
const run = `${process.pid}_${Date.now()}`;
const noteTable = `data54_note_${run}`;
const attachmentTable = `data54_attachment_${run}`;
const NS = `data54-${run}`;
/** application_name of this run's fixture sessions, so only they are ever ended. */
const APP = `data54_fixture_${run}`;

const processes = new Map<Adapter, Kysely<any>>();

/**
 * Per-session limits on every fixture connection, so a lock a test or a
 * leaked transaction holds ends the waiting statement (and a transaction
 * left idle ends) instead of blocking the suite, its reset or its cleanup.
 */
const SESSION_LIMITS = [
  `-c lock_timeout=${SQL_LIMIT_SECONDS}s`,
  `-c statement_timeout=${SQL_LIMIT_SECONDS}s`,
  "-c idle_in_transaction_session_timeout=45s",
];

/** Tracked writes and checked-out connections of this suite. */
const work = liveWork();
const { gate, track } = work;

/** A new connection pool over the database, as a separate process would have. */
function startProcess(max = 4, isolation?: "repeatable read"): Adapter {
  const options = [
    ...SESSION_LIMITS,
    ...(isolation ? [`-c default_transaction_isolation=${isolation.replace(" ", "\\ ")}`] : []),
  ].join(" ");
  const kysely = new Kysely<any>({
    dialect: work.countConnections(new PostgresDialect({
      pool: new pg.Pool({ connectionString: url, max, options, application_name: APP }),
      // Recorded so a teardown can end the session if work is left running.
      onCreateConnection: async (session) => {
        const { rows } = await session.executeQuery<{ pid: number }>(CompiledQuery.raw("SELECT pg_backend_pid() AS pid"));
        work.session(Number(rows[0].pid));
      },
    })),
  });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "postgres",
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

/**
 * Ends those of this run's fixture sessions still open, from a short-lived
 * connection outside the pools (a teardown after a leak or a hung statement).
 * Abortable until its end() settles: once the teardown's bound passes, the
 * admin connection's socket is dropped, not waited for; an end() failure is
 * reported.
 */
async function terminateSessions(pids: readonly number[], signal: AbortSignal): Promise<void> {
  const client = new pg.Client({
    connectionString: url,
    application_name: `${APP}_admin`,
    connectionTimeoutMillis: 3_000,
    query_timeout: 3_000,
  });
  // pg.Client has no destroy(); destroying its socket drops the connection.
  // The client then also emits 'error', which would crash the worker without
  // a listener; the pending call's own rejection reports the failure.
  client.on("error", () => undefined);
  const session = { end: () => client.end(), destroy: () => client.connection.stream.destroy() };
  await withAdminSession(session, signal, async () => {
    await client.connect();
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ANY($1::int[]) AND application_name = $2",
      [pids, APP],
    );
  });
}

let admin: Adapter;

describe.skipIf(!url)("DATA-54 commit events on a PostgreSQL server", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    admin = startProcess();
    // Every fixture session bounds its lock waits and statements.
    const [limits] = await admin.rawSql!.query(
      "SELECT current_setting('lock_timeout') AS locks, current_setting('statement_timeout') AS statements",
    );
    expect(limits).toEqual({ locks: `${SQL_LIMIT_SECONDS}s`, statements: `${SQL_LIMIT_SECONDS}s` });
    await admin.rawSql!.execute(`CREATE TABLE "${noteTable}" (id text primary key, "__ns" text, title text)`);
    await admin.rawSql!.execute(`CREATE TABLE "${attachmentTable}" (id text primary key, "__ns" text, "objectId" text, "noteId" text)`);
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
      label: "PostgreSQL cleanup",
      steps: [
        { label: `drop ${noteTable}`, run: ddl(`DROP TABLE IF EXISTS "${noteTable}"`) },
        { label: `drop ${attachmentTable}`, run: ddl(`DROP TABLE IF EXISTS "${attachmentTable}"`) },
        { label: "delete the run's events", run: sql(`DELETE FROM "${COMMIT_EVENT_OUTBOX_TABLE}" WHERE "namespace_key" = ?`, [commitEventNamespaceKey(NS)]) },
        { label: "delete the run's fence", run: sql(`DELETE FROM "${COMMIT_EVENT_FENCE_TABLE}" WHERE "id" = ?`, [commitEventNamespaceKey(NS)]) },
      ],
      terminate: terminateSessions,
    });
  }, HOOK_MS);

  /** Removes events and rows left by an earlier test. */
  async function reset(): Promise<void> {
    work.assertNoLeak("this test's reset");
    await admin.rawSql!.execute(`DELETE FROM "${attachmentTable}"`);
    await admin.rawSql!.execute(`DELETE FROM "${noteTable}"`);
    await ensureCommitEventTables(admin);
    await admin.rawSql!.query(`DELETE FROM "${COMMIT_EVENT_OUTBOX_TABLE}" WHERE "namespace_key" = ?`, [commitEventNamespaceKey(NS)]);
  }

  const events = async () =>
    (await admin.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "namespace_key", op: "eq", value: commitEventNamespaceKey(NS) }]));

  /** This run's server on `db`. */
  const serve = (db: Adapter, plugins?: unknown[]) => serveCleanup(db, plugins, { tenant: NS, track });

  it("reports a REPEATABLE READ write that waited for the fence as retryable, and applies its replay once", async () => {
    await reset();
    const holder = startProcess();
    const holdEntered = deferred();
    const holdRelease = gate();
    const app = await serve(holder, [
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
    // This write holds the namespace fence until it is released.
    const holding = track(app.remove("att:hold"));
    await within(holdEntered.promise, "the held write to enter its hook");

    const writer = await serve(startProcess(4, "repeatable read"));
    const request = writer.mutation({ resource: "attachment", operation: "delete", id: "att:1" });
    const waiting = track(writer.send("mutation", request));
    const waited = await stillPending(waiting);
    holdRelease.resolve();
    expect(waited).toBe(true);
    expect((await holding).body.result.ok).toBe(true);
    // Its snapshot predates the holder's commit: PostgreSQL fails the fence update.
    const failed = (await waiting).body.result;
    expect(failed, JSON.stringify(failed)).toMatchObject({ ok: false, errors: [{ code: "INTERNAL", retryable: true }] });
    expect(await events()).toEqual([]);

    const replayed = (await writer.send("mutation", request)).body.result;
    expect(replayed, JSON.stringify(replayed)).toMatchObject({ ok: true, deduped: false });
    expect((await events()).map((row) => row.record_id)).toEqual(["att:1"]);
  });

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
    expect(stored).toMatchObject({ type: EVENT_TYPE, state: "queued", generation: 0, attempts: 0, payload: JSON.stringify({ objectId: "obj-1" }) });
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
});

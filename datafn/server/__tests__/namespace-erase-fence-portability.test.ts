import type { DatafnSchema } from "@datafn/core";
import type { Adapter } from "@superfunctions/db";
import { drizzleAdapter, kyselyAdapter } from "@superfunctions/db/adapters";
import BetterSqlite3 from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle } from "drizzle-orm/mysql2";
import { mysqlTable, primaryKey, text, varchar } from "drizzle-orm/mysql-core";
import { Kysely, MysqlDialect, SqliteDialect } from "kysely";
import mysql from "mysql2";
import { integer, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatafnServer, type DatafnServer } from "../src/index.js";
import { ensureChangesRevColumn, ensureInternalTable, INTERNAL_TABLE_SCHEMAS } from "../src/execution/internal-tables.js";
import { ChangeTrackingService } from "../src/execution/sync/change-tracking.js";
import { ChainedSequenceStore, DatabaseSequenceStore } from "../src/execution/sync/sequence-store.js";
import {
  beginNamespaceErase,
  endNamespaceErase,
  namespaceEraseGeneration,
  namespaceEraseScrubCursor,
  namespaceEraseStorageId,
  prepareNamespaceEraseFence,
  runNamespaceFenceTransaction,
  saveNamespaceEraseScrubCursor,
} from "../src/namespace-erase-state.js";
import { createPostgresKysely, postgresUrl } from "./helpers/postgres.js";

const namespace = "team:Blue";
const otherNamespace = "team:blue";
const meta = "__datafn_meta";
const recordId = "note:test";
const schema: DatafnSchema = {
  resources: [{ name: "note", version: 1, idPrefix: "note", fields: [{ name: "title", type: "string" }] }],
};
const mutation = {
  version: 1, operation: "insert", resource: "note", id: recordId,
  record: { title: "test note" }, clientId: "test-client", mutationId: "test-mutation",
};

function serve(database: Adapter, options: Partial<Parameters<typeof createDatafnServer>[0]> = {}) {
  return createDatafnServer({
    ...options, database, schema: options.schema ?? schema, authorize: () => true, allowUnknownResources: true,
    namespaceProvider: { getNamespace: () => namespace, getActorId: () => "test-actor" },
  });
}

async function post(server: DatafnServer, path: string, body: unknown = mutation) {
  const response = await server.router.handle(new Request(`http://localhost/datafn/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), {});
  return response.json();
}

async function expectNoMutation(db: Adapter) {
  expect(await db.findMany({ model: "note", where: [] })).toEqual([]);
  await ensureInternalTable(db, "__datafn_changes");
  expect(await db.internal.findMany("__datafn_changes", [])).toEqual([]);
  await ensureInternalTable(db, "__datafn_idempotency");
  expect(await db.internal.findMany("__datafn_idempotency", [])).toEqual([]);
}

async function verifyExactResumeState(db: Adapter) {
  await ensureInternalTable(db, "__datafn_changes");
  for (const [id, next_server_seq] of [
    [`erase:${namespace}`, 5], [`erase-start:5:${namespace}`, 42], [`erase-scrub:scope:${namespace}`, 17],
  ] as const) {
    await db.internal.create(meta, { id, namespace: null, next_server_seq });
  }

  expect(await namespaceEraseGeneration(db, otherNamespace)).toBe(0);
  expect(await namespaceEraseScrubCursor(db, otherNamespace, "scope")).toBe(-1);
  for (const ns of [namespace, otherNamespace]) await prepareNamespaceEraseFence(db, ns);
  const start = (ns: string) => runNamespaceFenceTransaction(db, ns, (tx) => beginNamespaceErase(tx, ns, true));
  const resumed = await start(namespace);
  expect(resumed).toEqual({ generation: 7, startSeq: 42 });
  expect(await start(otherNamespace)).toEqual({ generation: 1, startSeq: 0 });
  expect(await namespaceEraseScrubCursor(db, namespace, "scope")).toBe(17);
  await saveNamespaceEraseScrubCursor(db, otherNamespace, "scope", 3);
  expect(await namespaceEraseScrubCursor(db, namespace, "scope")).toBe(17);
  expect(await namespaceEraseScrubCursor(db, otherNamespace, "scope")).toBe(3);
  expect(await endNamespaceErase(db, namespace, resumed)).toBe(true);
  expect(await namespaceEraseGeneration(db, namespace)).toBe(8);
  expect(await namespaceEraseGeneration(db, otherNamespace)).toBe(1);
}

describe("namespace fence without database services", () => {
  let sqlite: BetterSqlite3.Database;
  let connection: Kysely<any>;
  let db: Adapter;
  let server: DatafnServer | undefined;

  beforeEach(async () => {
    sqlite = new BetterSqlite3(":memory:");
    connection = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    db = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { note: "note" } });
    await db.rawSql!.execute("CREATE TABLE note (id text, __ns text, title text, PRIMARY KEY (__ns, id))");
    await db.rawSql!.execute(
      "CREATE TABLE __datafn_meta (id text COLLATE NOCASE PRIMARY KEY, namespace text, next_server_seq integer)",
    );
  });

  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      server = undefined;
      await connection.destroy();
    }
  });

  it("resumes exact legacy state under case-insensitive collation", async () => {
    await verifyExactResumeState(db);
  });

  it.each([
    { code: "55P03", attempts: 1, retryable: true },
    { code: "40001", attempts: 3, retryable: true },
    { code: "P2024", attempts: 1, retryable: true },
    { code: "PROTOCOL_CONNECTION_LOST", attempts: 1, retryable: true },
    { code: undefined, attempts: 1, retryable: true },
    { code: "unverified", attempts: 1, retryable: false },
  ])("propagates a pre-write $code fence failure without a receipt", async ({ code, attempts, retryable }) => {
    let count = 0;
    server = await serve({
      ...db,
      transaction: (work, options) => db.transaction(async (tx) => {
        count++;
        if (code === "unverified") return work({ ...tx, rawSql: undefined });
        return work({
          ...tx,
          internal: {
            ...tx.internal,
            update: async () => { throw new Error("test driver wrapper", { cause: { code } }); },
          },
        });
      }, options),
    });
    expect(await post(server, "mutation")).toMatchObject({ result: { ok: false, errors: [{ code: "INTERNAL", retryable }] } });
    expect(count).toBe(attempts);
    await expectNoMutation(db);
  });

  it.each([
    { message: "Transaction API error: Unable to start a transaction in the given time.", code: "P2028" },
    { message: "Transaction API error: Transaction not found.", code: "P2028" },
    { message: "timeout exceeded when trying to connect", code: undefined },
    { message: "connect ECONNREFUSED 127.0.0.1", code: "ECONNREFUSED" },
  ])("keeps a push retryable, without replaying the transaction, when it cannot start ($message)", async ({ message, code }) => {
    const error = Object.assign(new Error(message), { code });
    let attempts = 0;
    server = await serve({
      ...db,
      async transaction(work, options) {
        // Allow the push handler's transaction support probe to succeed.
        if (++attempts === 1) return db.transaction(work, options);
        throw error;
      },
    });

    expect(await post(server, "push", { clientId: mutation.clientId, mutations: [mutation] })).toMatchObject({
      result: { applied: [], errors: [{ mutationId: mutation.mutationId, code: "INTERNAL", retryable: true }] },
    });
    expect(attempts).toBe(2);
    await expectNoMutation(db);
  });

  it.each([
    { fenced: true, message: "Transactions are not supported by this test connection" },
    { fenced: true, message: "Transaction function cannot return a promise" },
    { fenced: true, message: "transaction not implemented" },
    { fenced: false, message: "Transactions are not supported by this test connection" },
  ])("pushes outside a transaction only without an erase fence (fenced: $fenced, $message)", async ({ fenced, message }) => {
    const transactions = { ...db.capabilities.transactions, supported: fenced ? true : undefined as unknown as boolean };
    server = await serve({
      ...db,
      capabilities: { ...db.capabilities, transactions },
      transaction: async () => { throw new Error(message); },
    });
    const response = await post(server, "push", { clientId: mutation.clientId, mutations: [mutation] });
    if (!fenced) {
      expect(response).toMatchObject({ ok: true, result: { applied: [mutation.mutationId] } });
      return;
    }
    expect(response).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    // The client drops a queued edit only on a final refusal.
    expect(response.error.details?.retryable).not.toBe(false);
    await expectNoMutation(db);
  });

  it.each(["direct", "database", "chained"])("stops %s sequence allocation after a transaction storage failure", async (mode) => {
    const store = new DatabaseSequenceStore(db);
    const unavailable = async () => { throw new Error("test primary unavailable"); };
    const primary = { isHealthy: async () => false, getNext: unavailable, getNextN: unavailable, getCurrent: unavailable };
    const tracking = new ChangeTrackingService(db, namespace, mode === "direct" ? undefined :
      mode === "chained" ? new ChainedSequenceStore(primary, store) : store);
    await tracking.ensureReady();

    const update = vi.fn(async () => { throw new Error("test sequence storage refused"); });
    const transactionView = { ...db, internal: { ...db.internal, update } };
    await expect(tracking.withDb(transactionView, true, true).getNextServerSeq())
      .rejects.toThrow(/sequence/i);
    expect(update).toHaveBeenCalledExactlyOnceWith("__datafn_meta", [
      { field: "namespace", op: "eq", value: namespace },
      { field: "next_server_seq", op: "eq", value: 1 },
    ], { next_server_seq: 2 });
  });

  it.each(["direct", "database"])("allocates a %s MySQL sequence by the stored row's primary key", async (mode) => {
    const id = "meta:test-legacy-id";
    await db.internal.create(meta, { id, namespace, next_server_seq: 4 });
    const update = vi.fn(db.internal.update);
    const mysqlView = { ...db, rawSql: { ...db.rawSql!, dialect: "mysql" as const }, internal: { ...db.internal, update } };
    const store = new DatabaseSequenceStore(db);
    const tracking = new ChangeTrackingService(db, namespace, mode === "direct" ? undefined : store);
    await tracking.ensureReady();
    expect(await tracking.withDb(mysqlView, true, true).getNextServerSeq()).toBe(4);
    await store.withDb(mysqlView, true).ensureMinSeq!(namespace, 9);
    const where = (value: number) => [
      { field: "id", op: "eq", value: id },
      { field: "namespace", op: "eq", value: namespace },
      { field: "next_server_seq", op: "eq", value },
    ];
    expect(update.mock.calls).toEqual([
      [meta, where(4), { next_server_seq: 5 }],
      [meta, where(5), { next_server_seq: 10 }],
    ]);
  });

  it("keeps change-log revision columns optional on a host-managed Prisma schema", async () => {
    await ensureInternalTable(db, "__datafn_changes");
    await db.rawSql!.execute('ALTER TABLE "__datafn_changes" DROP COLUMN "rev"');
    const execute = vi.fn(async () => { throw new Error("test role cannot alter tables"); });
    const prismaView = { ...db, id: "prisma", rawSql: { ...db.rawSql!, execute } };
    expect(await ensureChangesRevColumn(prismaView)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("reads and resumes an erase through another adapter of the same database", async () => {
    const tables = { __datafn_meta: sqliteTable(meta, { id: sqliteText("id"), namespace: sqliteText("namespace"), next_server_seq: integer("next_server_seq") }) };
    const reopened = drizzleAdapter({ db: drizzleSqlite(sqlite, { schema: tables }), dialect: "sqlite" });
    expect(reopened.capabilities.transactions.supported).toBe(false);
    await prepareNamespaceEraseFence(db, namespace);
    await ensureInternalTable(db, "__datafn_changes");
    await runNamespaceFenceTransaction(db, namespace, (tx) => beginNamespaceErase(tx, namespace, true));

    expect(await namespaceEraseGeneration(reopened, namespace)).toBe(1);
    const resumed = await beginNamespaceErase(reopened, namespace);
    expect(resumed.generation).toBe(3);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(3);
    expect(await endNamespaceErase(reopened, namespace, resumed)).toBe(true);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(4);
  });

  it("honours an erase an earlier release starts after this release stored a generation", async () => {
    server = await serve(db);
    await ensureInternalTable(db, "__datafn_changes");
    await prepareNamespaceEraseFence(db, namespace);
    const begin = () => runNamespaceFenceTransaction(db, namespace, (tx) => beginNamespaceErase(tx, namespace, true));
    const first = await begin();
    // The earlier release takes the running erase over in its own rows.
    await db.internal.create(meta, { id: `erase-start:3:${namespace}`, namespace: null, next_server_seq: 7 });
    await db.internal.create(meta, { id: `erase:${namespace}`, namespace: null, next_server_seq: 3 });

    expect(await endNamespaceErase(db, namespace, first)).toBe(false);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(3);
    expect(await post(server, "mutation")).toMatchObject({ ok: false, error: { code: "CONFLICT", details: { retryable: true } } });
    const resumed = await begin();
    expect(resumed).toEqual({ generation: 5, startSeq: 7 });
    expect(await endNamespaceErase(db, namespace, resumed)).toBe(true);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(6);
  });

  it.each(["hook", "grant"])("deletes nothing written after another call finished the erase (%s delete)", async (step) => {
    const grants = "__datafn_permissions_global";
    await db.rawSql!.execute(`CREATE TABLE ${grants} (id text PRIMARY KEY, __ns text, principalId text)`);
    // An unmapped model counts as a missing table, which the erase skips.
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { note: "note", [grants]: grants } });
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    let gate: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
    server = await serve(mapped, {
      plugins: [{
        name: "test-notes",
        runsOn: ["server"],
        async eraseNamespace({ database }) {
          const wait = gate;
          gate = undefined;
          if (wait) {
            reached();
            await wait;
          }
          return step === "hook" ? { note: await database.deleteMany({ model: "note", where: [], namespace }) } : {};
        },
      }],
    });
    const first = server.eraseNamespace(namespace).then(() => null, (error: Error) => error);
    await paused;
    await server.eraseNamespace(namespace);
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await db.rawSql!.execute(`INSERT INTO ${grants} VALUES ('test-grant', ?, 'user:test')`, [namespace]);
    release();

    expect(String(await first)).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
    expect(await db.rawSql!.query(`SELECT id FROM ${grants}`)).toEqual([{ id: "test-grant" }]);
    expect(await db.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
  });

  it.each(["legacy grant table", "restricted cycle", "restricted cycle written as the erase starts"])("refuses an erase it can never finish (%s) before it blocks writes", async (reason) => {
    const cycle = reason !== "legacy grant table";
    const late = reason === "restricted cycle written as the erase starts";
    await db.rawSql!.execute(cycle
      ? 'CREATE TABLE step (id text, __ns text, prevId text NOT NULL, PRIMARY KEY (__ns, id), UNIQUE (__ns, prevId), ' +
        "FOREIGN KEY (__ns, prevId) REFERENCES step (__ns, id) ON DELETE RESTRICT)"
      : "CREATE TABLE __datafn_permissions_test (id text PRIMARY KEY, __ns text)");
    const writeCycle = () => db.rawSql!.execute("INSERT INTO step VALUES ('step:a', ?, 'step:b'), ('step:b', ?, 'step:a')", [namespace, namespace]);
    if (cycle && !late) await writeCycle();
    const stepSchema: DatafnSchema = {
      resources: [...schema.resources, {
        name: "step", version: 1, idPrefix: "step", fields: [{ name: "prevId", type: "string", required: true, unique: true }],
      }],
      relations: [{ from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" }],
      relationIntegrity: "database",
    };
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { note: "note", step: "step" } });
    let beforeClaim: (() => Promise<unknown>) | undefined;
    server = await serve({
      ...mapped,
      async transaction(work, options) {
        const write = beforeClaim;
        beforeClaim = undefined;
        await write?.();
        return mapped.transaction(work, options);
      },
    }, { schema: cycle ? stepSchema : schema });
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    if (late) beforeClaim = writeCycle;

    await expect(server.eraseNamespace(namespace)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
    expect(await namespaceEraseGeneration(db, namespace)).toBe(0);
    expect(await post(server, "mutation", { ...mutation, id: "note:second", mutationId: "test-second" }))
      .toMatchObject({ ok: true, result: { ok: true } });
    expect(await db.findMany({ model: "note", where: [] })).toHaveLength(2);
  });

  it("claims an erase again after the database rolls the claim back as a deadlock", async () => {
    let failures = 0;
    server = await serve({
      ...db,
      transaction: (work, options) => db.transaction((tx) => work({
        ...tx,
        internal: {
          ...tx.internal,
          async create(table, data) {
            if (table === meta && failures++ === 0) throw Object.assign(new Error("test deadlock"), { code: "ER_LOCK_DEADLOCK" });
            return tx.internal.create(table, data);
          },
        },
      }), options),
    });
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ namespace });
    expect(failures).toBeGreaterThan(1);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(2);
  });

  it("rolls back an atomic transact when the receipt store refuses a write", async () => {
    server = await serve({
      ...db,
      transaction: (work, options) => db.transaction((tx) => work({
        ...tx,
        internal: {
          ...tx.internal,
          async create(table, data) {
            if (table === "__datafn_idempotency") throw new Error("test receipt write refused");
            return tx.internal.create(table, data);
          },
        },
      }), options),
    });
    expect(await post(server, "transact", { steps: [{ mutation }] })).toMatchObject({ ok: false });
    await expectNoMutation(db);
  });
});

describe.skipIf(!postgresUrl)("namespace fence on PostgreSQL", { timeout: 15_000 }, () => {
  const schemaName = `data175_${process.pid}_${Date.now()}`;
  let admin: Kysely<any>;
  const connections: Kysely<any>[] = [];
  let owner: Adapter;
  let writer: Adapter;
  let server: DatafnServer | undefined;

  function connect() {
    const url = new URL(postgresUrl!);
    url.searchParams.set("options", `-c search_path=${schemaName}`);
    const db = createPostgresKysely(url.toString(), 1);
    connections.push(db);
    return kyselyAdapter({ db, dialect: "postgres", schema: { note: "note" } });
  }

  beforeEach(async () => {
    admin = createPostgresKysely(postgresUrl, 1);
    const catalog = kyselyAdapter({ db: admin, dialect: "postgres", schema: {} });
    await catalog.rawSql!.execute(`CREATE SCHEMA "${schemaName}"`);
    owner = connect();
    writer = connect();
    await owner.rawSql!.execute('CREATE TABLE note (id text, "__ns" text, title text, PRIMARY KEY ("__ns", id))');
    await prepareNamespaceEraseFence(owner, namespace);
  });

  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      server = undefined;
      await Promise.all(connections.splice(0).map((db) => db.destroy()));
      if (admin) {
        try {
          const catalog = kyselyAdapter({ db: admin, dialect: "postgres", schema: {} });
          await catalog.rawSql!.execute(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
        } finally {
          await admin.destroy();
        }
      }
    }
  });

  const fenceKey = () => namespaceEraseStorageId(owner, `erase-fence:${namespace}`);

  it.each([
    { route: "mutation", body: mutation, refused: { result: { ok: false, errors: [{ code: "INTERNAL", retryable: true }] } } },
    { route: "push", body: { clientId: mutation.clientId, mutations: [mutation] }, refused: { result: { errors: [{ code: "INTERNAL", retryable: true }] } } },
    { route: "transact", body: { steps: [{ mutation }] }, refused: { ok: false, error: { code: "INTERNAL", details: { retryable: true } } } },
  ])("returns a retryable $route failure without a write or receipt after a row lock timeout", async ({ route, body, refused }) => {
    server = await serve({
      ...writer,
      transaction: (work, options) => writer.transaction(async (tx) => {
        await tx.rawSql!.execute("SET LOCAL lock_timeout = '100ms'");
        return work(tx);
      }, options),
    });

    await owner.transaction(async (tx) => {
      await tx.rawSql!.query("SELECT id FROM __datafn_meta WHERE id = ? FOR UPDATE", [fenceKey()]);
      expect(await post(server!, route, body)).toMatchObject(refused);
    });
    await expectNoMutation(owner);

    await post(server, route, body);
    expect(await owner.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
  });

  it.each([
    { advance: false, attempts: 3, refusal: { result: { ok: false, errors: [{ code: "INTERNAL", retryable: true }] } } },
    { advance: true, attempts: 2, refusal: { ok: false, error: { code: "CONFLICT", details: { retryable: true } } } },
  ])("holds the observed generation across serialization retries (generation advances = $advance)", async ({ advance, attempts, refusal }) => {
    let count = 0;
    server = await serve({
      ...writer,
      transaction: (work) => writer.transaction(async (tx) => {
        count++;
        if (!advance || count === 1) {
          // Pin this snapshot, then let another connection commit a new row
          // version. PostgreSQL must refuse the fence update in this snapshot.
          await tx.rawSql!.query("SELECT id FROM __datafn_meta WHERE id = ?", [fenceKey()]);
          await owner.transaction(async (other) => {
            await other.rawSql!.execute("UPDATE __datafn_meta SET next_server_seq = 0 WHERE id = ?", [fenceKey()]);
            if (advance) {
              await other.internal.create(meta, {
                id: namespaceEraseStorageId(owner, `erase:${namespace}`),
                namespace: null, next_server_seq: 2,
              });
            }
          });
        }
        return work(tx);
      }, { isolationLevel: "repeatable_read" }),
    });

    expect(await post(server, "mutation")).toMatchObject(refusal);
    expect(count).toBe(attempts);
    await expectNoMutation(owner);
  });
});

const mysqlUrl = process.env.DATAFN_TEST_MYSQL_URL;

describe.skipIf(!mysqlUrl)("namespace fence on MySQL", { timeout: 15_000 }, () => {
  const schemaName = `data175_${process.pid}_${Date.now()}`;
  const connections: Kysely<any>[] = [];
  let catalog: Adapter;
  let owner: Adapter;
  let uri: string;
  let server: DatafnServer | undefined;

  function connect(uri: string) {
    const db = new Kysely({ dialect: new MysqlDialect({ pool: mysql.createPool({ uri, connectionLimit: 1 }) }) });
    connections.push(db);
    return kyselyAdapter({ db, dialect: "mysql", schema: { note: "note" } });
  }

  beforeEach(async () => {
    catalog = connect(mysqlUrl!);
    await catalog.rawSql!.execute(`CREATE DATABASE \`${schemaName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    const url = new URL(mysqlUrl!);
    url.pathname = `/${schemaName}`;
    uri = url.toString();
    owner = connect(uri);
    await owner.rawSql!.execute("CREATE TABLE note (id varchar(64), __ns varchar(64), title text, PRIMARY KEY (__ns, id)) ENGINE=InnoDB");
    await owner.rawSql!.execute(
      "CREATE TABLE __datafn_meta (id varchar(191) COLLATE utf8mb4_general_ci PRIMARY KEY, " +
      "namespace varchar(255) NULL, next_server_seq int NOT NULL) ENGINE=InnoDB",
    );
    // MySQL fixtures provision the runtime tables with bounded primary keys.
    for (const [table, columns] of Object.entries(INTERNAL_TABLE_SCHEMAS)) {
      if (table === meta) continue;
      const definitions = columns.map(({ name, type, primaryKey }) =>
        `\`${name}\` ${primaryKey ? "varchar(191) PRIMARY KEY" : type === "integer" ? "int" : "text"}`);
      await owner.rawSql!.execute(`CREATE TABLE \`${table}\` (${definitions.join(", ")}) ENGINE=InnoDB`);
    }
  });

  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      server = undefined;
      try {
        await catalog?.rawSql?.execute(`DROP DATABASE IF EXISTS \`${schemaName}\``);
      } finally {
        await Promise.all(connections.splice(0).map((db) => db.destroy()));
      }
    }
  });

  it("verifies the engine before an erase or mutation and refuses after an engine change", async () => {
    server = await serve(owner);
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await owner.rawSql!.execute("ALTER TABLE __datafn_meta ENGINE=MyISAM");

    expect(await post(server, "mutation", { ...mutation, id: "note:second", mutationId: "test-second" }))
      .toMatchObject({ result: { ok: false, errors: [{ code: "INTERNAL", retryable: false }] } });
    await expect(server.eraseNamespace(namespace)).rejects.toThrow("Could not verify a transactional DataFn namespace erase fence");
    expect(await owner.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
    expect(await namespaceEraseGeneration(owner, namespace)).toBe(0);
  });

  it("holds an InnoDB fence until its transaction ends", async () => {
    const writer = connect(uri);
    server = await serve({
      ...writer,
      transaction: (work, options) => writer.transaction(async (tx) => {
        await tx.rawSql!.execute("SET SESSION innodb_lock_wait_timeout = 1");
        return work(tx);
      }, options),
    });
    await prepareNamespaceEraseFence(owner, namespace);
    await runNamespaceFenceTransaction(owner, namespace, async () => {
      expect(await post(server!, "mutation"))
        .toMatchObject({ result: { ok: false, errors: [{ code: "INTERNAL", retryable: true }] } });
    });
    await expectNoMutation(owner);
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
  });

  it.each(["direct", "database"])("allocates a %s sequence while another namespace holds its fence", async (mode) => {
    const writer = connect(uri);
    await writer.rawSql!.execute("SET SESSION innodb_lock_wait_timeout = 1");
    const other = "team:Green";
    const store = new DatabaseSequenceStore(writer);
    const tracking = new ChangeTrackingService(writer, namespace, mode === "direct" ? undefined : store);
    await tracking.ensureReady();
    for (const ns of [namespace, other]) await prepareNamespaceEraseFence(owner, ns);

    await runNamespaceFenceTransaction(owner, other, async () => {
      await runNamespaceFenceTransaction(writer, namespace, async (tx) => {
        expect(await tracking.withDb(tx, true, true).getNextServerSeq()).toBe(1);
        await store.withDb(tx, true).ensureMinSeq!(namespace, 5);
      });
    });
    expect(await store.getCurrent(namespace)).toBe(5);
  });

  it("starts erases of two namespaces at once without a deadlock", async () => {
    // Their start rows fall in one gap between the prepared primary keys.
    const namespaces = [namespace, "team:Pink"];
    for (const ns of namespaces) await prepareNamespaceEraseFence(owner, ns);
    let attempts = 0;
    let waiting = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => { open = resolve; });
    const claims = await Promise.all(namespaces.map((ns) => {
      const adapter = connect(uri);
      return runNamespaceFenceTransaction(adapter, ns, (tx) => {
        attempts++;
        return beginNamespaceErase({
          ...tx,
          internal: {
            ...tx.internal,
            // Both have read their absent start row before either inserts one.
            async create(table, data) {
              if (++waiting === namespaces.length) open();
              await both;
              return tx.internal.create(table, data);
            },
          },
        }, ns, true);
      }, undefined, true);
    }));
    expect(claims.map(({ generation }) => generation)).toEqual([1, 1]);
    expect(attempts).toBe(2);
  });

  it("refuses writes that cannot commit their receipts in the same transaction", async () => {
    await owner.rawSql!.execute("ALTER TABLE __datafn_idempotency ENGINE=MyISAM");
    server = await serve(owner);
    const error = { code: "INTERNAL", message: "The DataFn mutation receipt table must use InnoDB", retryable: false };
    expect(await post(server, "mutation")).toMatchObject({ result: { ok: false, errors: [error] } });
    const push = { clientId: mutation.clientId, mutations: [mutation] };
    expect(await post(server, "push", push)).toMatchObject({ result: { errors: [error] } });
    expect(await post(server, "transact", { steps: [{ mutation }] })).toMatchObject({
      ok: false, error: { code: error.code, message: error.message, details: { retryable: error.retryable } },
    });
    await expectNoMutation(owner);
  });

  it("sees a changed generation after an older MySQL snapshot was established", async () => {
    const writer = connect(uri);
    await writer.rawSql!.execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    server = await serve({
      ...writer,
      transaction: (work, options) => writer.transaction(async (tx) => {
        await tx.rawSql!.query("SELECT id FROM __datafn_meta LIMIT 1");
        await runNamespaceFenceTransaction(owner, namespace, (tx) => beginNamespaceErase(tx, namespace, true));
        return work(tx);
      }, options),
    });
    expect(await post(server, "mutation"))
      .toMatchObject({ ok: false, error: { code: "CONFLICT", details: { retryable: true } } });
    await expectNoMutation(owner);
  });

  it("acquires an existing MySQL fence through consecutive Drizzle writes", async () => {
    const pool = mysql.createPool({ uri, connectionLimit: 1 }).promise();
    try {
      const note = mysqlTable("note", {
        id: varchar("id", { length: 64 }).notNull(),
        __ns: varchar("__ns", { length: 64 }).notNull(),
        title: text("title"),
      }, (table) => ({ key: primaryKey({ columns: [table.__ns, table.id] }) }));
      server = await serve(drizzleAdapter({ db: drizzle(pool, { schema: { note }, mode: "default" }), dialect: "mysql" }));
      expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
      expect(await post(server, "mutation", { ...mutation, id: "note:second", mutationId: "test-second" }))
        .toMatchObject({ ok: true, result: { ok: true } });
    } finally {
      await pool.end();
    }
  });

  it("keeps case-distinct fence, generation, start and scrub state independent of collation", async () => {
    await verifyExactResumeState(owner);
  });
});

import type { DatafnSchema } from "@datafn/core";
import type { DatafnPlugin } from "@datafn/core";
import { wrapWithRowLevelNamespace, type Adapter } from "@superfunctions/db";
import { createMemoryAtomicKVStore, createMemoryIndexedDirectoryStore, drizzleAdapter, kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import BetterSqlite3 from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle } from "drizzle-orm/mysql2";
import { mysqlTable, primaryKey, text, varchar } from "drizzle-orm/mysql-core";
import { Kysely, MysqlDialect, SqliteDialect } from "kysely";
import mysql from "mysql2";
import { integer, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatafnServer, type DatafnServer } from "../src/index.js";
import { ensureInternalTable, INTERNAL_TABLE_SCHEMAS } from "../src/execution/internal-tables.js";
import { ChangeTrackingService } from "../src/execution/sync/change-tracking.js";
import { AtomicSequenceStore, ChainedSequenceStore, DatabaseSequenceStore } from "../src/execution/sync/sequence-store.js";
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
import { datafnMultiRegionPlugin } from "../src/plugins/multi-region.js";
import { createDatafnPublicLinksPlugin } from "../src/plugins/public-links.js";
import { createPostgresKysely, postgresUrl } from "./helpers/postgres.js";

const namespace = "team:Blue";
const otherNamespace = "team:blue";
const meta = "__datafn_meta";
const recordId = "note:test";
const schema: DatafnSchema = {
  resources: [{ name: "note", version: 1, idPrefix: "note", fields: [{ name: "title", type: "string" }] }],
};
const fixtureModels = { note: "note", test_hook: "test_hook", test_link: "test_link" };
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

/** Transacts a new record, then one that exists: the second step's own error must reach the caller. */
async function expectFailedStepReported(server: DatafnServer) {
  const added = { ...mutation, id: "note:second", mutationId: "test-second" };
  const duplicate = { ...mutation, mutationId: "test-duplicate" };
  expect(await post(server, "transact", { steps: [{ mutation: added }, { mutation: duplicate }] })).toMatchObject({
    ok: true,
    result: {
      ok: false,
      results: [{ ok: false, rolledBack: true }, { ok: false, error: { code: "CONFLICT", path: "id" } }],
      error: { code: "TRANSACTION_ROLLED_BACK" },
    },
  });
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

/** A plugin that stores its own rows in `test_hook`. */
function addOn(before?: () => Promise<unknown>): DatafnPlugin {
  return {
    name: "test-add-on",
    runsOn: ["server"],
    async eraseNamespace({ database }: { database: Adapter }) {
      await before?.();
      return { test_hook: await database.deleteMany({ model: "test_hook", where: [], namespace }) };
    },
  } as DatafnPlugin;
}

/** Tables of the plugin and of public links, with rows of two namespaces. */
async function seedHookTables(db: Adapter, link = "a") {
  for (const table of ["test_hook", "test_link"]) {
    await db.rawSql!.execute(`CREATE TABLE ${table} (id varchar(64) PRIMARY KEY, __ns varchar(64))`);
    await db.rawSql!.execute(`INSERT INTO ${table} VALUES (?, ?), (?, ?), (?, ?)`, [link, namespace, `${link}2`, namespace, "other", otherNamespace]);
  }
}
const hookRows = async (db: Adapter, table = "test_hook") =>
  (await db.rawSql!.query(`SELECT id FROM ${table} ORDER BY id`)).map((row) => row.id);
const noteIds = async (db: Adapter) => (await db.findMany<{ id: string }>({ model: "note", where: [] })).map((row) => row.id);

/** A promise with its resolver: `reached` tells that a step is waiting for `release`. */
function gate() {
  let reached!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { waiting, release, pass: () => { reached(); return opened; } };
}

/** `db` with `transaction` for every transaction but the first, by which the server learns that the driver starts them. */
function afterProbe(db: Adapter, transaction: Adapter["transaction"]): Adapter {
  let probed = false;
  return {
    ...db,
    transaction(work, options) {
      if (probed) return transaction(work, options);
      probed = true;
      return db.transaction(work, options);
    },
  };
}

/** Two connections that create a PostgreSQL table at once can fail before an erase hook runs. */
async function createInternalTables(db: Adapter) {
  for (const table of Object.keys(INTERNAL_TABLE_SCHEMAS)) await ensureInternalTable(db, table);
}

/** `db` that runs `step` once, after the transaction that claims the erase. */
function afterClaim(db: Adapter, step: () => Promise<unknown>): Adapter {
  let pending = true;
  return {
    ...db,
    async transaction(work, options) {
      const result = await db.transaction(work, options);
      if (pending && await namespaceEraseGeneration(db, namespace, true) % 2 === 1) {
        pending = false;
        await step();
      }
      return result;
    },
  };
}

/** An erase that stops after its claim, once the plugin's rows are gone, is taken up by the next call. */
async function expectRepeatCompletes(db: Adapter) {
  await seedHookTables(db);
  const failing = await serve(afterClaim(db, async () => { throw new Error("test connection lost"); }), { plugins: [addOn()] });
  const server = await serve(db, { plugins: [addOn()] });
  try {
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await expect(failing.eraseNamespace(namespace)).rejects.toThrow("test connection lost");
    expect(await hookRows(db)).toEqual(["other"]);
    expect(await noteIds(db)).toEqual([recordId]);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(1);

    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ deleted: { note: 1 } });
    expect(await noteIds(db)).toEqual([]);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(4);
    expect(await post(server, "mutation", { ...mutation, mutationId: "test-second" })).toMatchObject({ ok: true, result: { ok: true } });
  } finally {
    await failing.close();
    await server.close();
  }
}

const overlaps = ["the first claims first", "the second claims first", "the second starts after the first claimed", "both claim at once"] as const;

/** Of two overlapping erases exactly one goes on; the other deletes no DataFn row written since, and a repeat completes. */
async function expectOneEraseGoesOn(first: Adapter, second: Adapter, order: (typeof overlaps)[number]) {
  await seedHookTables(first);
  await createInternalTables(first);
  const gates = [gate(), gate()] as const;
  const claimed = order === "the second starts after the first claimed";
  const servers = await Promise.all([
    claimed
      ? serve(afterClaim(first, gates[0].pass), { plugins: [addOn()] })
      : serve(first, { plugins: [addOn(gates[0].pass)] }),
    serve(second, { plugins: claimed ? [addOn()] : [addOn(gates[1].pass)] }),
  ]);
  try {
    expect(await post(servers[0], "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    const erase = (index: 0 | 1) => servers[index].eraseNamespace(namespace).then(() => "erased", (error: Error) => error.message);
    const superseded = expect.stringContaining("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
    if (order === "both claim at once") {
      const calls = [erase(0), erase(1)];
      await Promise.all(gates.map(({ waiting }) => waiting));
      gates.forEach(({ release }) => release());
      const results = await Promise.all(calls);
      expect(results.filter((result) => result === "erased")).toHaveLength(1);
      expect(results).toContainEqual(superseded);
      expect(await noteIds(first)).toEqual([]);
      return;
    }
    const winner = order === "the first claims first" ? 0 : 1;
    const loser = winner === 0 ? 1 : 0;
    const calls: Partial<Record<0 | 1, Promise<string>>> = { 0: erase(0) };
    await gates[0].waiting;
    calls[1] = erase(1);
    if (!claimed) {
      await gates[1].waiting;
      gates[winner].release();
    }
    expect(await calls[winner]).toBe("erased");
    expect(await post(servers[winner], "mutation", { ...mutation, mutationId: "test-later" })).toMatchObject({ ok: true, result: { ok: true } });
    gates[loser].release();
    expect(await calls[loser]).toEqual(claimed ? superseded : expect.stringContaining("another erase has claimed this namespace and finished; repeat the call"));
    expect(await noteIds(first)).toEqual([recordId]);

    expect(await erase(winner)).toBe("erased");
    expect(await noteIds(first)).toEqual([]);
  } finally {
    gates.forEach(({ release }) => release());
    await Promise.all(servers.map((server) => server.close()));
  }
}

/** An erase called while another one runs, and held back until that one finished, deletes nothing written since. */
async function expectWaitingEraseKeepsLaterWrites(first: Adapter, second: Adapter) {
  await seedHookTables(first);
  const running = gate();
  const waiting = gate();
  let waited = false;
  const servers = await Promise.all([
    serve(afterClaim(first, running.pass), { plugins: [addOn()] }),
    // The second call's first fence transaction starts once the first call ended, as when it waits for the lock.
    serve({
      ...second,
      async transaction(work, options) {
        if (!waited) {
          waited = true;
          await waiting.pass();
        }
        return second.transaction(work, options);
      },
    }, { plugins: [addOn()] }),
  ]);
  try {
    const calls = [servers[0].eraseNamespace(namespace)];
    await running.waiting;
    const late = servers[1].eraseNamespace(namespace).then(() => "erased", (error: Error) => error.message);
    await waiting.waiting;
    running.release();
    await calls[0];
    expect(await post(servers[0], "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    waiting.release();
    expect(await late).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED: another erase has claimed this namespace and finished");
    expect(await noteIds(first)).toEqual([recordId]);

    // Called after the first one finished, it erases what is there.
    await servers[1].eraseNamespace(namespace);
    expect(await noteIds(first)).toEqual([]);
  } finally {
    running.release();
    waiting.release();
    await Promise.all(servers.map((server) => server.close()));
  }
}

/** Of three erases whose hooks run together one goes on. */
async function expectOneOfThreeErases(databases: Adapter[]) {
  await seedHookTables(databases[0]);
  await createInternalTables(databases[0]);
  const gates = databases.map(gate);
  const servers = await Promise.all(databases.map((db, index) => serve(db, { plugins: [addOn(gates[index].pass)] })));
  try {
    expect(await post(servers[0], "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    const calls = servers.map((server) => server.eraseNamespace(namespace).then(() => "erased", (error: { code: string }) => error.code));
    await Promise.all(gates.map(({ waiting }) => waiting));
    gates.forEach(({ release }) => release());
    const superseded = "DATAFN_NAMESPACE_ERASE_SUPERSEDED";
    expect((await Promise.all(calls)).sort()).toEqual([superseded, superseded, "erased"]);
    expect(await noteIds(databases[0])).toEqual([]);
    expect(await namespaceEraseGeneration(databases[0], namespace)).toBe(2);
  } finally {
    gates.forEach(({ release }) => release());
    await Promise.all(servers.map((server) => server.close()));
  }
}

function publicLinks() {
  const removed: string[] = [];
  const plugin = createDatafnPublicLinksPlugin({
    getOwnerActorId: () => "test-owner", getOwnerNamespace: () => namespace, modelName: "test_link",
    directory: { ...createMemoryIndexedDirectoryStore(), delete: async (key: string) => { removed.push(key); } },
  } as Parameters<typeof createDatafnPublicLinksPlugin>[0]);
  return { plugin, removed };
}

/** The erase removes the rows and directory entries that the plugin's own function removes when called directly. */
async function expectSamePublicLinks(db: Adapter) {
  await seedHookTables(db);
  const direct = publicLinks();
  const count = await direct.plugin.eraseNamespace!({ database: wrapWithRowLevelNamespace(db, { enabled: true, columnName: "__ns" }), namespace });
  expect(count).toEqual({ test_link: 2 });
  const left = await hookRows(db, "test_link");
  expect(left).toEqual(["other"]);
  await db.rawSql!.execute("INSERT INTO test_link VALUES (?, ?), (?, ?)", ["a", namespace, "a2", namespace]);

  const erased = publicLinks();
  const server = await serve(db, { plugins: [erased.plugin] });
  try {
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ deleted: count });
    expect(await hookRows(db, "test_link")).toEqual(left);
    expect(erased.removed.sort()).toEqual(direct.removed.sort());
    expect(erased.removed).toHaveLength(2);
  } finally {
    await server.close();
  }
}

describe("namespace fence without database services", () => {
  let sqlite: BetterSqlite3.Database;
  let connection: Kysely<any>;
  let db: Adapter;
  let server: DatafnServer | undefined;

  beforeEach(async () => {
    sqlite = new BetterSqlite3(":memory:");
    connection = new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
    db = kyselyAdapter({ db: connection, dialect: "sqlite", schema: fixtureModels });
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
    server = await serve(afterProbe(db, (work, options) => db.transaction(async (tx) => {
      count++;
      if (code === "unverified") return work({ ...tx, rawSql: undefined });
      return work({
        ...tx,
        internal: {
          ...tx.internal,
          update: async () => { throw new Error("test driver wrapper", { cause: { code } }); },
        },
      });
    }, options)));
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
    server = await serve(afterProbe(db, async (work, options) => {
      // Allow the push handler's transaction support probe to succeed.
      if (++attempts === 1) return db.transaction(work, options);
      throw error;
    }));

    expect(await post(server, "push", { clientId: mutation.clientId, mutations: [mutation] })).toMatchObject({
      result: { applied: [], errors: [{ mutationId: mutation.mutationId, code: "INTERNAL", retryable: true }] },
    });
    expect(attempts).toBe(2);
    await expectNoMutation(db);
  });

  it.each([
    { supported: true, fenced: false, message: "Transactions are not supported by this test connection" },
    { supported: true, fenced: true, message: "Transaction function cannot return a promise" },
    { supported: true, fenced: false, message: "transaction not implemented" },
    { supported: undefined, fenced: false, message: "Transactions are not supported by this test connection" },
  ])("pushes outside a transaction only without an erase fence (reported: $supported, $message)", async ({ supported, fenced, message }) => {
    const transactions = { ...db.capabilities.transactions, supported: supported as boolean };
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
    // SQLite, which stands in for MySQL here, has no locking reads.
    const query: NonNullable<Adapter["rawSql"]>["query"] = (sql, params) => db.rawSql!.query(sql.replace(" FOR UPDATE", ""), params);
    const mysqlView = { ...db, rawSql: { ...db.rawSql!, dialect: "mysql" as const, query }, internal: { ...db.internal, update } };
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

  it("writes and erases without a fence through the Prisma adapter", async () => {
    const prisma = (adapter: Adapter): Adapter => ({
      ...adapter, id: "prisma", rawSql: undefined,
      transaction: (work, options) => adapter.transaction((tx) => work(prisma(tx as unknown as Adapter) as unknown as typeof tx), options),
    });
    server = await serve(prisma(db));
    for (const [route, body] of [
      ["mutation", mutation],
      ["push", { clientId: mutation.clientId, mutations: [{ ...mutation, id: "note:push", mutationId: "test-push" }] }],
      ["transact", { steps: [{ mutation: { ...mutation, id: "note:transact", mutationId: "test-transact" } }] }],
    ] as const) expect(await post(server, route, body)).toMatchObject({ ok: true });
    expect((await noteIds(db)).sort()).toEqual(["note:push", recordId, "note:transact"]);
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ deleted: { note: 3 } });
    expect(await noteIds(db)).toEqual([]);
    expect(await db.internal.findMany(meta, [{ field: "id", op: "eq", value: namespaceEraseStorageId(db, `erase-fence:${namespace}`) }])).toEqual([]);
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

  it.each(["public link", "grant", "permission task"])("deletes nothing written after another call finished the erase (%s delete)", async (step) => {
    const grants = "__datafn_permissions_global";
    await db.rawSql!.execute(`CREATE TABLE ${grants} (id text PRIMARY KEY, __ns text, principalId text)`);
    // An unmapped model counts as a missing table, which the erase skips.
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { ...fixtureModels, [grants]: grants } });
    const outbox = "__datafn_permission_directory_outbox";
    await ensureInternalTable(db, outbox);
    await seedHookTables(db);
    const links = publicLinks();
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    let gate: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
    const pause = async () => {
      const wait = gate;
      gate = undefined;
      if (!wait) return;
      reached();
      await wait;
    };
    const pausing = step === "grant" ? afterClaim(mapped, pause) : mapped;
    server = await serve({
      ...pausing,
      async findMany(params) {
        const rows = await mapped.findMany<any>(params);
        if (step === "public link" && params.model === "test_link") await pause();
        return rows;
      },
      internal: {
        ...mapped.internal,
        async findMany(...args) {
          // The erase's drain reads the namespace's due tasks.
          if (step === "permission task" && args[0] === outbox && args[1][0]?.field === "namespace") await pause();
          return mapped.internal.findMany(...args);
        },
      },
    }, {
      plugins: [links.plugin, ...(step === "permission task"
        ? [datafnMultiRegionPlugin({ regionId: "region:test", directory: createMemoryIndexedDirectoryStore() })]
        : [])],
    });
    const first = server.eraseNamespace(namespace).then(() => null, (error: Error) => error);
    await paused;
    await server.eraseNamespace(namespace);
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await db.rawSql!.execute(`INSERT INTO ${grants} VALUES ('test-grant', ?, 'user:test')`, [namespace]);
    const task = {
      id: "test-task", namespace, region_id: "region:test", attempts: 0, last_error: "",
      mutation: JSON.stringify({ operation: "unshare", resource: "note", id: recordId, shareWith: { principalId: "user:test" } }),
      next_attempt_at: new Date(0).toISOString(), created_at: new Date(0).toISOString(),
    };
    await db.internal.create(outbox, task);
    // The link written since reuses the id of one the first call has read.
    await db.rawSql!.execute("INSERT INTO test_link VALUES ('a', ?)", [namespace]);
    links.removed.length = 0;
    release();

    expect(String(await first)).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
    expect(await db.internal.findMany(outbox, [])).toEqual([task]);
    expect(await db.rawSql!.query(`SELECT id FROM ${grants}`)).toEqual([{ id: "test-grant" }]);
    expect(await hookRows(db, "test_link")).toEqual(["a", "other"]);
    expect(links.removed).toEqual([]);
    expect(await db.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
  });

  it.each([
    { grant: "issued", grantNamespace: namespace, principalId: "user:test" },
    { grant: "held", grantNamespace: "org:other", principalId: namespace },
  ])("leaves the repair task of an $grant grant to the background drain once another call finished the erase", async ({ grantNamespace, principalId }) => {
    const grants = "__datafn_permissions_global";
    const outbox = "__datafn_permission_directory_outbox";
    await db.rawSql!.execute(
      `CREATE TABLE ${grants} (id text PRIMARY KEY, __ns text, resourceType text, resourceNs text, resourceId text, principalId text, revokedAt text)`,
    );
    await db.rawSql!.execute(`INSERT INTO ${grants} VALUES ('test-grant', ?, 'note', ?, ?, ?, NULL)`, [grantNamespace, grantNamespace, recordId, principalId]);
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { note: "note", [grants]: grants } });
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    let gate: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
    server = await serve({
      ...mapped,
      internal: {
        ...mapped.internal,
        async findOne(...args) {
          const row = await mapped.internal.findOne(...args);
          // The first call has deleted the grant and is about to settle its leased task.
          if (args[0] === outbox && gate) {
            const wait = gate;
            gate = undefined;
            reached();
            await wait;
          }
          return row;
        },
      },
    }, { plugins: [datafnMultiRegionPlugin({ regionId: "region:test", directory: createMemoryIndexedDirectoryStore() })] });
    const first = server.eraseNamespace(namespace).then(() => null, (error: Error) => error);
    await paused;
    expect(await db.rawSql!.query(`SELECT id FROM ${grants}`)).toEqual([]);
    const leased = await db.internal.findMany(outbox, []);
    expect(leased).toMatchObject([{ namespace: grantNamespace, attempts: 0 }]);
    await server.eraseNamespace(namespace);
    release();

    expect(String(await first)).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
    expect(await db.internal.findMany(outbox, [])).toEqual(leased);
  });

  it.each(overlaps)("lets exactly one of two overlapping erases go on (%s)", async (order) => {
    await expectOneEraseGoesOn(db, db, order);
  });

  it("deletes nothing written after the erase it waited for finished", async () => {
    await expectWaitingEraseKeepsLaterWrites(db, db);
  });

  it("lets exactly one of three overlapping erases go on", async () => {
    await expectOneOfThreeErases([db, db, db]);
  });

  it("completes an interrupted erase on the next call", async () => {
    await expectRepeatCompletes(db);
  });

  it("removes the public links the plugin's own function removes, and no other namespace's", async () => {
    await expectSamePublicLinks(db);
  });

  it.each([
    { part: "delete", result: { changes: [{ resource: "__datafn_permissions_global", id: "test-grant", record: { id: "test-grant" } }] } },
    { part: "revocation", result: { actorId: "test-actor", lostGrants: [{ resourceType: "note", resourceNs: "org:other", resourceId: recordId, principalId: namespace, level: "viewer" }] } },
  ])("records no $part change in another namespace after another call finished the erase", async ({ result }) => {
    const grants = "__datafn_permissions_global";
    const plan = "datafn.namespace-erase.plan";
    await db.rawSql!.execute(
      `CREATE TABLE ${grants} (id text PRIMARY KEY, __ns text, resourceType text, resourceNs text, resourceId text, principalId text, level text, revokedAt text)`,
    );
    await ensureInternalTable(db, "__datafn_idempotency");
    await db.internal.create("__datafn_idempotency", {
      id: `${plan}:test-part`, namespace, client_id: null, mutation_id: plan, created_at: new Date(0).toISOString(),
      result: JSON.stringify({ namespace: "org:other", ...result }),
    });
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { ...fixtureModels, [grants]: grants } });
    const settled = gate();
    let step: "idle" | "replay" | "paused" = "idle";
    server = await serve({
      ...mapped,
      async findMany(params) {
        const rows = await mapped.findMany<any>(params);
        // The part is settled once the grants it covers are read.
        if (step === "replay" && params.model === grants) {
          step = "paused";
          await settled.pass();
        }
        return rows;
      },
      internal: {
        ...mapped.internal,
        async findMany(...args) {
          const rows = await mapped.internal.findMany(...args);
          if (step === "idle" && rows.some((row) => row.id === `${plan}:test-part`)) step = "replay";
          return rows;
        },
      },
    });
    const recorded = async () => (await db.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: "org:other" }])).length;
    const first = server.eraseNamespace(namespace).then(() => null, (error: Error) => error);
    await settled.waiting;
    await server.eraseNamespace(namespace);
    expect(await recorded()).toBe(1);
    settled.release();

    expect(String(await first)).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
    expect(await recorded()).toBe(1);
  });

  it.each(["memory", "SQL without transactions"])("runs erase hooks in the order of the plugins without an erase fence (%s)", async (kind) => {
    const adapter = kind === "memory" ? memoryAdapter()
      : { ...db, capabilities: { ...db.capabilities, transactions: { ...db.capabilities.transactions, supported: false } } };
    if (kind === "memory") await wrapWithRowLevelNamespace(adapter, { enabled: true, columnName: "__ns" }).create({ model: "test_link", data: { id: "a" }, namespace });
    else await seedHookTables(db);
    const links = publicLinks();
    server = await serve(adapter, { plugins: [links.plugin, addOn(async () => { throw new Error("test hook failed"); })] });
    await expect(server.eraseNamespace(namespace)).rejects.toThrow("test hook failed");
    expect(links.removed).toHaveLength(kind === "memory" ? 1 : 2);
    expect((await adapter.findMany<{ id: string }>({ model: "test_link", where: [] })).map((row) => row.id)).toEqual(kind === "memory" ? [] : ["other"]);
  });

  it.each(["tombstone", "revision", "record"])("writes no %s delete after another call finished the erase", async (step) => {
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let state: "idle" | "armed" | "passed" = "idle";
    const arm = () => { if (state === "idle") state = "armed"; };
    // Holds the first write (or its transaction) that follows the ownership check of `step`.
    const pause = async () => {
      if (state !== "armed") return;
      state = "passed";
      reached();
      await gate;
    };
    const deleted = (table: string) => { if (step === "record" && table === "__datafn_revisions") arm(); };
    let deindexed = 0;
    server = await serve({
      ...db,
      async deleteMany(params) { await pause(); return db.deleteMany(params); },
      internal: {
        ...db.internal,
        async update(...args) { await pause(); return db.internal.update(...args); },
        async delete(...args) {
          await pause();
          const count = await db.internal.delete(...args);
          deleted(args[0]);
          return count;
        },
      },
      async transaction(work, options) {
        await pause();
        return db.transaction((tx) => work({
          ...tx,
          internal: {
            ...tx.internal,
            async delete(...args) {
              const count = await tx.internal.delete(...args);
              deleted(args[0]);
              return count;
            },
          },
        }), options);
      },
    }, {
      searchProvider: {
        name: "test-search",
        search: async () => [],
        async updateIndices({ operation }) {
          // The erase de-indexes a page before its tombstones, and again before its deletes.
          if (operation === "delete" && ++deindexed === (step === "tombstone" ? 1 : step === "revision" ? 2 : 0)) arm();
        },
      },
    });
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    const first = server.eraseNamespace(namespace).then(() => null, (error: Error) => error);
    await paused;
    await server.eraseNamespace(namespace);
    expect(await post(server, "mutation", { ...mutation, mutationId: "test-reuse" })).toMatchObject({ ok: true, result: { ok: true } });
    const stored = async () => ({
      notes: await db.findMany({ model: "note", where: [] }),
      changes: await db.internal.findMany("__datafn_changes", []),
      revisions: await db.internal.findMany("__datafn_revisions", []),
    });
    const before = await stored();
    expect(before.notes).toMatchObject([{ id: recordId }]);
    expect(before.revisions).toHaveLength(1);
    release();

    expect(String(await first)).toContain("DATAFN_NAMESPACE_ERASE_SUPERSEDED");
    expect(await stored()).toEqual(before);
  });

  it("holds the fence through every write after the erase claim", async () => {
    await db.rawSql!.execute("CREATE TABLE step (id text, __ns text, prevId text, nextId text NOT NULL, PRIMARY KEY (__ns, id))");
    await db.rawSql!.execute('CREATE TABLE note_step (id text, __ns text, "from" text, "to" text, PRIMARY KEY (__ns, id))');
    await db.rawSql!.execute("INSERT INTO note VALUES ('note:a', ?, 'test')", [namespace]);
    await db.rawSql!.execute("INSERT INTO step VALUES ('step:a', ?, 'step:b', 'step:b'), ('step:b', ?, NULL, 'step:a')", [namespace, namespace]);
    const mapped = kyselyAdapter({
      db: connection, dialect: "sqlite", schema: { note: "note", step: "step", note_step: "note_step" },
    });
    let claimed = false;
    let transactions = 0;
    const outside: string[] = [];
    const watch = <A extends unknown[], R>(name: string, call: (...args: A) => R) => (...args: A): R => {
      if (claimed) outside.push(`${name} ${JSON.stringify(args[0])}`);
      return call(...args);
    };
    const eraseSchema: DatafnSchema = {
      resources: [...schema.resources, {
        name: "step", version: 1, idPrefix: "step",
        fields: [{ name: "prevId", type: "string", nullable: true }, { name: "nextId", type: "string", required: true }],
      }],
      relations: [
        { from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" },
        { from: "step", to: "step", type: "many-one", relation: "next", fkField: "nextId", onDelete: "restrict" },
        { from: "note", to: "step", type: "many-many", relation: "steps", joinTable: "note_step" },
      ],
      relationIntegrity: "database",
    };
    server = await serve({
      ...mapped,
      update: watch("update", mapped.update),
      updateMany: watch("updateMany", mapped.updateMany),
      delete: watch("delete", mapped.delete),
      deleteMany: watch("deleteMany", mapped.deleteMany),
      internal: {
        ...mapped.internal,
        create: watch("internal.create", mapped.internal.create),
        update: watch("internal.update", mapped.internal.update),
        delete: watch("internal.delete", mapped.internal.delete),
      },
      async transaction(work, options) {
        const result = await mapped.transaction(work, options);
        claimed ||= await namespaceEraseGeneration(db, namespace) === 1;
        transactions++;
        return result;
      },
    }, { schema: eraseSchema });
    await db.rawSql!.execute("INSERT INTO note_step VALUES ('edge:a', ?, 'note:a', 'step:a')", [namespace]);

    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ deleted: { note: 1, step: 2, note_step: 1 }, tombstones: 4 });
    // The sequence counter's row, which a first change creates before its transaction.
    expect(outside.filter((write) => write !== `internal.create "${meta}"`)).toEqual([]);
    expect(transactions).toBeGreaterThan(5);
  });

  it("gives a push's later changes sequences above an erase that finished within it", async () => {
    let writes = 0;
    server = await serve(afterProbe(db, async (work, options) => {
      const result = await db.transaction(work, options);
      // After the support probe and the first mutation's commit.
      if (++writes === 2) await server!.eraseNamespace(namespace);
      return result;
    }));
    const second = { ...mutation, id: "note:second", mutationId: "test-second" };
    expect(await post(server, "push", { clientId: mutation.clientId, mutations: [mutation, second] }))
      .toMatchObject({ ok: true, result: { applied: [mutation.mutationId, second.mutationId] } });
    const changes = await db.internal.findMany("__datafn_changes", [], { orderBy: "server_seq" });
    expect(changes.map(({ op, record_id }) => [op, record_id])).toEqual([["delete", recordId], ["insert", second.id]]);
    expect(Number(changes[1]!.server_seq)).toBeGreaterThan(Number(changes[0]!.server_seq));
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
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { ...fixtureModels, step: "step" } });
    await seedHookTables(db);
    let beforeClaim: (() => Promise<unknown>) | undefined;
    server = await serve({
      ...mapped,
      async transaction(work, options) {
        const write = beforeClaim;
        beforeClaim = undefined;
        await write?.();
        return mapped.transaction(work, options);
      },
    }, { schema: cycle ? stepSchema : schema, plugins: [addOn()] });
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    if (late) beforeClaim = writeCycle;

    await expect(server.eraseNamespace(namespace)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED" });
    expect(await hookRows(db)).toEqual(["a", "a2", "other"]);
    expect(await namespaceEraseGeneration(db, namespace)).toBe(0);
    expect(await post(server, "mutation", { ...mutation, id: "note:second", mutationId: "test-second" }))
      .toMatchObject({ ok: true, result: { ok: true } });
    expect(await db.findMany({ model: "note", where: [] })).toHaveLength(2);
  });

  it("reports another erase before a cycle that appears while the hooks run", async () => {
    await db.rawSql!.execute('CREATE TABLE step (id text, __ns text, prevId text NOT NULL, PRIMARY KEY (__ns, id), UNIQUE (__ns, prevId), ' +
      "FOREIGN KEY (__ns, prevId) REFERENCES step (__ns, id) ON DELETE RESTRICT)");
    await seedHookTables(db);
    const cyclic: DatafnSchema = {
      resources: [...schema.resources, {
        name: "step", version: 1, idPrefix: "step", fields: [{ name: "prevId", type: "string", required: true, unique: true }],
      }],
      relations: [{ from: "step", to: "step", type: "many-one", relation: "prev", fkField: "prevId", onDelete: "restrict" }],
      relationIntegrity: "database",
    };
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { ...fixtureModels, step: "step" } });
    const other = await serve(mapped, { schema: cyclic });
    server = await serve(mapped, { schema: cyclic, plugins: [addOn(async () => {
      await other.eraseNamespace(namespace);
      await db.rawSql!.execute("INSERT INTO step VALUES ('step:a', ?, 'step:b'), ('step:b', ?, 'step:a')", [namespace, namespace]);
    })] });
    try {
      await expect(server.eraseNamespace(namespace)).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_SUPERSEDED" });
    } finally {
      await other.close();
    }
  });

  const driverRefusals = [
    "Transactions are not supported yet.",
    "No transactions support in neon-http driver",
    "No transactions support in Xata Http driver",
  ];

  it.each(driverRefusals)("writes and erases without a fence when the driver refuses to start a transaction (%s)", async (refusal) => {
    await seedHookTables(db);
    let hooked = false;
    const refusing: Adapter = { ...db, transaction: async () => { throw new Error(refusal); } };
    server = await serve(refusing, { plugins: [addOn(async () => { hooked = true; })] });
    await db.rawSql!.execute("INSERT INTO note (id, __ns, title) VALUES (?, ?, 'test note')", [recordId, namespace]);
    const push = { clientId: mutation.clientId, mutations: [{ ...mutation, id: "note:pushed" }] };
    expect(await post(server, "push", push)).toMatchObject({ ok: true, result: { applied: [mutation.mutationId], errors: [] } });
    const notes = (await noteIds(db)).length;
    expect(await post(server, "mutation", { ...mutation, id: "note:second", mutationId: "test-second" }))
      .toMatchObject({ result: { ok: false, errors: [{ message: "Transaction failed" }] } });
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ deleted: { note: notes, test_hook: 2 } });
    expect(hooked).toBe(true);
    expect(await noteIds(db)).toEqual([]);
  });

  it.each(driverRefusals)("merges pushed KV values when the driver refuses to start a transaction (%s)", async (refusal) => {
    await db.rawSql!.execute("CREATE TABLE kv (id text, __ns text, value text, PRIMARY KEY (__ns, id))");
    await db.rawSql!.execute("INSERT INTO kv (id, __ns, value) VALUES ('kv:existing', ?, 'before')", [namespace]);
    const mapped = kyselyAdapter({ db: connection, dialect: "sqlite", schema: { ...fixtureModels, kv: "kv" } });
    server = await serve({ ...mapped, transaction: async () => { throw new Error(refusal); } });
    const mutations = ["kv:existing", "kv:missing"].map((id) => ({
      ...mutation, resource: "kv", operation: "merge", id, record: { value: "after" }, mutationId: `test-merge-${id}`,
    }));
    expect(await post(server, "push", { clientId: mutation.clientId, mutations }))
      .toMatchObject({ ok: true, result: { applied: mutations.map((merge) => merge.mutationId), errors: [] } });
    expect(await db.rawSql!.query("SELECT id, value FROM kv ORDER BY id"))
      .toEqual([{ id: "kv:existing", value: "after" }, { id: "kv:missing", value: "after" }]);
  });

  it.each([
    ["lock timeout", { code: "ER_LOCK_WAIT_TIMEOUT" }, "Lock wait timeout exceeded"],
    ["lost connection", { code: "ECONNRESET" }, "read ECONNRESET"],
    ["lost connection without a code", {}, "Connection terminated unexpectedly"],
    ["serialization failure", { code: "40001" }, "could not serialize access"],
    ["database error that names a missing feature", { code: "0A000" }, "transactions are not supported here"],
    ["wrapped database error", { cause: { code: "08006" } }, "transactions are not supported here"],
    ["database error wrapped twice", { cause: { cause: { code: "40P01" } } }, "transactions are not supported here"],
    ["network error wrapped three times", { cause: { cause: { cause: { code: "ETIMEDOUT" } } } }, "No transactions support in test driver"],
    ["lost connection that a wrapper words alike", { cause: new Error("Connection terminated unexpectedly") }, "No transaction support check failed"],
    ["endless chain of causes", { get cause() { return this; } }, "No transactions support in test driver"],
  ])("keeps the fence when a transaction fails to start for another reason (%s)", async (_reason, fields, message) => {
    let failing = true;
    let hooks = 0;
    await seedHookTables(db);
    server = await serve({
      ...db,
      transaction: (work, options) => failing ? Promise.reject(Object.assign(new Error(message), fields)) : db.transaction(work, options),
    }, { plugins: [addOn(async () => { hooks++; })] });
    expect(await post(server, "mutation")).toMatchObject({ result: { ok: false, errors: [{ retryable: true }] } });
    const push = { clientId: mutation.clientId, mutations: [mutation] };
    expect(await post(server, "push", push)).toMatchObject({ ok: false });
    await expect(server.eraseNamespace(namespace)).rejects.toThrow();
    expect(hooks).toBe(0);
    await expectNoMutation(db);

    failing = false;
    await prepareNamespaceEraseFence(db, namespace);
    await runNamespaceFenceTransaction(db, namespace, (tx) => beginNamespaceErase(tx, namespace, true));
    expect(await post(server, "mutation")).toMatchObject({ ok: false, error: { code: "CONFLICT", details: { retryable: true } } });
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

  it("reports a failed transact step when the receipt store refuses its result", async () => {
    server = await serve({
      ...db,
      transaction: (work, options) => db.transaction((tx) => {
        // As PostgreSQL does, refuse every statement after a failed one.
        let aborted = false;
        const run = async <T>(statement: () => Promise<T>): Promise<T> => {
          if (aborted) throw new Error("current transaction is aborted");
          return statement().catch((error) => { aborted = true; throw error; });
        };
        return work({
          ...tx,
          create: (params) => run(() => tx.create(params)),
          internal: {
            ...tx.internal,
            create: (...args) => run(() => tx.internal.create(...args)),
            findOne: (...args) => run(() => tx.internal.findOne(...args)),
          },
        });
      }, options),
    });
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await expectFailedStepReported(server);
    expect(await db.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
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
    const message = "The write could not store its result; retry it";
    expect(await post(server, "mutation")).toMatchObject({ result: { ok: false, errors: [{ message, retryable: true }] } });
    const push = { clientId: mutation.clientId, mutations: [mutation] };
    expect(await post(server, "push", push)).toMatchObject({ result: { errors: [{ message, retryable: true }] } });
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
    return kyselyAdapter({ db, dialect: "postgres", schema: fixtureModels });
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

  it.each(overlaps)("lets exactly one of two overlapping erases go on (%s)", async (order) => {
    await expectOneEraseGoesOn(owner, writer, order);
  });

  it("deletes nothing written after the erase it waited for finished", async () => {
    await expectWaitingEraseKeepsLaterWrites(owner, writer);
  });

  it("lets exactly one of three overlapping erases go on", async () => {
    await expectOneOfThreeErases([owner, writer, connect()]);
  });

  it("completes an interrupted erase on the next call", async () => {
    await expectRepeatCompletes(owner);
  });

  it("removes the public links the plugin's own function removes, and no other namespace's", async () => {
    await expectSamePublicLinks(owner);
  });

  it("reports a duplicate insert in an atomic transact, which aborts the transaction", async () => {
    server = await serve(writer);
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await expectFailedStepReported(server);
    expect(await owner.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
  });

  it.each([
    { advance: false, attempts: 3, refusal: { result: { ok: false, errors: [{ code: "INTERNAL", retryable: true }] } } },
    { advance: true, attempts: 2, refusal: { ok: false, error: { code: "CONFLICT", details: { retryable: true } } } },
  ])("holds the observed generation across serialization retries (generation advances = $advance)", async ({ advance, attempts, refusal }) => {
    let count = 0;
    server = await serve(afterProbe(writer, (work) => writer.transaction(async (tx) => {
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
    }, { isolationLevel: "repeatable_read" })));

    expect(await post(server, "mutation")).toMatchObject(refusal);
    expect(count).toBe(attempts);
    await expectNoMutation(owner);
  });
});

const mysqlUrl = process.env.DATAFN_TEST_MYSQL_URL;
/** The tables an erase writes to in the step that records a planned change. */
const replayTables = ["__datafn_idempotency", "__datafn_changes"] as const;

describe.skipIf(!mysqlUrl)("namespace fence on MySQL", { timeout: 15_000 }, () => {
  const schemaName = `data175_${process.pid}_${Date.now()}`;
  const connections: Kysely<any>[] = [];
  let catalog: Adapter;
  let owner: Adapter;
  let uri: string;
  let server: DatafnServer | undefined;

  function connect(uri: string, models: Record<string, string> = fixtureModels) {
    const db = new Kysely({ dialect: new MysqlDialect({ pool: mysql.createPool({ uri, connectionLimit: 1 }) }) });
    connections.push(db);
    return kyselyAdapter({ db, dialect: "mysql", schema: models });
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
    server = await serve(owner, { plugins: [addOn()] });
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
    await owner.rawSql!.execute("ALTER TABLE __datafn_meta ENGINE=MyISAM");
    await seedHookTables(owner);

    expect(await post(server, "mutation", { ...mutation, id: "note:second", mutationId: "test-second" }))
      .toMatchObject({ result: { ok: false, errors: [{ code: "INTERNAL", retryable: false }] } });
    await expect(server.eraseNamespace(namespace)).rejects.toThrow("Could not verify a transactional DataFn namespace erase fence");
    expect(await owner.findMany({ model: "note", where: [] })).toMatchObject([{ id: recordId }]);
    expect(await hookRows(owner)).toEqual(["a", "a2", "other"]);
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

  it("erases two namespaces at once", async () => {
    const other = connect(uri);
    const namespaces = [namespace, "team:Green"];
    for (const ns of namespaces) {
      for (let index = 0; index < 60; index++) {
        await owner.rawSql!.execute("INSERT INTO note VALUES (?, ?, 'test')", [`note:${index}`, ns]);
      }
    }
    server = await serve(owner);
    const second = await serve(other);
    try {
      const results = await Promise.all([server.eraseNamespace(namespaces[0]!), second.eraseNamespace(namespaces[1]!)]);
      expect(results).toMatchObject([{ deleted: { note: 60 }, tombstones: 60 }, { deleted: { note: 60 }, tombstones: 60 }]);
    } finally {
      await second.close();
    }
    expect(await owner.findMany({ model: "note", where: [] })).toEqual([]);
    for (const ns of namespaces) expect(await namespaceEraseGeneration(owner, ns)).toBe(2);
  });

  it.each(overlaps)("lets exactly one of two overlapping erases go on (%s)", async (order) => {
    await expectOneEraseGoesOn(owner, connect(uri), order);
  });

  it("deletes nothing written after the erase it waited for finished", async () => {
    await expectWaitingEraseKeepsLaterWrites(owner, connect(uri));
  });

  it("lets exactly one of three overlapping erases go on", async () => {
    await expectOneOfThreeErases([owner, connect(uri), connect(uri)]);
  });

  it("completes an interrupted erase on the next call", async () => {
    await expectRepeatCompletes(owner);
  });

  it("removes the public links the plugin's own function removes, and no other namespace's", async () => {
    await expectSamePublicLinks(owner);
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

  it.each(replayTables)("refuses an erase before its hooks when %s, which its replay step writes to, is not InnoDB", async (table) => {
    await seedHookTables(owner);
    await owner.rawSql!.execute(`ALTER TABLE ${table} ENGINE=MyISAM`);
    server = await serve(owner, { plugins: [addOn()] });
    await expect(server.eraseNamespace(namespace)).rejects.toMatchObject({
      code: "DATAFN_NAMESPACE_ERASE_UNSUPPORTED",
      message: expect.stringContaining(`table "${table}" must use the InnoDB engine; run ALTER TABLE ${table} ENGINE=InnoDB`),
    });
    expect(await hookRows(owner)).toEqual(["a", "a2", "other"]);
    expect(await namespaceEraseGeneration(owner, namespace)).toBe(0);
    await owner.rawSql!.execute(`ALTER TABLE ${table} ENGINE=InnoDB`);
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ deleted: { test_hook: 2 } });
  });

  it.each(replayTables)("records a planned change once when %s stops using InnoDB during an erase", async (table) => {
    const other = "org:other";
    const grants = "__datafn_permissions_global";
    const plan = "datafn.namespace-erase.plan";
    await seedHookTables(owner);
    await owner.rawSql!.execute(`CREATE TABLE ${grants} (id varchar(64) PRIMARY KEY, __ns varchar(64), resourceType text, resourceNs text, resourceId text, principalId text, level text, revokedAt text)`);
    await owner.internal.create("__datafn_idempotency", {
      id: `${plan}:test-part`, namespace, client_id: null, mutation_id: plan, created_at: new Date(0).toISOString(),
      result: JSON.stringify({ namespace: other, changes: [{ resource: grants, id: "test-grant", record: { id: "test-grant" } }] }),
    });
    const planned = () => owner.internal.findMany("__datafn_idempotency", [{ field: "id", op: "eq", value: `${plan}:test-part` }]);
    const recorded = () => owner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: other }]);
    const mapped = connect(uri, { ...fixtureModels, [grants]: grants });
    let failing = true;
    server = await serve({
      ...mapped,
      transaction: (work, options) => mapped.transaction((tx) => work({
        ...tx,
        internal: {
          ...tx.internal,
          // The replay step fails after its writes, which MyISAM does not roll back.
          async delete(target, where) {
            const removed = await tx.internal.delete(target, where);
            if (failing && where.some(({ value }) => value === `${plan}:test-part`)) throw new Error("test connection lost");
            return removed;
          },
        },
      }), options),
    }, { plugins: [addOn(async () => {
      if (failing) await owner.rawSql!.execute(`ALTER TABLE ${table} ENGINE=MyISAM`);
    })] });

    const refusal = await server.eraseNamespace(namespace).then(() => "completed", (error: Error) => error.message);
    expect(await planned()).toHaveLength(1);
    expect(await recorded()).toEqual([]);
    expect(refusal).toContain("must use InnoDB");
    expect(refusal).toContain(`run ALTER TABLE ${table} ENGINE=InnoDB`);

    failing = false;
    await owner.rawSql!.execute(`ALTER TABLE ${table} ENGINE=InnoDB`);
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ pendingPlanParts: 0 });
    expect(await planned()).toEqual([]);
    expect(await recorded()).toHaveLength(1);
  });

  it.each(["__datafn_seed", "__datafn_commit_events"])("stops an erase before its hooks when %s is missing and cannot be created", async (table) => {
    await seedHookTables(owner);
    server = await serve(owner, { plugins: [addOn()] });
    await owner.rawSql!.execute(`DROP TABLE ${table}`);
    await expect(server.eraseNamespace(namespace)).rejects.toThrow("key specification");
    expect(await hookRows(owner)).toEqual(["a", "a2", "other"]);
    expect(await post(server, "mutation")).toMatchObject({ ok: true, result: { ok: true } });
  });

  it.each(["existing sequence row", "missing sequence row", "missing sequence row, atomic store"])("records an erase's change in a namespace that is being written to (%s)", async (row) => {
    const other = "org:other";
    const grants = "__datafn_permissions_global";
    const plan = "datafn.namespace-erase.plan";
    await owner.rawSql!.execute(`CREATE TABLE ${grants} (id varchar(64) PRIMARY KEY, __ns varchar(64), resourceType text, resourceNs text, resourceId text, principalId text, level text, revokedAt text)`);
    if (row.startsWith("existing")) await owner.internal.create(meta, { id: `meta:${other}`, namespace: other, next_server_seq: 5 });
    await owner.internal.create("__datafn_idempotency", {
      id: `${plan}:test-part`, namespace, client_id: null, mutation_id: plan, created_at: new Date(0).toISOString(),
      result: JSON.stringify({ namespace: other, changes: [{ resource: grants, id: "test-grant", record: { id: "test-grant" } }] }),
    });
    const atomicKv = row.endsWith("atomic store") ? createMemoryAtomicKVStore() : undefined;
    const writer = connect(uri);
    const mapped = connect(uri, { ...fixtureModels, [grants]: grants });
    let written = false;
    server = await serve({
      ...mapped,
      transaction: (work, options) => mapped.transaction((tx) => work({
        ...tx,
        internal: {
          ...tx.internal,
          // Another write takes a sequence once this transaction's snapshot stands.
          async findOne(table, where) {
            if (!written && table === meta && where.some(({ value }) => value === other)) {
              written = true;
              const store = new DatabaseSequenceStore(writer);
              await (atomicKv ? new ChainedSequenceStore(new AtomicSequenceStore(atomicKv), store) : store).getNext(other);
            }
            return tx.internal.findOne(table, where);
          },
        },
      }), options),
    }, atomicKv ? { stores: { atomicKv } } : {});
    await expect(server.eraseNamespace(namespace)).resolves.toMatchObject({ pendingPlanParts: 0 });
    expect(written).toBe(true);
    const seqs = (await owner.internal.findMany("__datafn_changes", [{ field: "namespace", op: "eq", value: other }])).map((change) => change.server_seq);
    expect(seqs).toEqual([row.startsWith("existing") ? 6 : 2]);
    if (atomicKv) expect(await new AtomicSequenceStore(atomicKv).getCurrent(other)).toBe(2);
  });

  it.each(["transact", "push", "mutation"])("writes without namespace isolation when the receipt table is not InnoDB (%s)", async (route) => {
    await owner.rawSql!.execute("ALTER TABLE __datafn_idempotency ENGINE=MyISAM");
    await owner.rawSql!.execute("DROP TABLE note");
    await owner.rawSql!.execute("CREATE TABLE note (id varchar(64) PRIMARY KEY, title text) ENGINE=InnoDB");
    server = await serve(owner, { rowLevelNamespace: false });
    const body = { transact: { steps: [{ mutation }] }, push: { clientId: mutation.clientId, mutations: [mutation] }, mutation }[route];
    expect(await post(server, route, body)).toMatchObject({ ok: true });
    expect(await noteIds(owner)).toEqual([recordId]);
    expect(await owner.internal.findMany("__datafn_idempotency", [])).toHaveLength(1);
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

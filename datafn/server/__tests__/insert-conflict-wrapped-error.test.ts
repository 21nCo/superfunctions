/**
 * DATA-234: current Drizzle wraps the driver's error, so a duplicate id is only
 * named on `cause`. Runs on PostgreSQL through PGlite and the Drizzle adapter.
 */
import { PGlite } from "@electric-sql/pglite";
import type { Adapter } from "@superfunctions/db";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { drizzle } from "drizzle-orm/pglite";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isConflictError } from "../src/execution/conflict-error.js";
import { DbIdempotencyStore } from "../src/execution/idempotency-db.js";
import { serveCleanup } from "./helpers/commit-events-fixture.js";

const WORDS = "unique duplicate conflict already exists";
const id = "note:taken";
const schema = {
  resources: [{
    name: "note",
    version: 1,
    // `amount` is an integer column, so PostgreSQL refuses words in it and
    // `title` is NOT NULL there: failures the schema does not catch first.
    fields: ["title", "body", "amount"].map((name) => ({ name, type: "string", required: false, nullable: true })),
  }],
  relations: [],
};
const notes = pgTable("note", {
  id: text().primaryKey(), __ns: text(), title: text().notNull(), body: text(), amount: integer(),
});
const conflict = { status: 409, body: { error: { code: "CONFLICT", message: "Record already exists", details: { path: "id" } } } };
const internal = { body: { result: { ok: false, errors: [{ code: "INTERNAL", message: "Internal error", path: "$" }] } } };
const saved = { status: 200, body: { result: { ok: true } } };

/**
 * Throws PostgreSQL's own errors the way Drizzle 0.45 does (`DrizzleQueryError`).
 * The Drizzle version installed here, 0.35, passes them on unwrapped.
 */
function wrapQueryErrors<T extends Pick<PGlite, "query">>(client: T): T {
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "query") {
        return async (query: string, params: unknown[] = [], options?: never) => {
          try {
            return await target.query(query, params, options);
          } catch (cause) {
            throw Object.assign(new Error(`Failed query: ${query}\nparams: ${params}`), { query, params, cause });
          }
        };
      }
      if (key === "transaction") {
        return (run: (tx: T) => Promise<unknown>) => value.call(target, (tx: T) => run(wrapQueryErrors(tx)));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The first update misses the row, as it does when another caller creates it right after. */
function losesTheRace(db: Adapter, transactions: boolean): Adapter {
  let missed = false;
  const missFirstUpdate = (target: Adapter): Adapter => ({
    ...target,
    update: async (params: Parameters<Adapter["update"]>[0]) => {
      if (missed || params.model !== "note") return target.update(params);
      missed = true;
      throw { name: "NotFoundError", message: "Record not found" };
    },
  }) as Adapter;
  return {
    ...missFirstUpdate(db),
    capabilities: { ...db.capabilities, transactions: { ...db.capabilities.transactions, supported: transactions } },
    transaction: ((run: (tx: Adapter) => Promise<unknown>, options: never) =>
      db.transaction((tx) => run(missFirstUpdate(tx as unknown as Adapter)), options)) as Adapter["transaction"],
  };
}

/** Rethrows what a failed create throws, in a transaction too. */
function wrapsCreateErrors(db: Adapter, wrap: (cause: unknown) => unknown): Adapter {
  return {
    ...db,
    create: (params: Parameters<Adapter["create"]>[0]) => db.create(params).catch((error) => { throw wrap(error); }),
    transaction: ((run: (tx: Adapter) => Promise<unknown>, options: never) =>
      db.transaction((tx) => run(wrapsCreateErrors(tx as unknown as Adapter, wrap)), options)) as Adapter["transaction"],
  } as Adapter;
}

/** No transactions, and another caller creates the record right before this one does. */
function losesTheCreate(base: Adapter, winner: Record<string, unknown>, rethrow = (error: unknown) => error): Adapter {
  let lost = false;
  return {
    ...base,
    capabilities: {
      ...base.capabilities,
      operations: { ...base.capabilities.operations, strictUpdateNotFound: true },
      transactions: { ...base.capabilities.transactions, supported: false },
    },
    findOne: base.findOne.bind(base),
    update: base.update.bind(base),
    create: async (params: Parameters<Adapter["create"]>[0]) => {
      if (lost || params.data.id !== winner.id) return base.create(params);
      lost = true;
      await base.create({ ...params, data: winner });
      return base.create(params).catch((error) => { throw rethrow(error); });
    },
  } as Adapter;
}

describe("a duplicate id on Drizzle and PostgreSQL", () => {
  let client: PGlite;
  let db: Adapter;
  const rows = () => db.findMany({ model: "note", where: [], namespace: "datafn" });
  const write = async (adapter: Adapter, operation: string, record: Record<string, unknown>, target = id) => {
    const app = await serveCleanup(adapter, [], { schema });
    return app.send("mutation", app.mutation({ resource: "note", operation, id: target, record }));
  };

  beforeAll(async () => {
    client = new PGlite();
    await client.exec("CREATE TABLE note (id text primary key, __ns text, title text not null, body text, amount integer, CONSTRAINT duplicate_conflict_check CHECK (amount > 0), CONSTRAINT note_body_excl EXCLUDE USING btree (body WITH =))");
    db = drizzleAdapter({ db: drizzle(wrapQueryErrors(client), { schema: { note: notes } }), dialect: "postgres" });
  }, 60_000);
  afterAll(() => client.close());
  beforeEach(async () => {
    await client.exec("DELETE FROM note");
    expect(await write(db, "insert", { title: "first", body: "taken" })).toMatchObject(saved);
  });

  it("gets the driver's error on `cause` only", async () => {
    const error = await db.create({ model: "note", data: { id, title: "second" }, namespace: "datafn" }).catch((caught) => caught);
    expect(error.message).toMatch(/^Failed query: insert into "note"/);
    expect(error.code).toBeUndefined();
    expect(error.cause).toMatchObject({ code: "23505" });
  });

  it("answers a second insert with CONFLICT and keeps the first row", async () => {
    expect(await write(db, "insert", { title: "second" })).toMatchObject(conflict);
    expect(await rows()).toMatchObject([{ id, title: "first" }]);
  });

  it.each([
    ["in a transaction", true],
    ["without transactions", false],
  ])("answers a merge that loses the race to create %s with CONFLICT and keeps the first row", async (_name, transactions) => {
    expect(await write(losesTheRace(db, transactions), "merge", { title: "second" })).toMatchObject(conflict);
    expect(await rows()).toMatchObject([{ id, title: "first", body: "taken" }]);
  });

  it.each([
    ["a missing required column", { body: WORDS }],
    ["a value the database quotes in its error", { title: WORDS, amount: WORDS }],
    ["an exclusion constraint, whose message says \"conflicting key\"", { title: WORDS, body: "taken" }],
    ["a check constraint named after a duplicate", { title: WORDS, amount: "-1" }],
  ])("answers INTERNAL for %s, whatever words the record holds", async (_name, record) => {
    expect(await write(db, "insert", record, "note:new")).toMatchObject(internal);
    expect(await write(db, "merge", record, "note:new")).toMatchObject(internal);
    expect(await rows()).toHaveLength(1);
  });
});

describe("a duplicate id on the in-memory database", () => {
  it.each(["check", "not null", "foreign key"])("answers CONFLICT when the id itself says \"%s constraint failed\"", async (kind) => {
    const db = memoryAdapter();
    const app = await serveCleanup(db, [], { schema });
    const taken = `note:${kind} constraint failed`;
    const insert = (title: string) =>
      app.send("mutation", app.mutation({ resource: "note", operation: "insert", id: taken, record: { title } }));
    expect(await insert("first")).toMatchObject(saved);
    expect(await insert("second")).toMatchObject(conflict);
    expect(await db.findMany({ model: "note", where: [], namespace: "datafn" })).toMatchObject([{ id: taken, title: "first" }]);
  });
});

describe("a merge that loses the race to create without transactions", () => {
  const kv = { resource: "kv", operation: "merge", id: "kv:prefs" };
  const note = { resource: "note", operation: "merge", id };
  const stored = { id: kv.id, value: { winner: 1 } };
  const first = { id, title: "first", body: "taken" };
  /** Drizzle 0.45: the duplicate is on `cause`, and the message holds the record's own words. */
  const onCauseOnly = (cause: unknown) => Object.assign(new Error(`Failed query: insert\nparams: ${WORDS}`), { cause });
  /** D1 and libSQL: the message names the duplicate, and so does its cause. */
  const onBoth = (cause: unknown) => Object.assign(new Error((cause as Error).message), { cause });
  const lose = async (winner: Record<string, unknown>, rethrow?: (error: unknown) => unknown) => {
    const base = memoryAdapter();
    const app = await serveCleanup(losesTheCreate(base, winner, rethrow), [], { schema });
    const rows = (model: string) => base.findMany({ model, where: [], namespace: "datafn" });
    return { app, rows };
  };

  it.each([
    ["merges a partial save into", { mine: 2 }, { winner: 1, mine: 2 }],
    ["replaces, as kv.set does,", "text", "text"],
  ])("%s the winner's KV record when the error names the duplicate", async (_name, value, expected) => {
    const { app, rows } = await lose(stored);
    expect(await app.send("mutation", app.mutation({ ...kv, record: { value } }))).toMatchObject(saved);
    expect(await rows("kv")).toMatchObject([{ id: kv.id, value: expected }]);
  });

  it("still updates the record through the mutation route when the error names the duplicate", async () => {
    const { app, rows } = await lose(first);
    expect(await app.send("mutation", app.mutation({ ...note, record: { title: "second" } }))).toMatchObject(saved);
    expect(await rows("note")).toMatchObject([{ id, title: "second", body: "taken" }]);
  });

  it.each([
    ["a partial KV save", kv, { value: { mine: 2 } }, stored],
    ["kv.set", kv, { value: "text" }, stored],
    ["a record merge", note, { title: "second" }, first],
  ])("answers %s with CONFLICT and keeps the winner's data when only the cause names it", async (_name, target, record, winner) => {
    const { app, rows } = await lose(winner, onCauseOnly);
    expect(await app.send("mutation", app.mutation({ ...target, record }))).toMatchObject(conflict);
    expect(await rows(target.resource)).toEqual([expect.objectContaining(winner)]);
  });

  it.each([
    ["kv.set and keeps the winner's data when only the cause names it", kv, { value: "text" }, stored, onCauseOnly],
    ["a record merge and keeps the winner's data when only the cause names it", note, { title: "second" }, first, onCauseOnly],
    ["a record merge and keeps the winner's data when the message and the cause name it", note, { title: "second" }, first, onBoth],
  ])("refuses a push of %s", async (_name, target, record, winner, rethrow) => {
    const { app, rows } = await lose(winner, rethrow);
    const { body } = await app.push([{ ...target, record }]);
    expect(body.result).toMatchObject({ applied: [], errors: [{ code: "INTERNAL" }] });
    expect(await rows(target.resource)).toEqual([expect.objectContaining(winner)]);
  });

  it("still updates the record on push when the error names the duplicate and has no cause", async () => {
    const { app, rows } = await lose(first);
    const { body } = await app.push([{ ...note, record: { title: "second" } }]);
    expect(body.result).toMatchObject({ errors: [] });
    expect(await rows("note")).toMatchObject([{ id, title: "second", body: "taken" }]);
  });
});

describe("a lost merge whose wrapper repeats the record's values", () => {
  const record = { title: "a unique title" };
  /** Like TypeORM's `QueryFailedError`, on a driver that keeps its transaction open after a failed statement. */
  const queryFailed = () => Object.assign(new Error(`insert into note failed for ${JSON.stringify(record)}`), {
    name: "QueryFailedError",
    cause: Object.assign(new Error(`Duplicate entry '${id}' for key 'PRIMARY'`), { code: "ER_DUP_ENTRY" }),
  });
  const loseMerge = async (transactions: boolean) => {
    const base = memoryAdapter();
    await base.create({ model: "note", data: { id, title: "first", body: "taken" }, namespace: "datafn" });
    const app = await serveCleanup(losesTheRace(wrapsCreateErrors(base, queryFailed), transactions), [], { schema });
    const response = await app.send("mutation", app.mutation({ resource: "note", operation: "merge", id, record }));
    return { response, rows: await base.findMany({ model: "note", where: [], namespace: "datafn" }) };
  };

  it.each([["in a transaction", true], ["without transactions", false]])("answers CONFLICT %s", async (_name, transactions) => {
    expect((await loseMerge(transactions)).response).toMatchObject(conflict);
  });

  it("leaves the first row unchanged", async () => {
    expect((await loseMerge(false)).rows).toEqual([expect.objectContaining({ id, title: "first", body: "taken" })]);
  });
});

describe("isConflictError", () => {
  const wrap = (cause: unknown, message = "Failed query") => Object.assign(new Error(message), { cause });

  it.each(["23505", "UNIQUE_VIOLATION", "ER_DUP_ENTRY", "SQLITE_CONSTRAINT_UNIQUE"])("finds code %s at any level", (code) => {
    const failure = Object.assign(new Error("test failure"), { code });
    for (const error of [failure, wrap(failure), wrap(wrap(failure)), Object.assign(wrap(new Error("other")), { code })]) {
      expect(isConflictError(error)).toBe(true);
    }
  });

  it("reads words on the innermost error only", () => {
    expect(isConflictError(wrap(new Error("UNIQUE constraint failed: note.id")))).toBe(true);
    expect(isConflictError(wrap(new Error("connection lost"), WORDS))).toBe(false);
    for (const nothing of [undefined, null, WORDS]) expect(isConflictError(nothing)).toBe(false);
  });

  it.each([
    ["23P01", 'conflicting key value violates exclusion constraint "note_body_excl"'],
    ["23502", 'null value in column "duplicate_of" violates not-null constraint'],
    ["23503", 'violates foreign key constraint "note_conflict_id_fkey"'],
    ["P2003", "Foreign key constraint violated: `note_conflict_id_fkey`"],
    ["ER_BAD_NULL_ERROR", "Column 'duplicate_of' cannot be null"],
    ["SQLITE_CONSTRAINT_NOTNULL", "NOT NULL constraint failed: note.duplicate_of"],
    ["SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT: SQLite error: CHECK constraint failed: unique_title"],
    [undefined, "D1_ERROR: NOT NULL constraint failed: note.duplicate_of: SQLITE_CONSTRAINT"],
    [undefined, "CHECK constraint failed: unique constraint failed"],
  ])("does not read words when code %s or the message names another failure", (code, message) => {
    const failure = Object.assign(new Error(message), { code });
    expect(isConflictError(failure)).toBe(false);
    expect(isConflictError(wrap(failure))).toBe(false);
  });

  it.each([
    ["SQLITE_CONSTRAINT_PRIMARYKEY", "UNIQUE constraint failed: note.id"],
    ["SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT: SQLite error: UNIQUE constraint failed: note.id"],
    ["ERR_SQLITE_ERROR", "UNIQUE constraint failed: note.id"],
    ["P2002", "Unique constraint failed on the fields: (`id`)"],
    ["23000", "Duplicate entry 'note:taken' for key 'PRIMARY'"],
    ["23000", "Duplicate entry 'note:check constraint failed' for key 'PRIMARY'"],
    ["ADAPTER_CONSTRAINT_VIOLATION", "UNIQUE constraint failed: record already exists"],
    [undefined, "D1_ERROR: UNIQUE constraint failed: note.id: SQLITE_CONSTRAINT"],
  ])("reads words when code %s leaves the failure open", (code, message) => {
    expect(isConflictError(wrap(Object.assign(new Error(message), { code })))).toBe(true);
  });

  it("ends when a cause points back to itself", () => {
    const self: Error & { cause?: unknown } = new Error("connection lost");
    self.cause = self;
    expect(isConflictError(self)).toBe(false);
    const inner = Object.assign(new Error("test failure"), { code: "23505", cause: undefined as unknown });
    inner.cause = wrap(inner);
    expect(isConflictError(inner.cause)).toBe(true);
    const wrapper = wrap(undefined, WORDS);
    expect(isConflictError(Object.assign(wrapper, { cause: wrap(wrapper, WORDS) }))).toBe(false);
  });

  it("keeps the idempotency store silent on a wrapped duplicate only", async () => {
    const warn = vi.fn();
    const set = (cause: Error) => new DbIdempotencyStore({
      internal: { findOne: async () => null, create: async () => { throw wrap(cause); } },
    } as unknown as Adapter, "datafn", { warn } as never, true)
      .set("client:test", "mutation:test", { ok: true, mutationId: "mutation:test", affectedIds: [], errors: [], deduped: false });
    await set(Object.assign(new Error("test failure"), { code: "23505" }));
    expect(warn).not.toHaveBeenCalled();
    await set(new Error("connection lost"));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

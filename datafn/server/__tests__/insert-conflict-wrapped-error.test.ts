/**
 * DATA-234: current Drizzle wraps the driver's error, so a duplicate id is only
 * named on `cause`. Runs on PostgreSQL through PGlite and the Drizzle adapter.
 */
import { PGlite } from "@electric-sql/pglite";
import type { Adapter } from "@superfunctions/db";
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
    await client.exec("CREATE TABLE note (id text primary key, __ns text, title text not null, body text, amount integer)");
    db = drizzleAdapter({ db: drizzle(wrapQueryErrors(client), { schema: { note: notes } }), dialect: "postgres" });
  }, 60_000);
  afterAll(() => client.close());
  beforeEach(async () => {
    await client.exec("DELETE FROM note");
    expect(await write(db, "insert", { title: "first" })).toMatchObject(saved);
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

  it("answers a merge that loses the race to create with CONFLICT and keeps the first row", async () => {
    expect(await write(losesTheRace(db, true), "merge", { title: "not found" })).toMatchObject(conflict);
    expect(await rows()).toMatchObject([{ id, title: "first" }]);
  });

  it("updates the row when a merge loses the race outside a transaction", async () => {
    expect(await write(losesTheRace(db, false), "merge", { title: "second" })).toMatchObject(saved);
    expect(await rows()).toMatchObject([{ id, title: "second" }]);
  });

  it.each([
    ["a missing required column", { body: WORDS }],
    ["a value the database quotes in its error", { title: WORDS, amount: WORDS }],
  ])("answers INTERNAL for %s, whatever words the record holds", async (_name, record) => {
    expect(await write(db, "insert", record, "note:new")).toMatchObject(internal);
    expect(await write(db, "merge", record, "note:new")).toMatchObject(internal);
    expect(await rows()).toHaveLength(1);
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

  it("ends when a cause points back to itself", () => {
    const self: Error & { cause?: unknown } = new Error("connection lost");
    self.cause = self;
    expect(isConflictError(self)).toBe(false);
    const inner = Object.assign(new Error("test failure"), { code: "23505", cause: undefined as unknown });
    inner.cause = wrap(inner);
    expect(isConflictError(inner.cause)).toBe(true);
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

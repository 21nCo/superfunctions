import Database from "better-sqlite3";
import { drizzle as sqliteDrizzle } from "drizzle-orm/better-sqlite3";
import { drizzle as mysqlDrizzle } from "drizzle-orm/mysql2";
import { drizzle as postgresDrizzle } from "drizzle-orm/node-postgres";
import { bigint as mysqlBigint, json as mysqlJson, mysqlTable, text as mysqlText } from "drizzle-orm/mysql-core";
import { bigint as postgresBigint, jsonb, pgTable, text as postgresText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import mysql from "mysql2/promise";
import pg from "pg";
import type { Adapter, FieldSchema } from "@superfunctions/db";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateMigrationStatements, type Dialect } from "../../../packages/cli/src/utils/generators.js";
import { createMigrationPlan, diffTables } from "../../../packages/cli/src/utils/schema-diff.js";
import { getSchema, observability, prompts, rag, storage } from "../src/index.js";
import { ValidationError } from "../src/core/errors.js";

const { TraceStorage } = observability;
const { PromptRegistry, PromptTemplate } = prompts;
const { DbVectorStore } = rag;
const { ResponseCache } = storage;
const future = Date.UTC(2050, 0, 1);
const cacheWriters = 12;
const { version, schemas } = getSchema();
const plan = createMigrationPlan("langfn", 0, version, diffTables(schemas, [], "langfn"));

const columns = {
  sqlite: { string: text, json: (name: string) => text(name, { mode: "json" }), datetime: integer },
  mysql: { string: mysqlText, json: mysqlJson, datetime: (name: string) => mysqlBigint(name, { mode: "number" }) },
  postgres: { string: postgresText, json: jsonb, datetime: (name: string) => postgresBigint(name, { mode: "number" }) }
};

function drizzleSchema(dialect: Dialect) {
  const table = { sqlite: sqliteTable, mysql: mysqlTable, postgres: pgTable }[dialect];
  const builders = columns[dialect];
  return Object.fromEntries(schemas.map(({ modelName, fields }) => [
    modelName,
    table(modelName, Object.fromEntries(Object.entries(fields).map(([name, field]: [string, FieldSchema]) => {
      if (field.type !== "string" && field.type !== "json" && field.type !== "datetime") {
        throw new Error(`No ${dialect} mapping for ${field.type}`);
      }
      return [name, builders[field.type](field.fieldName ?? name)];
    })))
  ]));
}

// The URL variables must point to empty, disposable databases. The test leaves the tables for inspection.
async function connect(dialect: Dialect, url?: string) {
  const schema = drizzleSchema(dialect);
  if (dialect === "sqlite") {
    const connection = new Database(":memory:");
    return {
      db: sqliteDrizzle(connection, { schema }),
      execute: async (sql: string) => connection.exec(sql),
      close: () => connection.close()
    };
  }
  if (!url) throw new Error(`Missing test database URL for ${dialect}`);
  if (dialect === "mysql") {
    const connection = await mysql.createConnection(url);
    return {
      db: mysqlDrizzle(connection, { schema, mode: "default" }),
      execute: (sql: string) => connection.query(sql),
      checkEmpty: async () => {
        const [tables] = await connection.query("SHOW TABLES");
        expect(tables).toHaveLength(0);
      },
      close: () => connection.end()
    };
  }
  const connection = new pg.Pool({ connectionString: url, max: cacheWriters });
  return {
    db: postgresDrizzle(connection, { schema }),
    execute: (sql: string) => connection.query(sql),
    checkEmpty: async () => {
      const { rows } = await connection.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()");
      expect(rows).toHaveLength(0);
    },
    close: () => connection.end()
  };
}

it("describes all six tables by default and only the selected groups when requested", () => {
  const { version, schemas } = getSchema();
  const names = schemas.map(({ modelName }) => modelName);
  expect(version).toBe(1);
  expect(names).toEqual([
    "langfn_traces", "langfn_trace_spans", "langfn_trace_feedback",
    "langfn_prompts", "langfn_cache", "langfn_documents"
  ]);
  expect(getSchema({ include: ["traces", "documents", "traces"] }).schemas.map((table) => table.modelName))
    .toEqual([...names.slice(0, 3), "langfn_documents"]);
  expect(getSchema({ include: [] }).schemas).toEqual([]);
});

it("generates BIGINT columns for all stored times in PostgreSQL", () => {
  const sql = generateMigrationStatements(plan, schemas, "postgres").join("\n");
  expect(sql.match(/"(?:createdAt|updatedAt|startedAt|endedAt|expiresAt)" BIGINT/g)).toHaveLength(9);
});

const dialects: { dialect: Dialect; url?: string }[] = [
  { dialect: "sqlite" },
  { dialect: "mysql", url: process.env.LANGFN_TEST_MYSQL_URL },
  { dialect: "postgres", url: process.env.LANGFN_TEST_POSTGRES_URL }
];

for (const { dialect, url } of dialects) {
  describe.runIf(dialect === "sqlite" || !!url)(`LangFn storage on the generated ${dialect} schema`, () => {
    let connection: Awaited<ReturnType<typeof connect>>;
    let db: Adapter;

    beforeAll(async () => {
      connection = await connect(dialect, url);
      await connection.checkEmpty?.();
      for (const statement of generateMigrationStatements(plan, schemas, dialect).filter(Boolean)) {
        await connection.execute(statement);
      }
      db = drizzleAdapter({ db: connection.db, dialect, adapterSchema: schemas });
    });

    beforeEach(async () => {
      for (const { modelName } of schemas) {
        await connection.execute(`DELETE FROM ${modelName}`);
      }
    });

    afterAll(async () => { await connection?.close(); });

    it("preserves scoped traces and span times and enforces their identities", async () => {
      const traces = new TraceStorage(db);
      const trace = {
        id: "test-storage-id", traceId: "🧪".repeat(255), tenantId: "test-tenant", userId: "test-user",
        kind: "completion", model: "test-model", provider: "test-provider", input: "hello",
        output: "world", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        cost: { input: 1, output: 2, total: 3 }, metadata: { source: "test" },
        status: "error", error: { message: "test error" }, createdAt: future
      } as const;
      await traces.saveTrace(trace);
      expect(await traces.findOne(trace.traceId, { tenantId: trace.tenantId })).toEqual(trace);
      await expect(traces.saveTrace({ ...trace, id: "other-id", tenantId: "other-tenant" }))
        .rejects.toThrow(/unique|duplicate/i);

      const span = {
        traceId: trace.traceId, spanId: "🧪".repeat(255), parentSpanId: "test-parent", name: "test-step",
        metadata: { source: "test" }, status: "error", startedAt: future, endedAt: future + 1,
        error: { message: "test error" }
      } as const;
      await traces.saveSpan(span);
      expect(await db.findMany({ model: "langfn_trace_spans" })).toEqual([span]);
      await expect(traces.saveSpan(span)).rejects.toThrow(/unique|duplicate/i);
      await traces.saveSpan({ ...span, traceId: "other-trace" });
    });

    it("stores unique unkeyed feedback IDs and deduplicates keyed retries", async () => {
      const traces = new TraceStorage(db, { feedbackIds: true });
      const scope = { tenantId: "test-tenant", userId: "test-user" };
      await traces.saveTrace({ traceId: "test-trace", ...scope });
      const feedback = {
        traceId: "test-trace", scope, rating: 4, comment: "test feedback",
        metadata: { source: "test" }, createdAt: future
      };
      await traces.saveFeedback(feedback);
      await traces.saveFeedback(feedback);
      const keyed = { ...feedback, clientKey: "test-client" };
      const saved = await traces.saveFeedback(keyed);
      expect(await traces.saveFeedback({ ...keyed, rating: 1 })).toEqual(saved);

      const rows = await traces.listFeedback(feedback.traceId);
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...feedback, ...scope, clientKey: null }),
        expect.objectContaining({ ...keyed, ...scope })
      ]));
      const stored = await db.findMany<{ id: string }>({ model: "langfn_trace_feedback" });
      const ids = stored.map(({ id }) => id);
      expect(ids.every((id) => typeof id === "string" && id.startsWith("feedback_"))).toBe(true);
      expect(new Set(ids).size).toBe(3);
    });

    it("reads back fractional, zero, negative, and whole feedback ratings as numbers", async () => {
      const traces = new TraceStorage(db, { feedbackIds: true });
      const traceId = "test-rated-trace";
      const ratings = [4.5, 0, -1, 0.1, 5];
      await traces.saveTrace({ traceId });
      for (const [index, rating] of ratings.entries()) {
        await traces.saveFeedback({ traceId, rating, createdAt: future - index });
      }
      expect((await traces.listFeedback(traceId)).map(({ rating }) => rating)).toEqual(ratings);
    });

    it("round-trips prompts through the registry", async () => {
      const registry = new PromptRegistry(db);
      const prompt = new PromptTemplate({
        template: "Hello {name}", variables: ["name"], description: "Test prompt",
        tags: ["test"], metadata: { source: "test" }
      });
      const saved = await registry.save("test-prompt", prompt, { version: "1.0.0" });
      const loaded = await registry.load("test-prompt");
      expect(loaded).toEqual(saved);
      expect(loaded.format({ name: "Ada" })).toBe("Hello Ada");
      expect(await db.findMany({ model: "langfn_prompts" })).toEqual([
        expect.objectContaining({ id: "test-prompt:1.0.0", createdAt: expect.any(Number), updatedAt: expect.any(Number) })
      ]);
    });

    it("stores and updates cache entries with and without a namespace", async () => {
      const namespaceWithMaxLength = "🧪".repeat(255);
      for (const namespace of [undefined, namespaceWithMaxLength]) {
        const now = () => future / 1000;
        const cache = new ResponseCache(db, { namespace, now, ttl: 60, keyPrefix: "🧪".repeat(190) });
        await cache.set("hello", "test-model", "test-provider", { answer: "old" });
        await cache.set("hello", "test-model", "test-provider", { answer: "new" });
        expect(await cache.get("hello", "test-model", "test-provider")).toEqual({ answer: "new" });
      }
      expect(await db.findMany({ model: "langfn_cache" })).toEqual(expect.arrayContaining(
        [null, namespaceWithMaxLength].map((namespace) => expect.objectContaining({
          key: expect.any(String), value: { answer: "new" }, namespace, createdAt: future / 1000,
          expiresAt: future / 1000 + 60
        }))
      ));
    });

    it.runIf(dialect === "postgres")("accepts concurrent first writes to the same namespaced cache key", async () => {
      await Promise.all(Array.from({ length: cacheWriters }, () => connection.execute("SELECT 1")));
      const cache = new ResponseCache(db, { namespace: "test-cache" });
      for (let key = 0; key < 8; key++) {
        const prompt = `test-prompt-${key}`;
        const results = await Promise.allSettled(Array.from({ length: cacheWriters }, (_, writer) =>
          cache.set(prompt, "test-model", "test-provider", { writer })
        ));
        expect(results.filter((result) => result.status === "rejected")).toEqual([]);
        expect(await cache.get(prompt, "test-model", "test-provider")).toEqual({ writer: expect.any(Number) });
      }
      expect(await db.count({ model: "langfn_cache" })).toBe(8);
    });

    it("round-trips document embeddings through the reference vector store", async () => {
      const vector = [1, 0];
      const document = { content: "Test document", metadata: { kind: "test" } };
      const store = new DbVectorStore(db, {
        embedQuery: async () => vector,
        embedDocuments: async (texts) => texts.map(() => vector)
      }, { namespace: "test-documents" });
      await store.addDocuments([document]);
      expect(await store.search("hello", { filter: document.metadata })).toEqual([{ ...document, score: 1 }]);
      expect(await db.findMany({ model: "langfn_documents" })).toEqual([
        expect.objectContaining({ ...document, id: expect.any(String), embedding: vector,
          namespace: "test-documents", createdAt: expect.any(Number) })
      ]);
    });
  });
}

it("propagates a non-unique cache write error without retrying", async () => {
  const db = memoryAdapter({ debug: false });
  const error = Object.assign(new Error("test foreign key violation"), { code: "23503" });
  const upsert = vi.spyOn(db, "upsert").mockRejectedValue(error);
  const cache = new ResponseCache(db, { namespace: "test-cache" });
  await expect(cache.set("hello", "test-model", "test-provider", { answer: "new" })).rejects.toBe(error);
  expect(upsert).toHaveBeenCalledTimes(1);
});

it("rejects nonfinite feedback ratings before writing to an adapter", async () => {
  const db = memoryAdapter({ debug: false });
  const traces = new TraceStorage(db, { feedbackIds: true });
  const traceId = "test-trace";
  await traces.saveTrace({ traceId });
  const create = vi.spyOn(db, "create");
  const upsert = vi.spyOn(db, "upsert");
  for (const rating of [NaN, Infinity, -Infinity]) {
    for (const clientKey of [undefined, "test-client"]) {
      await expect(traces.saveFeedback({ traceId, rating, clientKey })).rejects.toThrow(ValidationError);
    }
  }
  expect(create).not.toHaveBeenCalled();
  expect(upsert).not.toHaveBeenCalled();
});

it("keeps the legacy unkeyed feedback write free of an ID", async () => {
  const db = memoryAdapter({ debug: false });
  const create = vi.spyOn(db, "create");
  const traces = new TraceStorage(db);
  await traces.saveTrace({ traceId: "test-trace" });
  await traces.saveFeedback({ traceId: "test-trace", rating: 4, createdAt: future });
  expect(create).toHaveBeenLastCalledWith({
    model: "langfn_trace_feedback",
    data: {
      traceId: "test-trace", rating: 4, createdAt: future,
      scope: { tenantId: undefined, userId: undefined }, tenantId: undefined, userId: undefined
    }
  });
  expect(create.mock.lastCall?.[0].data).not.toHaveProperty("id");
});

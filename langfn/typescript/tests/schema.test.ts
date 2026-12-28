import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Adapter, FieldSchema } from "@superfunctions/db";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateMigrationStatements } from "../../../packages/cli/src/utils/generators.js";
import { createMigrationPlan, diffTables } from "../../../packages/cli/src/utils/schema-diff.js";
import { getSchema, observability, prompts, rag, storage } from "../src/index.js";

const { TraceStorage } = observability;
const { PromptRegistry, PromptTemplate } = prompts;
const { DbVectorStore } = rag;
const { ResponseCache } = storage;
const future = Date.UTC(2050, 0, 1);

function sqliteColumn(name: string, field: FieldSchema) {
  switch (field.type) {
    case "string": return text(name);
    case "json": return text(name, { mode: "json" });
    case "number":
    case "datetime": return integer(name);
    default: throw new Error(`No SQLite mapping for ${field.type}`);
  }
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
  const { version, schemas } = getSchema();
  const plan = createMigrationPlan("langfn", 0, version, diffTables(schemas, [], "langfn"));
  const sql = generateMigrationStatements(plan, schemas, "postgres").join("\n");
  expect(sql.match(/"(?:createdAt|updatedAt|startedAt|endedAt|expiresAt)" BIGINT/g)).toHaveLength(9);
});

describe("LangFn storage on the published SQLite schema", () => {
  let sqlite: Database.Database;
  let db: Adapter;

  beforeEach(() => {
    const { version, schemas } = getSchema();
    const changes = diffTables(schemas, [], "langfn");
    const plan = createMigrationPlan("langfn", 0, version, changes);
    sqlite = new Database(":memory:");
    sqlite.exec(generateMigrationStatements(plan, schemas, "sqlite").join("\n"));
    const schema = Object.fromEntries(schemas.map(({ modelName, fields }) => [
      modelName,
      sqliteTable(modelName, Object.fromEntries(Object.entries(fields).map(([name, field]) => [
        name, sqliteColumn(field.fieldName ?? name, field)
      ])))
    ]));
    db = drizzleAdapter({ db: drizzle(sqlite, { schema }), dialect: "sqlite", adapterSchema: schemas });
  });

  afterEach(() => sqlite?.close());

  it("preserves scoped traces and span times and enforces their identities", async () => {
    const traces = new TraceStorage(db);
    const trace = {
      id: "test-storage-id", traceId: "test-trace", tenantId: "test-tenant", userId: "test-user",
      kind: "completion", model: "test-model", provider: "test-provider", input: "hello",
      output: "world", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      cost: { input: 1, output: 2, total: 3 }, metadata: { source: "test" },
      status: "error", error: { message: "test error" }, createdAt: future
    } as const;
    await traces.saveTrace(trace);
    expect(await traces.findOne(trace.traceId, { tenantId: trace.tenantId })).toEqual(trace);
    await expect(traces.saveTrace({ ...trace, id: "other-id", tenantId: "other-tenant" }))
      .rejects.toThrow(/unique constraint.*traceId/i);

    const span = {
      traceId: trace.traceId, spanId: "test-span", parentSpanId: "test-parent", name: "test-step",
      metadata: { source: "test" }, status: "error", startedAt: future, endedAt: future + 1,
      error: { message: "test error" }
    } as const;
    await traces.saveSpan(span);
    expect(await db.findMany({ model: "langfn_trace_spans" })).toEqual([span]);
    await expect(traces.saveSpan(span)).rejects.toThrow(/unique constraint.*spanId/i);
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
    const ids = sqlite.prepare("SELECT id FROM langfn_trace_feedback").pluck().all();
    expect(ids.every((id) => typeof id === "string" && id.startsWith("feedback_"))).toBe(true);
    expect(new Set(ids).size).toBe(3);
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
    for (const namespace of [undefined, "test-namespace"]) {
      const now = () => future / 1000;
      const cache = new ResponseCache(db, { namespace, now, ttl: 60 });
      await cache.set("hello", "test-model", "test-provider", { answer: "old" });
      await cache.set("hello", "test-model", "test-provider", { answer: "new" });
      expect(await cache.get("hello", "test-model", "test-provider")).toEqual({ answer: "new" });
    }
    expect(await db.findMany({ model: "langfn_cache" })).toEqual(expect.arrayContaining(
      [null, "test-namespace"].map((namespace) => expect.objectContaining({
        key: expect.any(String), value: { answer: "new" }, namespace, createdAt: future / 1000,
        expiresAt: future / 1000 + 60
      }))
    ));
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

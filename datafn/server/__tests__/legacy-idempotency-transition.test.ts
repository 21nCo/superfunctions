/**
 * DATA-168: the legacy receipt transition. Receipts a 0.2.x worker wrote
 * (fixed namespace "datafn", raw clientId, no tenant or actor) are carried
 * across the upgrade only when this namespace's change log ties them to the
 * retried mutation; any other legacy receipt is a non-retryable CONFLICT.
 */
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { KV_RESOURCE_NAME, kvId, toEpochMs } from "@datafn/core";
import { createDatafnServer } from "../src/server.js";
import { DbIdempotencyStore } from "../src/execution/idempotency-db.js";
import { idempotencyRecordId } from "../src/execution/idempotency.js";
import { ensureInternalTable } from "../src/execution/internal-tables.js";
import { createTableStatements, kv } from "./drizzle-sqlite/fixture.js";

type Ctx = { ns: string; actor?: string };

const schema: any = {
  resources: [
    {
      name: "notes",
      version: 1,
      fields: [
        { name: "title", type: "string", required: true },
        { name: "due", type: "date", required: false },
      ],
    },
  ],
};

const UNATTRIBUTABLE = "legacy-receipt-unattributable";
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";
const tenantA = { "x-ns": "tenant:a", "x-actor": "alice" };
const tenantB = { "x-ns": "tenant:b", "x-actor": "bob" };
const CLIENT = "device-1";

const notesTable = sqliteTable("notes", {
  id: text("id").primaryKey(),
  __ns: text("__ns").notNull(),
  title: text("title").notNull(),
});

const adapters: Record<string, () => Promise<Adapter>> = {
  memory: async () => {
    const db = memoryAdapter();
    await db.initialize?.();
    return db;
  },
  sqlite: async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, __ns TEXT NOT NULL, title TEXT NOT NULL);");
    for (const statement of createTableStatements([kv])) sqlite.exec(statement);
    return drizzleAdapter({ db: drizzle(sqlite, { schema: { notes: notesTable, kv } }), dialect: "sqlite", debug: false });
  },
};

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe.each(Object.keys(adapters))("legacy receipt transition (%s adapter)", (adapterName) => {
  async function harness(until?: string) {
    const db = await adapters[adapterName]!();
    const start = async (transitionUntil: string | undefined) => {
      const server = await createDatafnServer<Ctx>({
        schema,
        database: db,
        allowUnknownResources: true,
        context: (request: Request) => ({
          ns: request.headers.get("x-ns") ?? "tenant:a",
          actor: request.headers.get("x-actor") ?? undefined,
        }),
        authorize: () => true,
        namespaceProvider: { getNamespace: (ctx) => ctx.ns, getActorId: (ctx) => ctx.actor },
        ...(transitionUntil ? { idempotency: { legacyTransition: { until: transitionUntil } } } : {}),
      });
      closers.push(() => server.close());
      const call = async (path: string, body: unknown, headers: Record<string, string> = tenantA) => {
        const res = await server.router.handle(
          new Request(`http://localhost/datafn/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          }),
        );
        return { status: res.status, body: (await res.json()) as any };
      };
      return { server, call };
    };
    const main = await start(until);
    const titleOf = async (id: string, ns = "tenant:a") => {
      const rows = (await db.findMany({
        model: "notes",
        where: [{ field: "id", operator: "eq", value: id }, { field: "__ns", operator: "eq", value: ns }],
      } as any)) as any[];
      return rows[0]?.title as string | undefined;
    };
    const receipts = async () => (await db.internal.findMany("__datafn_idempotency", [])) as any[];
    /**
     * Rewrite the scoped receipt of (ns, actor, client, mutation) as the
     * 0.2.6 row: fixed namespace "datafn", raw ids, no revision target.
     */
    const makeLegacy = async (ns: string, actor: string, mutationId: string, clientId = CLIENT) => {
      const id = idempotencyRecordId(ns, actor, clientId, mutationId);
      const row = (await db.internal.findOne("__datafn_idempotency", [{ field: "id", op: "eq", value: id }])) as any;
      expect(row).toBeTruthy();
      const { rev: _rev, revTarget: _target, ...legacyResult } = JSON.parse(row.result);
      await db.internal.delete("__datafn_idempotency", [{ field: "id", op: "eq", value: id }]);
      await writeLegacyRow(mutationId, clientId, legacyResult, row.created_at);
    };
    const writeLegacyRow = async (mutationId: string, clientId: string, result: unknown, createdAt = new Date().toISOString()) => {
      // A 0.2.x database has both tables.
      await ensureInternalTable(db, "__datafn_idempotency");
      await ensureInternalTable(db, "__datafn_changes");
      await db.internal.create("__datafn_idempotency", {
        id: `datafn:${clientId}:${mutationId}`,
        namespace: "datafn",
        client_id: clientId,
        mutation_id: mutationId,
        result: JSON.stringify(result),
        created_at: createdAt,
      });
    };
    return { db, start, ...main, titleOf, receipts, makeLegacy, writeLegacyRow };
  }

  const mutation = (operation: string, id: string, title: string, mutationId: string) => ({
    resource: "notes", version: 1, operation, id, clientId: CLIENT, mutationId, record: { title },
  });
  const push = (...mutations: unknown[]) => ({ clientId: CLIENT, mutations });

  /** M = merge "B" over "A", acknowledged by a 0.2.x worker (receipt kept legacy-shaped). */
  async function lostAck(h: Awaited<ReturnType<typeof harness>>) {
    expect((await h.call("mutation", mutation("insert", "n-1", "A", "m-0"))).body.result.ok).toBe(true);
    expect((await h.call("mutation", mutation("merge", "n-1", "B", "m-1"))).body.result.ok).toBe(true);
    await h.makeLegacy("tenant:a", "alice", "m-1");
    // The 0.2.x worker's receipt for m-0 is not under test; drop it.
    await h.db.internal.delete("__datafn_idempotency", [
      { field: "id", op: "eq", value: idempotencyRecordId("tenant:a", "alice", CLIENT, "m-0") },
    ]);
  }

  it("1. a lost-ack retry is not applied again and leaves one scoped receipt", async () => {
    for (const path of ["mutation", "push"] as const) {
      const h = await harness(FAR_FUTURE);
      await lostAck(h);
      // Another worker's later write to a different record must not matter.
      await h.call("mutation", mutation("merge", "n-1", "C", "m-2"));
      await h.call("mutation", mutation("merge", "n-1", "D", "m-3"));
      const retry = path === "mutation"
        ? await h.call("mutation", mutation("merge", "n-1", "B", "m-1"))
        : await h.call("push", push(mutation("merge", "n-1", "B", "m-1")));
      if (path === "mutation") {
        expect(retry.body.result).toMatchObject({ ok: true, deduped: true, affectedIds: ["n-1"] });
      } else {
        expect(retry.body.result.applied).toEqual(["m-1"]);
        expect(retry.body.result.errors ?? []).toEqual([]);
      }
      // Not applied again (2. below covers the later edit explicitly).
      expect(await h.titleOf("n-1")).toBe("D");
      const scoped = (await h.receipts()).filter(
        (row) => row.id === idempotencyRecordId("tenant:a", "alice", CLIENT, "m-1"),
      );
      expect(scoped).toHaveLength(1);
      expect(scoped[0].client_id ?? null).toBeNull();
      expect(scoped[0].namespace).toBe("tenant:a");
    }
  });

  it("2. a later conflicting edit stays in place, on push and on /mutation", async () => {
    for (const path of ["mutation", "push"] as const) {
      const h = await harness(FAR_FUTURE);
      await lostAck(h);
      expect((await h.call("mutation", mutation("merge", "n-1", "EDIT", "m-e"))).body.result.ok).toBe(true);
      if (path === "mutation") {
        const retry = await h.call("mutation", mutation("merge", "n-1", "B", "m-1"));
        expect(retry.body.result).toMatchObject({ ok: true, deduped: true });
      } else {
        const retry = await h.call("push", push(mutation("merge", "n-1", "B", "m-1")));
        expect(retry.body.result.applied).toEqual(["m-1"]);
      }
      expect(await h.titleOf("n-1")).toBe("EDIT");
      // A second retry is answered from the scoped receipt, still not applied.
      const again = await h.call("mutation", mutation("merge", "n-1", "B", "m-1"));
      expect(again.body.result).toMatchObject({ ok: true, deduped: true });
      expect(await h.titleOf("n-1")).toBe("EDIT");
    }
  });

  it.each(["mutation", "push"] as const)("matches a legacy partial KV merge on /%s", async (path) => {
    const h = await harness(FAR_FUTURE);
    const id = kvId("preferences");
    const merge = {
      resource: KV_RESOURCE_NAME, version: 1, operation: "merge", id,
      clientId: CLIENT, mutationId: "kv-merge-legacy-prefs",
      record: { value: { font: { size: 16, family: "serif" } } },
    };
    // The 0.2.x writer logs the complete post-merge value, including theme.
    expect((await h.call("mutation", {
      ...merge, mutationId: "kv-set-initial-prefs", record: { value: { theme: "dark" } },
    })).body.result.ok).toBe(true);
    expect((await h.call("mutation", merge)).body.result.ok).toBe(true);
    await h.makeLegacy("tenant:a", "alice", merge.mutationId);
    const later = { theme: "dark", font: { size: 20, family: "serif" } };
    expect((await h.call("mutation", {
      ...merge, mutationId: "kv-set-later-prefs", record: { value: later },
    })).body.result.ok).toBe(true);

    const resend = (value: unknown) => {
      const mutation = { ...merge, record: { value } };
      return h.call(path, path === "push" ? push(mutation) : mutation);
    };
    // A nested value is replaced whole. Matching just its size is insufficient.
    const different = await resend({ font: { size: 16 } });
    if (path === "mutation") {
      expect(different.status).toBe(409);
      expect(different.body.error.code).toBe("CONFLICT");
    } else {
      expect(different.body.result.applied).toEqual([]);
      expect(different.body.result.errors[0]).toMatchObject({ code: "CONFLICT", retryable: false });
    }
    expect(JSON.stringify(different.body)).toContain(UNATTRIBUTABLE);
    const scopedId = idempotencyRecordId("tenant:a", "alice", CLIENT, merge.mutationId);
    expect((await h.receipts()).some((row) => row.id === scopedId)).toBe(false);

    const retry = await resend({ font: { family: "serif", size: 16 } });
    if (path === "mutation") {
      expect(retry.body.result).toMatchObject({ ok: true, deduped: true, affectedIds: [id] });
    } else {
      expect(retry.body.result.applied).toEqual([merge.mutationId]);
      expect(retry.body.result.errors ?? []).toEqual([]);
    }
    expect((await h.receipts()).some((row) => row.id === scopedId)).toBe(true);
    const query = await h.call("query", { resource: KV_RESOURCE_NAME, version: 1, select: ["value"] });
    expect(query.body.result.data).toEqual([{ value: later }]);
  });

  function nestedValue(leaf: number): unknown {
    let value: unknown = leaf;
    for (let depth = 0; depth < 2_000; depth += 1) value = { child: value };
    return value;
  }

  it.each([
    { name: "matches signed zero after JSON serialization", logged: () => 0, resent: () => -0, matches: true },
    { name: "rejects unequal deeply nested values", logged: () => nestedValue(16), resent: () => nestedValue(20), matches: false },
  ])("$name in a legacy KV merge", async ({ logged, resent, matches }) => {
    const h = await harness(FAR_FUTURE);
    const id = kvId("legacy-prefs");
    const mutationId = "kv-merge-legacy-prefs";
    const createdAt = new Date().toISOString();
    await h.writeLegacyRow(mutationId, CLIENT, { ok: true, affectedIds: [id] }, createdAt);
    await h.db.internal.create("__datafn_changes", {
      id: "change-legacy-prefs", namespace: "tenant:a", server_seq: 1, resource: KV_RESOURCE_NAME,
      record_id: id, op: "merge", created_at: createdAt,
      record: JSON.stringify({ id, value: { theme: "dark", font: logged() } }),
    });
    const store = new DbIdempotencyStore(h.db, "datafn", undefined, false, undefined, {
      untilMs: Date.parse(FAR_FUTURE), now: Date.now,
    }).scoped({ namespace: "tenant:a", actorId: "alice" });
    const result = await store.get(CLIENT, mutationId, {
      resource: KV_RESOURCE_NAME, id, operation: "merge", record: { value: { font: resent() } },
    });
    if (matches) {
      expect(result).toMatchObject({ ok: true, affectedIds: [id] });
    } else {
      expect(result).toMatchObject({ ok: false, errors: [{ code: "CONFLICT", retryable: false }] });
      expect(result?.errors[0]?.message).toContain(UNATTRIBUTABLE);
    }
    const scopedId = idempotencyRecordId("tenant:a", "alice", CLIENT, mutationId);
    expect((await h.receipts()).some((row) => row.id === scopedId)).toBe(matches);
  });

  it("3. evidence only in another namespace is rejected and writes nothing", async () => {
    for (const path of ["mutation", "push"] as const) {
      const h = await harness(FAR_FUTURE);
      // The original apply happened in tenant B.
      await h.call("mutation", mutation("insert", "n-b", "B-DATA", "m-0"), tenantB);
      await h.call("mutation", mutation("merge", "n-b", "B-MERGED", "m-1"), tenantB);
      await h.makeLegacy("tenant:b", "bob", "m-1");
      await h.db.internal.delete("__datafn_idempotency", [
        { field: "id", op: "eq", value: idempotencyRecordId("tenant:b", "bob", CLIENT, "m-0") },
      ]);
      const before = (await h.receipts()).map((row) => row.id).sort();

      // Tenant A retries the same clientId and mutationId against the same record id.
      const retry = path === "mutation"
        ? await h.call("mutation", mutation("merge", "n-b", "A-ATTEMPT", "m-1"), tenantA)
        : await h.call("push", push(mutation("merge", "n-b", "A-ATTEMPT", "m-1")), tenantA);
      if (path === "mutation") {
        expect(retry.status).toBe(409);
        expect(retry.body.error).toMatchObject({ code: "CONFLICT" });
      } else {
        expect(retry.body.result.applied ?? []).toEqual([]);
        expect(retry.body.result.errors[0]).toMatchObject({ code: "CONFLICT", retryable: false });
      }
      expect(JSON.stringify(retry.body)).toContain(UNATTRIBUTABLE);
      expect(JSON.stringify(retry.body)).not.toContain("B-MERGED");
      expect(JSON.stringify(retry.body)).not.toContain("B-DATA");
      expect(await h.titleOf("n-b", "tenant:a")).toBeUndefined();
      expect(await h.titleOf("n-b", "tenant:b")).toBe("B-MERGED");
      expect((await h.receipts()).map((row) => row.id).sort()).toEqual(before);
    }
  });

  it("3b. evidence in two namespaces is ambiguous and rejected", async () => {
    const h = await harness(FAR_FUTURE);
    await h.call("mutation", mutation("insert", "shared", "A1", "m-a"), tenantA);
    await h.call("mutation", mutation("merge", "shared", "A2", "m-1"), tenantA);
    // Tenant B changed a record with the same id at about the same time.
    await h.db.internal.create("__datafn_changes", {
      id: "change:tenant:b:1:notes:shared", namespace: "tenant:b", server_seq: 1, resource: "notes",
      record_id: "shared", op: "merge", record: JSON.stringify({ id: "shared", title: "B1" }), created_at: new Date().toISOString(),
    });
    await h.makeLegacy("tenant:a", "alice", "m-1");
    const retry = await h.call("mutation", mutation("merge", "shared", "A2", "m-1"), tenantA);
    expect(retry.status).toBe(409);
    expect(JSON.stringify(retry.body)).toContain(UNATTRIBUTABLE);
    expect(await h.titleOf("shared")).toBe("A2");
  });

  it("4. a receipt with no evidence is rejected; the rest of the push is applied", async () => {
    const h = await harness(FAR_FUTURE);
    await h.writeLegacyRow("m-orphan", CLIENT, {
      ok: true, mutationId: "m-orphan", affectedIds: ["n-orphan"], errors: [], deduped: false,
    });
    const res = await h.call(
      "push",
      push(mutation("insert", "n-orphan", "ORPHAN", "m-orphan"), mutation("insert", "n-ok", "OK", "m-ok")),
    );
    expect(res.body.result.applied).toEqual(["m-ok"]);
    expect(res.body.result.errors).toHaveLength(1);
    expect(res.body.result.errors[0]).toMatchObject({ mutationId: "m-orphan", code: "CONFLICT", retryable: false });
    expect(res.body.result.errors[0].message).toContain(UNATTRIBUTABLE);
    expect(await h.titleOf("n-orphan")).toBeUndefined();
    expect(await h.titleOf("n-ok")).toBe("OK");

    // Direct path, and a receipt that does not parse or names another record.
    const direct = await h.call("mutation", mutation("insert", "n-orphan", "ORPHAN", "m-orphan"));
    expect(direct.status).toBe(409);
    expect(JSON.stringify(direct.body)).toContain(UNATTRIBUTABLE);
    await h.writeLegacyRow("m-other", CLIENT, { ok: true, mutationId: "m-other", affectedIds: ["n-else"], errors: [], deduped: false });
    const other = await h.call("mutation", mutation("insert", "n-ok2", "X", "m-other"));
    expect(JSON.stringify(other.body)).toContain(UNATTRIBUTABLE);
    expect(await h.titleOf("n-ok2")).toBeUndefined();
  });

  it("4c. a legacy receipt that stored a failure is rejected, never re-applied", async () => {
    const h = await harness(FAR_FUTURE);
    await h.writeLegacyRow("m-f", CLIENT, {
      ok: false, mutationId: "m-f", affectedIds: [], deduped: false,
      errors: [{ code: "INTERNAL", message: "x", path: "$", retryable: true }],
    });
    const res = await h.call("mutation", mutation("insert", "n-f", "F", "m-f"));
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain(UNATTRIBUTABLE);
    expect(await h.titleOf("n-f")).toBeUndefined();
  });

  it("4e. a date sent as an ISO string matches the epoch milliseconds 0.2.x logged", async () => {
    const h = await harness(FAR_FUTURE);
    const iso = "2026-12-01T10:00:00.000Z";
    await h.writeLegacyRow("m-d", CLIENT, { ok: true, mutationId: "m-d", affectedIds: ["n-d"], errors: [], deduped: false });
    await h.db.internal.create("__datafn_changes", {
      id: "change:tenant:a:1:notes:n-d", namespace: "tenant:a", server_seq: 1, resource: "notes",
      record_id: "n-d", op: "upsert", record: JSON.stringify({ id: "n-d", title: "D", due: Date.parse(iso) }), created_at: new Date().toISOString(),
    });
    const retry = await h.call("mutation", { ...mutation("insert", "n-d", "D", "m-d"), record: { title: "D", due: iso } });
    expect(retry.body.result).toMatchObject({ ok: true, deduped: true });
  });

  it("4f. a date-only value matches the epoch milliseconds the write path stored", async () => {
    const h = await harness(FAR_FUTURE);
    await h.writeLegacyRow("m-e", CLIENT, { ok: true, mutationId: "m-e", affectedIds: ["n-e"], errors: [], deduped: false });
    await h.db.internal.create("__datafn_changes", {
      id: "change:tenant:a:1:notes:n-e", namespace: "tenant:a", server_seq: 1, resource: "notes",
      record_id: "n-e", op: "upsert", record: JSON.stringify({ id: "n-e", title: "E", due: toEpochMs("2026-12-01") }), created_at: new Date().toISOString(),
    });
    const retry = await h.call("mutation", { ...mutation("insert", "n-e", "E", "m-e"), record: { title: "E", due: "2026-12-01" } });
    expect(retry.body.result).toMatchObject({ ok: true, deduped: true });
  });

  it("4g. only schema-declared date fields are converted: a string field never matches a number", async () => {
    const h = await harness(FAR_FUTURE);
    const iso = "2026-12-01T10:00:00.000Z";
    await h.writeLegacyRow("m-g", CLIENT, { ok: true, mutationId: "m-g", affectedIds: ["n-g"], errors: [], deduped: false });
    await h.db.internal.create("__datafn_changes", {
      id: "change:tenant:a:1:notes:n-g", namespace: "tenant:a", server_seq: 1, resource: "notes",
      record_id: "n-g", op: "upsert", record: JSON.stringify({ id: "n-g", title: Date.parse(iso) }), created_at: new Date().toISOString(),
    });
    const retry = await h.call("mutation", mutation("insert", "n-g", iso, "m-g"));
    expect(retry.status).toBe(409);
    expect(JSON.stringify(retry.body)).toContain("legacy-receipt-unattributable");
  });

  it("4d. an unrelated change by the same namespace, or a 0.2.x no-op insert, is not credited", async () => {
    const h = await harness(FAR_FUTURE);
    // Tenant A's 0.2.x worker acknowledged a no-op insert of n-9: receipt, no change row.
    await h.writeLegacyRow("m-noop", CLIENT, { ok: true, mutationId: "m-noop", affectedIds: ["n-9"], errors: [], deduped: false });
    // Tenant B (same ids) has an unrelated change to n-9 inside the window.
    await h.db.internal.create("__datafn_changes", {
      id: "change:tenant:b:1:notes:n-9", namespace: "tenant:b", server_seq: 1, resource: "notes",
      record_id: "n-9", op: "upsert", record: JSON.stringify({ id: "n-9", title: "OTHER" }), created_at: new Date().toISOString(),
    });
    const retry = await h.call("mutation", mutation("insert", "n-9", "B-WANTS", "m-noop"), tenantB);
    expect(retry.status).toBe(409);
    expect(JSON.stringify(retry.body)).toContain(UNATTRIBUTABLE);
    expect(await h.titleOf("n-9", "tenant:b")).toBeUndefined();
    expect((await h.receipts()).filter((r) => String(r.id).startsWith("v2:"))).toHaveLength(0);
  });

  it("4b. a namespace literally named \"datafn\" gets no special match", async () => {
    const h = await harness(FAR_FUTURE);
    await h.writeLegacyRow("m-x", CLIENT, { ok: true, mutationId: "m-x", affectedIds: ["n-x"], errors: [], deduped: false });
    const retry = await h.call("mutation", mutation("insert", "n-x", "X", "m-x"), { "x-ns": "datafn", "x-actor": "alice" });
    expect(retry.status).toBe(409);
    expect(JSON.stringify(retry.body)).toContain(UNATTRIBUTABLE);
  });

  it("5. with the transition off or expired, cases 1-4 behave as without it", async () => {
    for (const until of [undefined, "2000-01-01T00:00:00.000Z"]) {
      // 1 and 2: the documented re-apply.
      const h = await harness(until);
      await lostAck(h);
      await h.call("mutation", mutation("merge", "n-1", "EDIT", "m-e"));
      const retry = await h.call("mutation", mutation("merge", "n-1", "B", "m-1"));
      expect(retry.body.result).toMatchObject({ ok: true, deduped: false });
      expect(await h.titleOf("n-1")).toBe("B");

      // 3 and 4: legacy rows are never consulted, so the mutation is new.
      await h.writeLegacyRow("m-orphan", CLIENT, { ok: true, mutationId: "m-orphan", affectedIds: ["n-o"], errors: [], deduped: false });
      const res = await h.call("push", push(mutation("insert", "n-o", "O", "m-orphan"), mutation("insert", "n-ok", "OK", "m-ok")));
      expect(res.body.result.applied).toEqual(["m-orphan", "m-ok"]);
      expect(JSON.stringify(res.body)).not.toContain(UNATTRIBUTABLE);
    }
  });

  it("6. the scoped receipt an attributed retry writes is matched by the 0.8.1 code path", async () => {
    const h = await harness(FAR_FUTURE);
    await lostAck(h);
    const retry = await h.call("mutation", mutation("merge", "n-1", "B", "m-1"));
    expect(retry.body.result).toMatchObject({ ok: true, deduped: true });
    // Rollback to 0.8.1: a store without the transition, same record id function.
    const rolledBack = new DbIdempotencyStore(h.db, "datafn").scoped({ namespace: "tenant:a", actorId: "alice" });
    expect(await rolledBack.get(CLIENT, "m-1")).toMatchObject({ ok: true, affectedIds: ["n-1"] });
    // And a server without the option deduplicates the second retry.
    const rolled = await h.start(undefined);
    await h.call("mutation", mutation("merge", "n-1", "EDIT", "m-e"));
    const second = await rolled.call("mutation", mutation("merge", "n-1", "B", "m-1"));
    expect(second.body.result).toMatchObject({ ok: true, deduped: true });
    expect(await h.titleOf("n-1")).toBe("EDIT");
  });

  it("rejects an invalid until at startup", async () => {
    const h = await harness();
    for (const bad of ["not-a-date", "2027-02-30", "2027-13-01T00:00:00Z"]) {
      await expect(h.start(bad)).rejects.toThrow(/legacyTransition\.until/);
    }
    await expect(h.start("0099-12-31")).resolves.toBeTruthy();
  });
});

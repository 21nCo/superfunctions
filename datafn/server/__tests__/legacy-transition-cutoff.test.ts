import { describe, expect, it, onTestFinished } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { Adapter } from "@superfunctions/db";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { KV_RESOURCE_NAME, kvId } from "@datafn/core";
import { createDatafnServer } from "../src/server.js";
import { idempotencyRecordId } from "../src/execution/idempotency.js";
import { mutationRoutes } from "./helpers/mutation-routes.js";

const cutoff = Date.parse("2027-01-15T00:00:00Z");
const receiptReason = "legacy-receipt-cutoff";
const id = kvId("test-preferences");

async function connect(adapter: "memory" | "postgres"): Promise<Adapter> {
  if (adapter === "memory") return memoryAdapter();
  const postgres = new PGlite();
  onTestFinished(() => postgres.close());
  await postgres.exec("CREATE TABLE kv (__ns text NOT NULL, id text NOT NULL, value jsonb, PRIMARY KEY (__ns, id))");
  const kv = pgTable("kv", { __ns: text().notNull(), id: text().notNull(), value: jsonb() },
    (table) => [primaryKey({ columns: [table.__ns, table.id] })]);
  return drizzleAdapter({ db: drizzle(postgres, { schema: { kv } }), dialect: "postgres" });
}

describe.each(["memory", "postgres"] as const)("legacy cutoff (%s)", (adapter) => {
  it.each(["mutation", "push", "other-namespace"] as const)(
    "refuses a retained legacy receipt on %s",
    async (path) => {
      const db = await connect(adapter);
      let now = cutoff - 1;
      let namespace = "tenant:a";
      await db.initialize?.();
      const server = await createDatafnServer({
        schema: { resources: [] },
        database: db,
        authorize: () => true,
        namespaceProvider: { getNamespace: () => namespace, getActorId: () => `${namespace}:actor` },
        getServerTime: () => now,
        idempotency: { legacyTransition: { until: new Date(cutoff).toISOString() } },
      });
      const routes = mutationRoutes(server);
      const clientId = "test-client";
      const mutationId = "test-original-mutation";
      const original = { clientId, mutationId, resource: KV_RESOURCE_NAME, version: 1, operation: "merge", id, record: { value: "original" } };
      const read = async () => (await routes.send("query", {
        resource: KV_RESOURCE_NAME, version: 1, filters: { id }, select: ["id", "value"],
      })).body.result.data;
      try {
        expect((await routes.send("mutation", original)).body.result.ok).toBe(true);
        const scopedReceipt = idempotencyRecordId(namespace, `${namespace}:actor`, clientId, mutationId);
        expect(await db.internal.delete("__datafn_idempotency", [{ field: "id", op: "eq", value: scopedReceipt }])).toBe(1);
        await db.internal.create("__datafn_idempotency", {
          id: `datafn:${clientId}:${mutationId}`,
          namespace: "datafn",
          client_id: clientId,
          mutation_id: mutationId,
          result: JSON.stringify({ ok: true, mutationId, affectedIds: [id], errors: [], deduped: false }),
          created_at: new Date(now).toISOString(),
        });
        const edit = { ...original, mutationId: "test-later-edit", record: { value: "later-edit" } };
        expect((await routes.send("mutation", edit)).body.result.ok).toBe(true);
        now = cutoff;

        if (path === "other-namespace") namespace = "tenant:b";
        const before = await db.internal.findMany("__datafn_idempotency", []);
        const changesForRow = () => db.internal.findMany("__datafn_changes", [{ field: "record_id", op: "eq", value: id }]);
        const changesBeforeRetry = await changesForRow();
        if (path === "push") {
          const fresh = { ...original, mutationId: "test-fresh-mutation", id: kvId("test-fresh") };
          const { body } = await routes.send("push", { clientId, mutations: [original, fresh] });
          expect(body.result.applied).toEqual([fresh.mutationId]);
          expect(body.result.errors).toEqual([expect.objectContaining({
            mutationId, code: "CONFLICT", message: expect.stringContaining(receiptReason), retryable: false,
          })]);
        } else {
          const { status, body } = await routes.send("mutation", original);
          expect(status).toBe(409);
          expect(body).toMatchObject({ ok: false, error: { code: "CONFLICT", message: expect.stringContaining(receiptReason) } });
          expect(body.result).toBeUndefined();
          expect(JSON.stringify(body)).not.toContain(id);
          expect(JSON.stringify(body)).not.toContain("later-edit");
        }
        const after = await db.internal.findMany("__datafn_idempotency", []);
        expect(await changesForRow()).toEqual(changesBeforeRetry);
        const scopedRetry = idempotencyRecordId(namespace, `${namespace}:actor`, clientId, mutationId);
        expect(after.find((row) => row.id === scopedRetry)).toBeUndefined();
        expect(after.find((row) => row.mutation_id === mutationId)).toEqual(before.find((row) => row.mutation_id === mutationId));
        if (path === "other-namespace") expect(await read()).toEqual([]);
        namespace = "tenant:a";
        expect(await read()).toEqual([{ id, value: "later-edit" }]);
      } finally {
        await server.close();
      }
    },
  );

  // Runs on PGlite only: it intercepts the change-log read on the database handle.
  it.skipIf(adapter === "memory")("refuses a retry when the cutoff passes while its attribution evidence is read", async () => {
    const db = await connect(adapter);
    let now = cutoff - 1;
    await db.initialize?.();
    const server = await createDatafnServer({
      schema: { resources: [] },
      database: db,
      authorize: () => true,
      namespaceProvider: { getNamespace: () => "tenant:a", getActorId: () => "tenant:a:actor" },
      getServerTime: () => now,
      idempotency: { legacyTransition: { until: new Date(cutoff).toISOString() } },
    });
    const routes = mutationRoutes(server);
    const clientId = "test-client";
    const mutationId = "test-original-mutation";
    const original = { clientId, mutationId, resource: KV_RESOURCE_NAME, version: 1, operation: "merge", id, record: { value: "original" } };
    try {
      expect((await routes.send("mutation", original)).body.result.ok).toBe(true);
      const scopedReceipt = idempotencyRecordId("tenant:a", "tenant:a:actor", clientId, mutationId);
      expect(await db.internal.delete("__datafn_idempotency", [{ field: "id", op: "eq", value: scopedReceipt }])).toBe(1);
      await db.internal.create("__datafn_idempotency", {
        id: `datafn:${clientId}:${mutationId}`, namespace: "datafn", client_id: clientId, mutation_id: mutationId,
        result: JSON.stringify({ ok: true, mutationId, affectedIds: [id], errors: [], deduped: false }),
        created_at: String((await db.internal.findMany("__datafn_changes", [{ field: "record_id", op: "eq", value: id }]))[0].created_at),
      });
      // Before the cutoff the change log attributes this retry. Here the cutoff arrives with the evidence.
      const findMany = db.internal.findMany.bind(db.internal);
      db.internal.findMany = (async (table: string, ...rest: unknown[]) => {
        const rows = await (findMany as (...args: unknown[]) => Promise<unknown>)(table, ...rest);
        if (table === "__datafn_changes") now = cutoff + 1_000;
        return rows;
      }) as typeof db.internal.findMany;

      const { status, body } = await routes.send("mutation", original);

      expect(status).toBe(409);
      expect(body).toMatchObject({ ok: false, error: { code: "CONFLICT", message: expect.stringContaining(receiptReason) } });
      const scopedRetry = idempotencyRecordId("tenant:a", "tenant:a:actor", clientId, mutationId);
      expect((await db.internal.findMany("__datafn_idempotency", [])).find((row) => row.id === scopedRetry)).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

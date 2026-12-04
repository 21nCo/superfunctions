import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureCommitEventTables,
  getDatafnCommitEventsConfig,
  runCommitEventTransaction,
  takeCommitEventFence,
  withCommitEvents,
} from "../src/execution/commit-events.js";
import {
  attachmentCleanupPlugin,
  commitEvents,
  interceptTransactionReads,
  serveCleanup,
} from "./helpers/commit-events-fixture.js";

const url = process.env.DATAFN_TEST_POSTGRES_URL;
if (!url && process.env.DATAFN_TEST_POSTGRES_REQUIRED === "1") {
  throw new Error("DATAFN_TEST_POSTGRES_REQUIRED is set but DATAFN_TEST_POSTGRES_URL is not");
}

describe.skipIf(!url)("commit events with concurrent PostgreSQL writers", { timeout: 60_000 }, () => {
  const dbSchema = `data110_${process.pid}_${Date.now()}`;
  const namespace = "datafn";
  const model = "attachment";
  const currentRows = (id: string) => db.findMany({ model, where: [{ field: "id", operator: "eq", value: id }], namespace });
  let writer: pg.Pool;
  let reader: Kysely<Record<string, never>>;
  let db: ReturnType<typeof kyselyAdapter>;
  let createdSchema = false;

  beforeAll(async () => {
    writer = new pg.Pool({ connectionString: url, max: 1, statement_timeout: 5_000 });
    await writer.query(`CREATE SCHEMA "${dbSchema}"`);
    createdSchema = true;
    await writer.query(`CREATE TABLE "${dbSchema}".attachment (
      id text primary key, "__ns" text, "objectId" text, "noteId" text
    )`);
    reader = new Kysely({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: url, max: 1, options: `-c search_path=${dbSchema}`, statement_timeout: 5_000 }),
      }),
    });
    db = kyselyAdapter({ db: reader, dialect: "postgres", schema: { attachment: "attachment" } });
  });

  afterAll(async () => {
    try {
      if (createdSchema) await writer.query(`DROP SCHEMA "${dbSchema}" CASCADE`);
    } finally {
      await Promise.all([reader?.destroy(), writer?.end()]);
    }
  });

  it.each(["payload", "predicate"])("cannot commit an event from a stale %s after the capture read", async (changed) => {
    const id = `attachment:${changed}`;
    const plugin = attachmentCleanupPlugin();
    const config = getDatafnCommitEventsConfig([plugin]);
    let observed = false;
    // This is the barrier: the deleting transaction has read the row, and
    // can only proceed after the separate SQL connection commits its update.
    const deleting = interceptTransactionReads(db, async (resource, rows) => {
      if (resource !== model || observed) return rows;
      expect(rows).toMatchObject([{ id, objectId: "before" }]);
      const result = await writer.query(
        `UPDATE "${dbSchema}".attachment SET "objectId" = $1 WHERE id = $2`, ["after", id],
      );
      expect(result.rowCount).toBe(1);
      observed = true;
      return rows;
    });
    const app = await serveCleanup(deleting, [plugin]);
    await app.attach(id, "before");
    await ensureCommitEventTables(db, namespace);
    const entries = () => commitEvents(db).then((rows) => rows.filter((row) => row.record_id === id));

    if (changed === "payload") {
      const request = app.mutation({ resource: model, operation: "delete", id });
      const refused = await app.send("mutation", request);
      expect(refused.body.result).toMatchObject({ ok: false, errors: [{ retryable: true }] });
      expect(await entries()).toEqual([]);
      expect(await currentRows(id)).toMatchObject([{ objectId: "after" }]);
      const applied = await app.send("mutation", request);
      expect(applied.body.result).toMatchObject({ ok: true, deduped: false });
      expect(await currentRows(id)).toEqual([]);
      expect(await entries()).toMatchObject([{ payload: '{"objectId":"after"}' }]);
    } else {
      const removeMatching = () => runCommitEventTransaction(deleting, true, async (tx) => {
        await takeCommitEventFence(tx, namespace);
        return withCommitEvents(tx, config, namespace, true).deleteMany({
          model, namespace, where: [
            { field: "id", operator: "eq", value: id },
            { field: "objectId", operator: "eq", value: "before" },
          ],
        });
      });
      await expect(removeMatching()).rejects.toMatchObject({ code: "DATAFN_COMMIT_EVENTS_UNAVAILABLE" });
      expect(await removeMatching()).toBe(0);
      expect(await currentRows(id)).toMatchObject([{ objectId: "after" }]);
      expect(await entries()).toEqual([]);
    }
    expect(observed).toBe(true);
  });

  it("refuses an adapter wrapper that drops the requested isolation level", async () => {
    const id = "attachment:unprotected";
    const app = await serveCleanup({ ...db, transaction: (callback) => db.transaction(callback) });
    await app.attach(id, "kept");
    const refused = await app.remove(id);
    expect(refused.body.result).toMatchObject({ ok: false, errors: [{
      message: "This database adapter cannot guarantee the deleted row image required for commit events",
      retryable: false,
    }] });
    expect(await currentRows(id)).toMatchObject([{ objectId: "kept" }]);
    expect((await commitEvents(db)).some((row) => row.record_id === id)).toBe(false);
  });

  it("captures changes a trigger makes to another row in the same delete batch", async () => {
    const plugin = attachmentCleanupPlugin();
    const config = getDatafnCommitEventsConfig([plugin]);
    const app = await serveCleanup(db, [plugin]);
    const ids = ["attachment:trigger-a", "attachment:trigger-b"];
    for (const id of ids) await app.attach(id, "before");
    await writer.query(`
      CREATE FUNCTION "${dbSchema}".update_survivor() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "${dbSchema}".attachment SET "objectId" = 'after'
        WHERE id IN ('attachment:trigger-a', 'attachment:trigger-b');
        RETURN NULL;
      END
      $$;
      CREATE TRIGGER update_survivor AFTER DELETE ON "${dbSchema}".attachment
      FOR EACH ROW WHEN (OLD.id IN ('attachment:trigger-a', 'attachment:trigger-b'))
      EXECUTE FUNCTION "${dbSchema}".update_survivor()
    `);
    const removed = await runCommitEventTransaction(db, true, async (tx) => {
      await takeCommitEventFence(tx, namespace);
      return withCommitEvents(tx, config, namespace, true).deleteMany({
        model, namespace, where: [{ field: "id", operator: "in", value: ids }],
      });
    });
    expect(removed).toBe(2);
    const entries = (await commitEvents(db)).filter((row) => ids.includes(String(row.record_id)));
    expect(entries.map((row) => row.payload).sort()).toEqual(['{"objectId":"after"}', '{"objectId":"before"}']);
  });
});

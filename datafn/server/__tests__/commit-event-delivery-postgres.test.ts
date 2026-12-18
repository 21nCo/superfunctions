/**
 * Commit-event delivery under truly concurrent PostgreSQL sessions, against
 * a server named by DATAFN_TEST_POSTGRES_URL (skipped otherwise), in a
 * disposable schema. PGlite has one session, so claim contention, the
 * resolver's fence wait, stale leases and a real trigger run only here.
 */
import pg from "pg";
import { Kysely, PostgresDialect } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMIT_EVENT_OUTBOX_TABLE, commitEventNamespaceKey, COMMIT_EVENT_FENCE_TABLE } from "../src/execution/commit-events.js";
import { drainCommitEvents, type DrainCommitEventsOptions } from "../src/execution/commit-event-delivery.js";
import { commitEvents, serveCleanup, TEST_SECRET } from "./helpers/commit-events-fixture.js";
import { postgresUrl as url } from "./helpers/postgres.js";

describe.skipIf(!url)("commit event delivery with concurrent PostgreSQL sessions", { timeout: 60_000 }, () => {
  const dbSchema = `data109_${process.pid}_${Date.now()}`;
  const namespace = "datafn";
  const pools: pg.Pool[] = [];
  const instances: Kysely<Record<string, never>>[] = [];
  let admin: pg.Pool;
  let observer: pg.Pool;
  let createdSchema = false;

  const connect = (max = 2) => {
    const pool = new pg.Pool({ connectionString: url, max, options: `-c search_path=${dbSchema}`, statement_timeout: 10_000 });
    pools.push(pool);
    const instance = new Kysely<Record<string, never>>({ dialect: new PostgresDialect({ pool }) });
    instances.push(instance);
    return kyselyAdapter({ db: instance, dialect: "postgres", schema: { attachment: "attachment" } });
  };

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url, max: 2, options: `-c search_path=${dbSchema}` });
    await admin.query(`CREATE SCHEMA "${dbSchema}"`);
    createdSchema = true;
    await admin.query(`CREATE TABLE "${dbSchema}".attachment (id text primary key, "__ns" text, "objectId" text, "noteId" text)`);
    observer = new pg.Pool({ connectionString: url, max: 1 });
  });

  afterAll(async () => {
    try {
      if (createdSchema) await admin.query(`DROP SCHEMA "${dbSchema}" CASCADE`);
    } finally {
      await Promise.all(instances.map((instance) => instance.destroy()));
      await Promise.all([admin?.end(), observer?.end()]);
    }
  });

  // The drain clock is frozen so lease and retry checks can advance it by
  // hand. capture() sets it just past the events it wrote, so a slow setup or
  // capture never leaves the clock behind their due times.
  let time = Date.now() + 1_000;
  const clock = () => time;

  /** An idempotent sink: it applies each key once and records every call. */
  function sink() {
    const applied = new Map<string, unknown>();
    const calls: string[] = [];
    return { applied, calls };
  }

  function options(target: ReturnType<typeof sink>, overrides: Partial<DrainCommitEventsOptions> = {}): DrainCommitEventsOptions {
    return {
      secret: TEST_SECRET,
      now: clock,
      leaseMs: 60_000,
      retry: { baseMs: 1_000, maxMs: 1_000 },
      async resolve(event, { db }) {
        const objectId = (event.payload as { objectId: string }).objectId;
        const references = await db.findMany({ model: "attachment", where: [{ field: "objectId", operator: "eq", value: objectId }], namespace });
        return references.length > 0 ? { action: "skip" } : { action: "cleanup", payload: { objectId } };
      },
      async deliver(event, ctx) {
        target.calls.push(ctx.idempotencyKey);
        if (!target.applied.has(ctx.idempotencyKey)) target.applied.set(ctx.idempotencyKey, event.decision);
      },
      ...overrides,
    };
  }

  async function capture(prefix: string, count: number) {
    const app = await serveCleanup(connect());
    for (let n = 0; n < count; n++) {
      await app.attach(`${prefix}:${n}`, `${prefix}-object-${n}`);
      expect((await app.remove(`${prefix}:${n}`)).body.result.ok).toBe(true);
    }
    time = Date.now() + 1_000;
    return app;
  }

  async function waitUntilBlocked() {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await observer.query(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (waiting.rows[0].waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("The drain never waited on the fence");
  }

  it("delivers each event once across two drainers on separate connections", async () => {
    await capture("pair", 6);
    const target = sink();
    const [a, b] = await Promise.all([
      drainCommitEvents(connect(), options(target)),
      drainCommitEvents(connect(), options(target)),
    ]);
    expect(a.delivered + b.delivered).toBe(6);
    expect(target.calls).toHaveLength(6);
    expect(new Set(target.calls).size).toBe(6);
    expect((await commitEvents(connect())).filter((row) => String(row.record_id).startsWith("pair:"))).toEqual([]);
  });

  it("waits for a write holding the namespace fence and skips the object it reattached", async () => {
    const app = await capture("fence", 1);
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      const fenced = await client.query(`UPDATE "${dbSchema}"."${COMMIT_EVENT_FENCE_TABLE}" SET token = 'test-token' WHERE id = $1`, [commitEventNamespaceKey(namespace)]);
      expect(fenced.rowCount).toBe(1);
      await client.query(`INSERT INTO "${dbSchema}".attachment (id, "__ns", "objectId") VALUES ('fence:again', $1, 'fence-object-0')`, [namespace]);
      const target = sink();
      const draining = drainCommitEvents(connect(), options(target));
      await waitUntilBlocked();
      await client.query("COMMIT");
      expect(await draining).toMatchObject({ claimed: 1, skipped: 1, delivered: 0 });
      expect(target.calls).toEqual([]);
    } finally {
      client.release();
    }
    expect(app).toBeDefined();
  });

  it("fences a drainer whose lease expired: the next claimant delivers and the stale one cannot acknowledge", async () => {
    await capture("stale", 1);
    const target = sink();
    let releaseStale!: () => void;
    const staleWaiting = new Promise<void>((resolve) => { releaseStale = resolve; });
    let staleEntered!: () => void;
    const entered = new Promise<void>((resolve) => { staleEntered = resolve; });
    const stale = drainCommitEvents(connect(), options(target, {
      async deliver(event, ctx) {
        target.calls.push(ctx.idempotencyKey);
        staleEntered();
        await staleWaiting;
        if (!target.applied.has(ctx.idempotencyKey)) target.applied.set(ctx.idempotencyKey, event.decision);
      },
    }));
    await entered;
    time += 60_000;
    const fresh = await drainCommitEvents(connect(), options(target));
    releaseStale();
    expect(fresh).toMatchObject({ claimed: 1, delivered: 1 });
    expect(await stale).toMatchObject({ claimed: 1, delivered: 0, lost: 1 });
    expect(new Set(target.calls).size).toBe(1);
    expect(target.applied.size).toBe(1);
  });

  it("rolls back a claim a database trigger rewrote, then delivers the original event", async () => {
    await capture("trigger", 1);
    const table = `"${dbSchema}"."${COMMIT_EVENT_OUTBOX_TABLE}"`;
    await admin.query(`CREATE TABLE "${dbSchema}".rewrite_once (fired boolean)`);
    await admin.query(`CREATE FUNCTION "${dbSchema}".rewrite_claim() RETURNS trigger AS $$
      BEGIN
        IF NEW.generation <> OLD.generation AND NOT EXISTS (SELECT 1 FROM "${dbSchema}".rewrite_once) THEN
          INSERT INTO "${dbSchema}".rewrite_once VALUES (true);
          NEW.payload := '{"objectId":"victim-object"}';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await admin.query(`CREATE TRIGGER rewrite_claim BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION "${dbSchema}".rewrite_claim()`);
    try {
      const target = sink();
      const db = connect();
      expect(await drainCommitEvents(db, options(target))).toMatchObject({ claimed: 0, retried: 1, delivered: 0 });
      const [row] = (await commitEvents(db)).filter((r) => String(r.record_id).startsWith("trigger:"));
      expect(row).toMatchObject({ state: "queued", generation: 0, payload: '{"objectId":"trigger-object-0"}' });
      // The trigger's insert rolled back with the claim, so it fires again once, and again rolls back.
      time += 1_000;
      expect(await drainCommitEvents(db, options(target))).toMatchObject({ retried: 1, delivered: 0 });
      await admin.query(`INSERT INTO "${dbSchema}".rewrite_once VALUES (true)`);
      time += 1_000;
      expect(await drainCommitEvents(db, options(target))).toMatchObject({ delivered: 1 });
      expect([...target.applied.values()]).toEqual([{ objectId: "trigger-object-0" }]);
    } finally {
      await admin.query(`DROP TRIGGER rewrite_claim ON ${table}`);
    }
  });
});

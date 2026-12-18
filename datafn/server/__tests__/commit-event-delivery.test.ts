import { PGlite } from "@electric-sql/pglite";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { wrapWithRowLevelNamespace, type Adapter } from "@superfunctions/db";
import { drizzle } from "drizzle-orm/pglite";
import { pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  COMMIT_EVENT_OUTBOX_TABLE,
  commitEventNamespaceKey,
  datafnCommitEventsPlugin,
  getDatafnCommitEventsConfig,
} from "../src/execution/commit-events.js";
import {
  createCommitEventDrainer,
  drainCommitEvents,
  type DatafnAuthorizedCommitEvent,
  type DatafnCommitEvent,
  type DatafnCommitEventDecision,
  type DrainCommitEventsOptions,
} from "../src/execution/commit-event-delivery.js";
import { sealCommitEvent, sealCommitEventDecision, commitEventSealKeys } from "../src/execution/commit-event-seal.js";
import { attachmentCleanupPlugin, commitEvents, serveCleanup, TEST_SECRET, EVENT_TYPE } from "./helpers/commit-events-fixture.js";

const NAMESPACE = "datafn";
const OTHER_SECRET = "test-other-commit-event-secret-000000000000";

async function makeMemory(): Promise<Adapter> {
  return memoryAdapter();
}

async function makePglite(): Promise<Adapter> {
  const client = new PGlite();
  onTestFinished(() => client.close());
  await client.exec('CREATE TABLE attachment (id text primary key, __ns text, "objectId" text, "noteId" text)');
  await client.exec("CREATE TABLE note (id text primary key, __ns text, title text)");
  const attachment = pgTable("attachment", { id: text().primaryKey(), __ns: text(), objectId: text(), noteId: text() });
  const note = pgTable("note", { id: text().primaryKey(), __ns: text(), title: text() });
  return drizzleAdapter({ db: drizzle(client, { schema: { attachment, note } }), dialect: "postgres" });
}

const variants: Array<[string, () => Promise<Adapter>]> = [["memory", makeMemory], ["pglite", makePglite]];

/** A clock the drains share, ahead of capture's own clock so captured events are due. */
function testClock() {
  let time = Date.now() + 1_000;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

interface Sink {
  deliveries: Array<{ event: DatafnAuthorizedCommitEvent; key: string }>;
  failNext: number;
}

/**
 * The application side: skip while an attachment in the event's namespace
 * still references the object, otherwise authorize its cleanup.
 */
function cleanupOptions(
  clock: ReturnType<typeof testClock>,
  sink: Sink,
  overrides: Partial<DrainCommitEventsOptions> = {},
): DrainCommitEventsOptions {
  return {
    secret: TEST_SECRET,
    now: clock.now,
    retry: { baseMs: 1_000, maxMs: 1_000 },
    leaseMs: 60_000,
    async resolve(event: DatafnCommitEvent, { db }): Promise<DatafnCommitEventDecision> {
      const objectId = (event.payload as { objectId: string }).objectId;
      const references = await db.findMany({
        model: "attachment",
        where: [{ field: "objectId", operator: "eq", value: objectId }],
        namespace: event.namespace,
      });
      if (references.length > 0) return { action: "skip" };
      return { action: "cleanup", payload: { objectId } };
    },
    async deliver(event, ctx) {
      if (sink.failNext > 0) {
        sink.failNext -= 1;
        throw new Error("Test sink unavailable");
      }
      sink.deliveries.push({ event, key: ctx.idempotencyKey });
    },
    ...overrides,
  };
}

async function captureOne(db: Adapter, id: string, objectId: string) {
  const app = await serveCleanup(db);
  await app.attach(id, objectId);
  expect((await app.remove(id)).body.result.ok).toBe(true);
  const events = (await commitEvents(db)).filter((row) => row.record_id === id);
  expect(events).toHaveLength(1);
  return { app, event: events[0] };
}

const outboxRow = async (db: Adapter, id: string) =>
  db.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: id }]);

const objectIds = (sink: Sink) => sink.deliveries.map(({ event }) => (event.payload as { objectId: string }).objectId);

describe.each(variants)("commit event delivery (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it("delivers a committed delete once under its event id, then acknowledges it", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:a", "object-a");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };

    const first = await drainCommitEvents(db, cleanupOptions(clock, sink));
    expect(first).toMatchObject({ claimed: 1, delivered: 1, rejected: 0 });
    expect(sink.deliveries).toEqual([{
      key: event.id,
      event: expect.objectContaining({
        id: event.id,
        namespace: NAMESPACE,
        type: EVENT_TYPE,
        resource: "attachment",
        recordId: "attachment:a",
        payload: { objectId: "object-a" },
        decision: { objectId: "object-a" },
        attempts: 1,
        generation: 1,
      }),
    }]);
    expect(await commitEvents(db)).toEqual([]);
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ claimed: 0, delivered: 0 });
  });

  it("keeps a surviving or reattached reference: the event is dropped without calling the sink", async () => {
    const db = await makeDb();
    const { app } = await captureOne(db, "attachment:gone", "object-shared");
    // A reference attached after the delete committed, before the drain.
    await app.attach("attachment:again", "object-shared");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ claimed: 1, skipped: 1, delivered: 0 });
    expect(sink.deliveries).toEqual([]);
    expect(await commitEvents(db)).toEqual([]);
  });

  it("defers an event and resolves it again when it is due", async () => {
    const db = await makeDb();
    await captureOne(db, "attachment:defer", "object-defer");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    let calls = 0;
    const options = cleanupOptions(clock, sink);
    const resolve = options.resolve;
    options.resolve = async (event, ctx) => (++calls === 1 ? { action: "defer", delayMs: 5_000 } : resolve(event, ctx));
    expect(await drainCommitEvents(db, options)).toMatchObject({ deferred: 1 });
    expect(await drainCommitEvents(db, options)).toMatchObject({ claimed: 0 });
    clock.advance(5_000);
    expect(await drainCommitEvents(db, options)).toMatchObject({ delivered: 1 });
    expect(objectIds(sink)).toEqual(["object-defer"]);
  });

  it("retries a transient sink failure with the same event, decision and key, without re-resolving", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:retry", "object-retry");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 1 };
    let resolves = 0;
    const options = cleanupOptions(clock, sink);
    const resolve = options.resolve;
    options.resolve = async (e, ctx) => {
      resolves += 1;
      return resolve(e, ctx);
    };
    expect(await drainCommitEvents(db, options)).toMatchObject({ retried: 1, delivered: 0 });
    expect(await outboxRow(db, event.id)).toMatchObject({ state: "authorized", last_error: expect.stringContaining("Test sink unavailable") });
    clock.advance(1_000);
    expect(await drainCommitEvents(db, options)).toMatchObject({ delivered: 1 });
    expect(resolves).toBe(1);
    expect(sink.deliveries).toEqual([{ key: event.id, event: expect.objectContaining({ decision: { objectId: "object-retry" }, attempts: 2 }) }]);
  });

  it("replays the same verified event and decision under the same key after a lost acknowledgement", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:ack", "object-ack");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    let losing = true;
    const lossy = new Proxy(db, {
      get(target, key) {
        if (key !== "internal") return Reflect.get(target, key, target);
        return new Proxy(target.internal, {
          get(internal, property) {
            if (property === "delete" && losing) {
              return async () => { throw new Error("Test acknowledgement lost"); };
            }
            return Reflect.get(internal, property, internal);
          },
        });
      },
    });
    expect(await drainCommitEvents(lossy, cleanupOptions(clock, sink))).toMatchObject({ delivered: 0, lost: 1 });
    losing = false;
    // Still leased: nothing to do until the lease expires.
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ claimed: 0 });
    clock.advance(60_000);
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ delivered: 1 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([event.id, event.id]);
    const [first, replay] = sink.deliveries.map(({ event: delivered }) => delivered);
    expect({ ...replay, attempts: first.attempts, generation: first.generation }).toEqual(first);
    expect(await commitEvents(db)).toEqual([]);
  });

  it("delivers each logical event once across two drainers claiming together", async () => {
    const db = await makeDb();
    const app = await serveCleanup(db);
    for (const n of [1, 2, 3]) {
      await app.attach(`attachment:c${n}`, `object-c${n}`);
      expect((await app.remove(`attachment:c${n}`)).body.result.ok).toBe(true);
    }
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    const results = await Promise.all([
      drainCommitEvents(db, cleanupOptions(clock, sink)),
      drainCommitEvents(db, cleanupOptions(clock, sink)),
    ]);
    expect(results.reduce((sum, r) => sum + r.delivered, 0)).toBe(3);
    expect(objectIds(sink).sort()).toEqual(["object-c1", "object-c2", "object-c3"]);
    expect(new Set(sink.deliveries.map(({ key }) => key)).size).toBe(3);
  });

  it("drains only the namespace asked for", async () => {
    const db = await makeDb();
    for (const tenant of ["tenant-a", "tenant-b"]) {
      const app = await serveCleanup(db, [attachmentCleanupPlugin()], { tenant });
      await app.attach(`attachment:${tenant}`, `object-${tenant}`);
      expect((await app.remove(`attachment:${tenant}`)).body.result.ok).toBe(true);
    }
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { namespace: "tenant-a" }))).toMatchObject({ delivered: 1 });
    expect(sink.deliveries.map(({ event }) => event.namespace)).toEqual(["tenant-a"]);
    expect((await commitEvents(db)).map((row) => row.namespace)).toEqual(["tenant-b"]);
  });
});

type Transition = "claim" | "authorize" | "defer" | "retry";

/** Which drain transition an outbox update is, from the columns it writes. */
function transitionOf(changes: Record<string, unknown>): Transition | "other" {
  if ("generation" in changes) return "claim";
  if ("decision_seal" in changes) return "authorize";
  if (typeof changes.last_error === "string" && changes.last_error.length > 0 && changes.state === undefined) return "retry";
  if ("next_attempt_at" in changes && changes.last_error === "") return "defer";
  return "other";
}

/**
 * `db` whose transactions apply `rewrite` to the outbox row right after the
 * drain's own update of transition `target` (once), as a trigger would, in
 * the same transaction.
 */
function rewritingAdapter(db: Adapter, target: Transition, rewrite: () => Record<string, unknown>) {
  const state = { fired: 0 };
  const wrapped = new Proxy(db, {
    get(source, key) {
      if (key !== "transaction") return Reflect.get(source, key, source);
      return (run: (tx: Adapter) => Promise<unknown>, options: unknown) =>
        (source.transaction as (...args: unknown[]) => Promise<unknown>).call(source, (trx: unknown) => {
          const tx = trx as Adapter;
          const internal = new Proxy(tx.internal, {
            get(crud, property) {
              if (property !== "update") return Reflect.get(crud, property, crud);
              return async (table: string, where: Parameters<Adapter["internal"]["update"]>[1], changes: Record<string, unknown>) => {
                const count = await crud.update(table, where, changes);
                if (table === COMMIT_EVENT_OUTBOX_TABLE && count > 0 && state.fired === 0 && transitionOf(changes) === target) {
                  state.fired += 1;
                  const id = where.find((clause) => clause.field === "id")!.value;
                  await crud.update(table, [{ field: "id", op: "eq", value: id }], rewrite());
                }
                return count;
              };
            },
          });
          return run(new Proxy(tx, { get: (t, k) => (k === "internal" ? internal : Reflect.get(t, k, t)) }));
        }, options);
    },
  });
  return { db: wrapped as Adapter, state };
}

const forgedDecision = () => ({ state: "authorized", decision: '{"objectId":"victim-object"}', decision_seal: "f".repeat(64) });
const rewrites: Array<[string, Transition, () => Record<string, unknown>]> = [
  ["payload during the claim", "claim", () => ({ payload: '{"objectId":"victim-object"}' })],
  ["state to authorized during the claim", "claim", forgedDecision],
  ["generation during the claim", "claim", () => ({ generation: 99 })],
  ["record identity during the claim", "claim", () => ({ record_id: "attachment:other", type: "other.type" })],
  ["the decision during authorization", "authorize", () => ({ decision: '{"objectId":"victim-object"}' })],
  ["the payload during authorization", "authorize", () => ({ payload: '{"objectId":"victim-object"}' })],
  ["the payload during a defer", "defer", () => ({ payload: '{"objectId":"victim-object"}' })],
  ["the state during a defer", "defer", forgedDecision],
];

describe.each(variants)("commit event transitions that the database rewrites (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it.each(rewrites)("rolls back a rewrite of %s, keeps the original event and never delivers the altered one", async (_label, target, rewrite) => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:rw", "object-original");
    const original = await outboxRow(db, event.id);
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    const { db: rewriting, state } = rewritingAdapter(db, target, rewrite);
    let deferred = false;
    const options = cleanupOptions(clock, sink);
    if (target === "defer") {
      const resolve = options.resolve;
      options.resolve = async (e, ctx) => {
        if (!deferred) {
          deferred = true;
          return { action: "defer", delayMs: 1_000 };
        }
        return resolve(e, ctx);
      };
    }

    const first = await drainCommitEvents(rewriting, options);
    expect(state.fired).toBe(1);
    expect(first.delivered).toBe(0);
    expect(first.retried).toBe(1);
    const survived = await outboxRow(db, event.id);
    // The identity, payload, seals and the decision state the event had before the rolled-back transition.
    for (const column of ["id", "namespace", "namespace_key", "type", "resource", "record_id", "payload", "created_at", "event_seal", "state", "decision", "decision_seal"]) {
      expect(survived?.[column], column).toEqual(original?.[column]);
    }

    // Twice more: the rewrite fired once, and neither drain acts on altered values.
    clock.advance(1_000);
    await drainCommitEvents(rewriting, options);
    clock.advance(1_000);
    await drainCommitEvents(rewriting, options);
    expect(objectIds(sink)).toEqual(["object-original"]);
    expect(sink.deliveries[0].event).toMatchObject({ recordId: "attachment:rw", type: EVENT_TYPE, decision: { objectId: "object-original" } });
    expect(await commitEvents(db)).toEqual([]);
  });

  it("rolls back a rewrite of the retry record and delivers the original after the lease", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:rw-retry", "object-original");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 1 };
    const { db: rewriting, state } = rewritingAdapter(db, "retry", () => ({ decision: '{"objectId":"victim-object"}' }));
    expect(await drainCommitEvents(rewriting, cleanupOptions(clock, sink))).toMatchObject({ stalled: 1, delivered: 0 });
    expect(state.fired).toBe(1);
    expect(await outboxRow(db, event.id)).toMatchObject({ state: "authorized", decision: '{"objectId":"object-original"}' });
    clock.advance(60_000);
    await drainCommitEvents(rewriting, cleanupOptions(clock, sink));
    await drainCommitEvents(rewriting, cleanupOptions(clock, sink));
    expect(objectIds(sink)).toEqual(["object-original"]);
    expect(sink.deliveries[0].event.decision).toEqual({ objectId: "object-original" });
  });
});

describe.each(variants)("commit events changed outside DataFn (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  async function authorizedButUndelivered(db: Adapter, id: string) {
    const { event } = await captureOne(db, id, "object-original");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 1 };
    await drainCommitEvents(db, cleanupOptions(clock, sink));
    expect(await outboxRow(db, event.id)).toMatchObject({ state: "authorized" });
    clock.advance(60_000);
    return { event, clock, sink };
  }

  const isolates = async (db: Adapter, eventId: string, clock: ReturnType<typeof testClock>, sink: Sink, was: string) => {
    let resolves = 0;
    const options = cleanupOptions(clock, sink);
    const resolve = options.resolve;
    options.resolve = async (e, ctx) => {
      resolves += 1;
      return resolve(e, ctx);
    };
    expect(await drainCommitEvents(db, options)).toMatchObject({ rejected: 1, claimed: 0, delivered: 0 });
    clock.advance(MAX_DAY);
    expect(await drainCommitEvents(db, options)).toMatchObject({ rejected: 0, claimed: 0, delivered: 0 });
    expect(sink.deliveries).toEqual([]);
    expect(resolves).toBe(0);
    expect(await outboxRow(db, eventId)).toMatchObject({ state: "rejected", last_error: expect.stringContaining(`was ${was}`) });
  };
  const MAX_DAY = 24 * 60 * 60 * 1000;

  it("isolates a queued event rewritten to authorized", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:forge", "object-original");
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], forgedDecision());
    await isolates(db, String(event.id), testClock(), { deliveries: [], failNext: 0 }, "authorized");
  });

  it("isolates a queued event whose payload was rewritten, beside one that verifies", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:payload", "object-original");
    const { event: healthy } = await captureOne(db, "attachment:payload-healthy", "object-healthy");
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], { payload: '{"objectId":"victim-object"}' });
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ rejected: 1, delivered: 1 });
    clock.advance(MAX_DAY);
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ rejected: 0, claimed: 0 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([healthy.id]);
    expect(await outboxRow(db, event.id)).toMatchObject({ state: "rejected", last_error: expect.stringContaining("was queued") });
  });

  it("isolates an unverifiable oldest row on its own, so the valid event behind it is delivered next", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:head", "object-head");
    const { event: behind } = await captureOne(db, "attachment:behind", "object-behind");
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], {
      payload: '{"objectId":"victim-object"}',
      next_attempt_at: "2000-01-01T00:00:00.000Z",
    });
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { limit: 1 }))).toMatchObject({ rejected: 1, delivered: 0 });
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { limit: 1 }))).toMatchObject({ delivered: 1 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([behind.id]);
  });

  it.each([
    // String(error) prefixes "Error: " (7 units), so the emoji spans units 999 and 1000: the 1000-unit cut.
    ["a supplementary character at the length cut", `${"x".repeat(992)}\u{1F600}tail`],
    ["an embedded NUL", "before\u0000after"],
  ])("records a retry whose error text has %s", async (_label, message) => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:long-error", "object-long-error");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    // The long case puts the emoji's high surrogate exactly at index 999.
    if (!message.includes("\u0000")) expect(String(new Error(message)).charCodeAt(999)).toBe(0xd83d);
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { deliver: async () => { throw new Error(message); } })))
      .toMatchObject({ retried: 1, stalled: 0 });
    const row = await outboxRow(db, event.id);
    expect(String(row?.last_error)).not.toMatch(/\p{Surrogate}|\u0000/u);
    expect(row?.last_error).toBe(message.includes("\u0000") ? "Error: before\uFFFDafter" : `Error: ${"x".repeat(992)}\u{1F600}`);
  });

  it("isolates an authorized event whose decision was rewritten", async () => {
    const db = await makeDb();
    const { event, clock, sink } = await authorizedButUndelivered(db, "attachment:decision");
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], { decision: '{"objectId":"victim-object"}' });
    await isolates(db, String(event.id), clock, sink, "authorized");
  });

  it("isolates an authorized decision moved onto another event with its seal", async () => {
    const db = await makeDb();
    const { event, clock, sink } = await authorizedButUndelivered(db, "attachment:sealed");
    const { event: other } = await captureOne(db, "attachment:queued", "object-queued");
    const authorized = await outboxRow(db, event.id);
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: other.id }], {
      state: "authorized",
      decision: authorized!.decision,
      decision_seal: authorized!.decision_seal,
    });
    const options = cleanupOptions(clock, sink);
    const result = await drainCommitEvents(db, options);
    expect(result).toMatchObject({ rejected: 1, delivered: 1 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([event.id]);
    expect(await outboxRow(db, other.id)).toMatchObject({ state: "rejected" });
  });

  it("verifies events sealed with a rotated-out secret and refuses events sealed with an unknown one", async () => {
    const db = await makeDb();
    const { event } = await captureOne(db, "attachment:rotate", "object-rotate");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { secret: [OTHER_SECRET, TEST_SECRET] }))).toMatchObject({ delivered: 1 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([event.id]);

    // Beside an event sealed with the drainer's own key, one sealed with an unknown key is isolated.
    const { event: unknown } = await captureOne(db, "attachment:unknown", "object-unknown");
    const { event: known } = await captureOne(db, "attachment:known", "object-known");
    const otherKeys = commitEventSealKeys(OTHER_SECRET)!;
    const knownRow = (await outboxRow(db, known.id))!;
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: known.id }], {
      event_seal: sealCommitEvent(otherKeys, {
        id: String(knownRow.id), namespace: String(knownRow.namespace), namespaceKey: String(knownRow.namespace_key),
        type: String(knownRow.type), resource: String(knownRow.resource), recordId: String(knownRow.record_id),
        payload: String(knownRow.payload), createdAt: String(knownRow.created_at),
      }),
    });
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { secret: OTHER_SECRET }))).toMatchObject({ rejected: 1, delivered: 1 });
    expect(await outboxRow(db, unknown.id)).toMatchObject({ state: "rejected", payload: '{"objectId":"object-unknown"}' });
  });
});

describe("commit event rows that cannot be claimed or isolated normally", () => {
  it("isolates a row whose counters are missing, so it stops holding the head of the scan", async () => {
    const db = memoryAdapter();
    const { event } = await captureOne(db, "attachment:nulls", "object-nulls");
    const { event: healthy } = await captureOne(db, "attachment:healthy", "object-healthy");
    await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: event.id }], {
      generation: null,
      attempts: null,
      next_attempt_at: "2000-01-01T00:00:00.000Z",
    });
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { limit: 1 }))).toMatchObject({ rejected: 1, claimed: 0 });
    expect(await outboxRow(db, event.id)).toMatchObject({ state: "rejected", last_error: expect.stringContaining("generation") });
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink, { limit: 1 }))).toMatchObject({ delivered: 1 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([healthy.id]);
  });

  it("counts a claim another drainer won as lost and a claim the database failed as stalled", async () => {
    const db = memoryAdapter();
    await captureOne(db, "attachment:claim-a", "object-claim-a");
    await captureOne(db, "attachment:claim-b", "object-claim-b");
    let call = 0;
    const flaky = new Proxy(db, {
      get(target, key) {
        if (key !== "transaction") return Reflect.get(target, key, target);
        return async (run: (tx: Adapter) => Promise<unknown>, options: unknown) => {
          call += 1;
          if (call === 1) {
            // Another drainer raised the generation first.
            const [row] = await db.internal.findMany(COMMIT_EVENT_OUTBOX_TABLE, [], { orderBy: "next_attempt_at", limit: 1 });
            await db.internal.update(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: row.id }], { generation: 7 });
          }
          if (call === 2) throw new Error("Test connection reset");
          return (target.transaction as (...args: unknown[]) => Promise<unknown>).call(target, run, options);
        };
      },
    });
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(flaky, cleanupOptions(clock, sink))).toMatchObject({ claimed: 0, lost: 1, stalled: 1 });
  });
});

describe("commit event outbox created before seals", () => {
  it("adds the seal columns to an existing PostgreSQL outbox and isolates its unsealed rows", { timeout: 60_000 }, async () => {
    const db = await makePglite();
    const legacy = [
      "id", "namespace", "namespace_key", "type", "resource", "record_id", "payload", "state", "decision",
      "fence_token", "next_attempt_at", "last_error", "created_at", "updated_at",
    ];
    await db.rawSql!.execute(
      `CREATE TABLE "${COMMIT_EVENT_OUTBOX_TABLE}" (${legacy.map((c) => `"${c}" text${c === "id" ? " primary key" : ""}`).join(", ")}, "generation" integer, "attempts" integer)`,
    );
    await db.rawSql!.execute(
      `INSERT INTO "${COMMIT_EVENT_OUTBOX_TABLE}" (id, namespace, namespace_key, type, resource, record_id, payload, state, decision, generation, attempts, next_attempt_at, last_error) ` +
        `VALUES ('legacy-event', 'datafn', '${commitEventNamespaceKey("datafn")}', 'old.type', 'attachment', 'attachment:old', '{"objectId":"victim-object"}', 'queued', '', 0, 0, '2000-01-01T00:00:00.000Z', '')`,
    );
    const { event } = await captureOne(db, "attachment:upgraded", "object-upgraded");
    const clock = testClock();
    const sink: Sink = { deliveries: [], failNext: 0 };
    expect(await drainCommitEvents(db, cleanupOptions(clock, sink))).toMatchObject({ rejected: 1, delivered: 1 });
    expect(sink.deliveries.map(({ key }) => key)).toEqual([event.id]);
    expect(await outboxRow(db, "legacy-event")).toMatchObject({ state: "rejected" });
  });
});

describe("commit event delivery contract", () => {
  const options = (overrides: Partial<DrainCommitEventsOptions> = {}): DrainCommitEventsOptions => ({
    secret: TEST_SECRET,
    resolve: async () => ({ action: "skip" }),
    deliver: async () => {},
    ...overrides,
  });

  it("refuses at startup an adapter without transactions or capture support, before any statement", () => {
    const db = memoryAdapter();
    const untouched = (adapter: Partial<Adapter>) => ({
      ...adapter,
      internal: new Proxy({}, { get: () => () => { throw new Error("Unexpected statement"); } }),
    }) as unknown as Adapter;
    expect(() => createCommitEventDrainer(untouched({ ...db, transaction: undefined, capabilities: { ...db.capabilities, transactions: { supported: false, nested: false } } }), options()))
      .toThrow(expect.objectContaining({ code: "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS" }));
    for (const dialect of ["mysql", "sqlite"] as const) {
      const adapter = untouched({
        ...db,
        id: "kysely",
        rawSql: { dialect, query: async () => [], execute: async () => 0 } as unknown as Adapter["rawSql"],
      });
      expect(() => createCommitEventDrainer(adapter, options()), dialect)
        .toThrow(expect.objectContaining({ code: "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER" }));
    }
    const noStorage = { ...db, internal: { ...db.internal, update: undefined } } as unknown as Adapter;
    // The guide's namespace-scoped adapter keeps the capabilities the drainer checks.
    expect(() => createCommitEventDrainer(wrapWithRowLevelNamespace(db, { enabled: true, columnName: "__ns", mandatory: true }), options()))
      .not.toThrow();
    expect(() => createCommitEventDrainer(noStorage, options()))
      .toThrow(expect.objectContaining({ code: "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER" }));
  });

  it("refuses a missing or short secret without echoing it, in the plugin and the drainer", () => {
    const short = "test-short-secret";
    for (const secret of [undefined, "", short, [], [TEST_SECRET, short]]) {
      let error: unknown;
      try {
        createCommitEventDrainer(memoryAdapter(), options({ secret: secret as string }));
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: "DATAFN_COMMIT_EVENTS_INVALID" });
      expect(String((error as Error).message)).not.toContain(short);
      expect(() => datafnCommitEventsPlugin({ resources: ["attachment"], onDelete() {}, secret: secret as string }))
        .toThrow(expect.objectContaining({ code: "DATAFN_COMMIT_EVENTS_INVALID" }));
    }
  });

  it("keeps the secret off the plugin and its configuration", () => {
    const plugin = datafnCommitEventsPlugin({ resources: ["attachment"], onDelete() {}, secret: TEST_SECRET });
    const config = getDatafnCommitEventsConfig([plugin])!;
    expect(JSON.stringify(plugin)).not.toContain(TEST_SECRET);
    expect(Object.values(config)).not.toContain(TEST_SECRET);
    expect(Reflect.ownKeys(config)).toEqual(["resources", "onDelete"]);
  });

  it("validates drain options before claiming", () => {
    const db = memoryAdapter();
    for (const overrides of [{ limit: 0 }, { leaseMs: -1 }, { retry: { baseMs: Number.NaN } }, { namespace: 1 as unknown as string }]) {
      expect(() => createCommitEventDrainer(db, options(overrides))).toThrow(expect.objectContaining({ code: "DATAFN_COMMIT_EVENTS_INVALID" }));
    }
    expect(() => createCommitEventDrainer(db, { ...options(), deliver: undefined as never })).toThrow(/resolve and deliver/);
  });

  it("binds a decision seal to its event id and event seal", () => {
    const keys = commitEventSealKeys(TEST_SECRET)!;
    const seal = sealCommitEventDecision(keys, "event-1", "a".repeat(64), "{}");
    expect(sealCommitEventDecision(keys, "event-2", "a".repeat(64), "{}")).not.toBe(seal);
    expect(sealCommitEventDecision(keys, "event-1", "b".repeat(64), "{}")).not.toBe(seal);
    expect(sealCommitEventDecision(keys, "event-1", "a".repeat(64), "null")).not.toBe(seal);
  });
});

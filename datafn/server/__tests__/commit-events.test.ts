import { PGlite } from "@electric-sql/pglite";
import { getRelationJoinTableName } from "@datafn/core";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import type { Adapter } from "@superfunctions/db";
import { drizzle } from "drizzle-orm/pglite";
import { pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as serverExports from "../src/index.js";
import {
  COMMIT_EVENT_OUTBOX_TABLE,
  COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
  COMMIT_EVENTS_UNAVAILABLE_MESSAGE,
  datafnCommitEventsPlugin,
} from "../src/execution/commit-events.js";
import {
  cleanupSchema,
  commitEvents,
  interceptTransactionReads,
  serveCleanup,
  TEST_SECRET,
  type Json,
} from "./helpers/commit-events-fixture.js";

const note = { resource: "note", id: "note:parent" };
const attachment = { resource: "attachment", id: "attachment:child" };
const joinTable = "note_tags";
const joinId = "join:stored";
const schema = {
  resources: [...cleanupSchema.resources, { name: "tag", version: 1, fields: [] }],
  relations: [
    ...cleanupSchema.relations,
    { from: "note", to: "tag", type: "many-many", relation: "tags", joinTable, onDelete: { from: "detach" } },
  ],
};
const watched = (resources: string[]) => datafnCommitEventsPlugin({
  resources,
  secret: TEST_SECRET,
  async onDelete({ record, enqueueCommitEvent }) {
    await enqueueCommitEvent({ type: "test.cleanup", payload: { value: String(record.objectId ?? record.to) } });
  },
});
const rowsOf = (db: Adapter, model: string) => db.findMany({ model, where: [], namespace: "datafn" });

describe("transactional delete capture", () => {
  it.each(["attachment", joinTable])("rolls back a cascade when a watched %s has no usable id", async (model) => {
    const db = memoryAdapter();
    let hide = false;
    const adapter = interceptTransactionReads(db, async (resource, rows) =>
      hide && resource === model ? rows.map(({ id, ...row }) =>
        id === attachment.id || id === joinId ? row : { id, ...row }
      ) : rows
    );
    const app = await serveCleanup(adapter, [watched(["attachment", joinTable])], { schema });
    await app.attach("attachment:earlier", "earlier-object");
    for (const [resource, id] of [[note.resource, note.id], ["tag", "tag:target"]]) {
      expect((await app.send("mutation", app.mutation({ resource, id, operation: "insert", record: {} }))).body.result.ok).toBe(true);
    }
    await app.attach(attachment.id, "child-object", note.id);
    // Use a real stored id different from the endpoint pair.
    await db.create({ model: joinTable, data: { id: joinId, from: note.id, to: "tag:target" }, namespace: "datafn" });

    const steps = [
      { mutation: app.mutation({ resource: "attachment", id: "attachment:earlier", operation: "delete" }) },
      { mutation: app.mutation({ ...note, operation: "delete" }) },
    ];
    const request = { atomic: true, steps };
    hide = true;
    const refusal = await app.send("transact", request);
    expect(JSON.stringify(refusal.body)).toContain("without a usable id");
    expect(await rowsOf(db, "attachment")).toHaveLength(2);
    expect(await rowsOf(db, "note")).toHaveLength(1);
    expect(await rowsOf(db, joinTable)).toMatchObject([{ id: joinId }]);
    expect(await commitEvents(db)).toEqual([]);

    hide = false;
    expect((await app.send("transact", request)).body.result.ok).toBe(true);
    for (const resource of ["attachment", "note", joinTable]) expect(await rowsOf(db, resource)).toEqual([]);
    expect(await commitEvents(db)).toEqual(expect.arrayContaining([
      expect.objectContaining({ record_id: "attachment:earlier", payload: '{"value":"earlier-object"}' }),
      expect.objectContaining({ record_id: attachment.id, payload: '{"value":"child-object"}' }),
      expect.objectContaining({ record_id: joinId, payload: '{"value":"tag:target"}' }),
    ]));
    expect(await commitEvents(db)).toHaveLength(3);
  });

  it("replays a committed push without deleting a replacement row with the same id", async () => {
    const db = memoryAdapter();
    const app = await serveCleanup(db);
    await app.attach(attachment.id, "removed-object");
    const clientId = "client:push";
    const request = { clientId, mutations: [
      app.mutation({ ...attachment, operation: "delete", clientId }),
    ] };
    expect((await app.send("push", request)).body.result.ok).toBe(true);
    await app.attach(attachment.id, "replacement-object");
    expect((await app.send("push", request)).body.result.ok).toBe(true);
    expect(await rowsOf(db, "attachment")).toMatchObject([{ objectId: "replacement-object" }]);
    expect(await commitEvents(db)).toMatchObject([{ record_id: attachment.id, payload: '{"objectId":"removed-object"}' }]);
  });

  it("refuses an atomic capture before running any step when the transaction method is absent", async () => {
    const db = memoryAdapter();
    const adapter = {
      ...db,
      capabilities: { ...db.capabilities, transactions: undefined },
      transaction: undefined,
    } as unknown as Adapter;
    const app = await serveCleanup(adapter);
    await app.attach(attachment.id, "kept-object");
    const receipts = () => db.internal.findMany("__datafn_idempotency", []);
    const before = await receipts();

    const refused = await app.transact([
      { ...note, operation: "insert", record: {} },
      { ...attachment, operation: "delete" },
    ]);
    expect(refused.body.error).toMatchObject({
      code: "DFQL_UNSUPPORTED",
      message: COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE,
    });
    expect(await rowsOf(db, note.resource)).toEqual([]);
    expect(await rowsOf(db, attachment.resource)).toMatchObject([{ id: attachment.id, objectId: "kept-object" }]);
    expect(await receipts()).toEqual(before);
    expect(await commitEvents(db)).toEqual([]);
  });

  it.each(["drizzle", "kysely"])("refuses a watched MySQL delete before modifying records on %s", async (id) => {
    const db = memoryAdapter();
    const mysql: Adapter = {
      ...db, id, rawSql: {
        dialect: "mysql",
        async query() { throw new Error("Unexpected MySQL query"); },
        async execute() { throw new Error("Unexpected MySQL execute"); },
      },
    };
    const app = await serveCleanup(mysql);
    await app.attach(attachment.id, "kept-object");
    const refused = await app.remove(attachment.id);
    expect(refused.body.result).toMatchObject({ ok: false, errors: [{
      message: "This database adapter cannot guarantee the deleted row image required for commit events",
      retryable: false,
    }] });
    expect(await rowsOf(db, "attachment")).toMatchObject([{ id: attachment.id }]);
    expect(await commitEvents(db)).toEqual([]);
  });

  it("captures a committed delete through the PGlite Drizzle adapter and exports capture with delivery", { timeout: 60_000 }, async () => {
    expect(serverExports).toHaveProperty("datafnCommitEventsPlugin");
    expect(serverExports).toHaveProperty("drainCommitEvents");
    const client = new PGlite();
    const attachments = pgTable("attachment", { id: text().primaryKey(), __ns: text(), objectId: text(), noteId: text() });
    try {
      await client.exec('CREATE TABLE attachment (id text primary key, __ns text, "objectId" text, "noteId" text)');
      const db = drizzleAdapter({ db: drizzle(client, { schema: { attachment: attachments } }), dialect: "postgres" });
      const app = await serveCleanup(db);
      await app.attach(attachment.id, "pglite-object");
      expect((await app.remove(attachment.id)).body.result.ok).toBe(true);
      expect(await rowsOf(db, "attachment")).toEqual([]);
      expect(await commitEvents(db)).toMatchObject([{ record_id: attachment.id, payload: '{"objectId":"pglite-object"}' }]);
    } finally {
      await client.close();
    }
  });
});

const polymorphicRelations = [
  { from: "photo", to: ["tag", "label"], type: "many-many", relation: "marks", inverse: "photos" },
  { from: "clip", to: ["tag", "label"], type: "many-many", relation: "marks", inverse: "clips" },
  { from: ["photo", "clip"], to: "tag", type: "many-many", relation: "shared", inverse: "sources" },
] as const;

it("captures a watched cascade by the stored join identity and endpoint discriminators", async () => {
  const db = memoryAdapter();
  const join = {
    ...polymorphicRelations[2],
    to: ["tag", "label"],
    onDelete: { from: "detach" },
  };
  const table = getRelationJoinTableName(join);
  const photo = { resource: "photo", id: "image-1" };
  const app = await serveCleanup(db, [watched([table])], {
    schema: {
      resources: ["photo", "clip", "tag", "label"].map((name) => ({ name, version: 1, fields: [] })),
      relations: [join],
    },
  });
  expect((await app.send("mutation", app.mutation({ ...photo, operation: "insert", record: {} }))).body.result.ok).toBe(true);
  await db.create({
    model: table, namespace: "datafn",
    data: { id: joinId, from: photo.id, to: "mark-1", fromResource: "photo", toResource: "tag" },
  });

  expect((await app.remove(photo.id, photo.resource)).body.result.ok).toBe(true);
  expect(await rowsOf(db, photo.resource)).toEqual([]);
  expect(await rowsOf(db, table)).toEqual([]);
  expect(await commitEvents(db)).toMatchObject([{ record_id: joinId, payload: '{"value":"mark-1"}' }]);
});

const routes = ["mutation", "transact", "push"] as const;
const unrelateCases = routes.flatMap((route) => [
  { route, storage: "no transactions" },
  { route, storage: "unavailable outbox" },
]);
describe("watched unrelate routing", () => {
  it.each(unrelateCases)("$route scopes capture to the resolved join with $storage", async ({ route, storage }) => {
    const db = memoryAdapter();
    const nontransactional = storage === "no transactions";
    const adapter = nontransactional ? { ...db, transaction: undefined, capabilities: {
      ...db.capabilities,
      transactions: { supported: false, nested: false },
    } } as unknown as Adapter : {
      ...db,
      internal: {
        ...db.internal,
        async ensureTable(table: string, columns: Parameters<Adapter["internal"]["ensureTable"]>[1]) {
          if (table === COMMIT_EVENT_OUTBOX_TABLE) throw new Error("Test outbox unavailable");
          return db.internal.ensureTable(table, columns);
        },
      },
    };
    const [watchedTable, unwatchedTable, sharedTable] = polymorphicRelations.map((relation) => getRelationJoinTableName(relation));
    const app = await serveCleanup(adapter, [watched([watchedTable, sharedTable])], {
      schema: {
        resources: ["photo", "clip", "tag", "label"].map((name) => ({ name, version: 1, fields: [] })),
        relations: polymorphicRelations,
      },
    });
    for (const [table, from, to] of [
      [watchedTable, "photo", "tag"],
      [unwatchedTable, "clip", "tag"],
      [unwatchedTable, "clip", "label"],
    ]) {
      await db.create({
        model: table, namespace: "datafn",
        data: { id: `join:${from}:${to}`, from: `${from}:1`, to: `${to}:1`, toResource: to },
      });
    }
    const send = async (resource: string, relations: Json) => {
      const fields = { resource, id: `${resource}:1`, operation: "unrelate", relations };
      if (route === "mutation") {
        const { body } = await app.send(route, app.mutation(fields));
        return body.result ?? { ok: false, errors: [body.error] };
      }
      if (route === "push") return (await app.push([fields])).body.result;
      return (await app.transact([fields], false)).body.result.results[0];
    };

    const refused = await send("tag", { clips: "clip:1", photos: "photo:1" });
    expect(refused.errors).toMatchObject([nontransactional
      ? { code: "DFQL_UNSUPPORTED", message: COMMIT_EVENTS_REQUIRE_TRANSACTIONS_MESSAGE, retryable: false }
      : { message: COMMIT_EVENTS_UNAVAILABLE_MESSAGE, retryable: true },
    ]);
    expect(await rowsOf(db, unwatchedTable)).toHaveLength(2);
    expect(await rowsOf(db, watchedTable)).toHaveLength(1);
    expect((await send("clip", { marks: "label:1" })).ok).toBe(true);
    expect((await send("tag", { clips: "clip:1" })).ok).toBe(true);
    expect(await rowsOf(db, unwatchedTable)).toEqual([]);

    // Unknown concrete source: the normal validation refusal still applies.
    const invalid = await send("tag", { sources: "other:1" });
    expect(invalid.errors[0].code).toBe("DFQL_INVALID");
  });
});

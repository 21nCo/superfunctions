import { kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter, DeleteManyParams } from "@superfunctions/db";
import type { DatafnSchema } from "@datafn/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatafnPublicLinksPlugin, createDatafnServer, type DatafnServer } from "../src/index.js";
import { READ_CHUNK } from "../src/execution/revisions.js";
import { mixedSelfReferenceCycle } from "./drizzle-sqlite/fixture.js";
import { createPostgresKysely, postgresUrl } from "./helpers/postgres.js";

const alice = "user:alice";
const bob = "user:bob";
const noteSchema: DatafnSchema = {
  resources: [{
    name: "note", version: 1, idPrefix: "note",
    fields: [{ name: "title", type: "string", required: false }],
    capabilities: ["timestamps", "audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private", supportsScopeGrants: true } }],
  }],
};
const cycle = mixedSelfReferenceCycle("NO ACTION");

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function post(server: DatafnServer, path: string, namespace: string, body: unknown) {
  const response = await server.router.handle(new Request(`http://localhost/datafn/${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-namespace": namespace },
    body: JSON.stringify(body),
  }), {});
  return response.json();
}

const noteInsert = (id: string) => ({ version: 1, operation: "insert", resource: "note", id, record: { title: id } });

describe.skipIf(!postgresUrl)("DATA-128 namespace erase fencing on PostgreSQL", { timeout: 60_000 }, () => {
  const schemaName = `data128_${process.pid}_${Date.now()}`;
  const connections: Array<ReturnType<typeof createPostgresKysely>> = [];
  const servers: DatafnServer[] = [];
  let admin: Adapter;

  const connect = (url?: string) => {
    const kysely = createPostgresKysely(url, 4);
    connections.push(kysely);
    return kyselyAdapter({ db: kysely, dialect: "postgres", schema: { note: "note", step: "step" } });
  };

  beforeEach(async () => {
    admin = connect(postgresUrl);
    await admin.rawSql!.execute(`CREATE SCHEMA "${schemaName}"`);
  });

  afterEach(async () => {
    try {
      await Promise.all(servers.splice(0).map((server) => server.close()));
      await admin?.rawSql?.execute(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await Promise.all(connections.splice(0).map((connection) => connection.destroy()));
    }
  });

  function database() {
    const url = new URL(postgresUrl!);
    url.searchParams.set("options", `-c search_path=${schemaName}`);
    return connect(url.toString());
  }

  async function serve(schema: DatafnSchema, db: Adapter) {
    const server = await createDatafnServer({
      schema, database: db,
      allowUnknownResources: true,
      publicLinks: createDatafnPublicLinksPlugin({
        authenticateOwner: (request) => request.headers.get("x-namespace"),
        getOwnerNamespace: (actorId) => `user:${actorId}`,
        getOwnerActorId: (namespace) => namespace.slice("user:".length),
      }),
      context: (request) => ({ namespace: request.headers.get("x-namespace") ?? alice }),
      authorize: () => true,
      namespaceProvider: { getNamespace: (ctx) => ctx.namespace, getActorId: (ctx) => ctx.namespace.slice("user:".length) },
    });
    servers.push(server);
    return server;
  }

  function pauseDelete(base: Adapter, match: (params: DeleteManyParams) => boolean, afterCommit = false) {
    const reached = gate();
    const resume = gate();
    let paused = false;
    const pause = async () => { reached.release(); await resume.wait; };
    const db: Adapter = {
      ...base,
      async transaction(work, options) {
        let matched = false;
        const result = await base.transaction((tx) => work({
          ...tx,
          async deleteMany(params) {
            if (!paused && match(params)) {
              paused = true;
              matched = true;
              if (!afterCommit) await pause();
            }
            return tx.deleteMany(params);
          },
        }), options);
        if (matched && afterCommit) await pause();
        return result;
      },
    };
    return { db, reached: reached.wait, resume: resume.release };
  }

  async function notes() {
    const db = database();
    await db.rawSql!.execute(`CREATE TABLE note (id text, "__ns" text, title text,
      "createdAt" bigint, "updatedAt" bigint, "createdBy" text, "updatedBy" text, PRIMARY KEY ("__ns", id))`);
    return db;
  }

  it("refuses mutations, pushes, KV, shares, public links and transacts during the deletion step", async () => {
    const base = await notes();
    const barrier = pauseDelete(base, (params) => params.model === "note");
    const eraser = await serve(noteSchema, barrier.db);
    const writer = await serve(noteSchema, database());
    expect(await post(writer, "mutation", alice, noteInsert("note:before"))).toMatchObject({ ok: true, result: { ok: true } });
    expect(await post(writer, "mutation", bob, noteInsert("note:bob"))).toMatchObject({ ok: true, result: { ok: true } });

    const erasing = eraser.eraseNamespace(alice);
    try {
      await Promise.race([barrier.reached, erasing]);
      const conflict = { code: "CONFLICT", message: expect.stringContaining("namespace is being erased") };
      const writers = [
        ["mutation", noteInsert("note:late")],
        ["mutation", { ...noteInsert("kv:late"), resource: "kv", record: { value: "test-value" } }],
        ["mutation", { ...noteInsert("note:before"), operation: "share", shareWith: { principalId: bob, level: "viewer" } }],
        ["public-links", { resource: "note", recordId: "note:before" }],
        ["transact", { steps: [{ mutation: noteInsert("note:transact") }] }],
      ] as const;
      for (const [route, body] of writers) {
        expect(await post(writer, route, alice, body)).toMatchObject({ ok: false, error: conflict });
      }
      const push = await post(writer, "push", alice, {
        clientId: "test-client", mutations: [{ ...noteInsert("note:push"), clientId: "test-client", mutationId: "test-mutation" }],
      });
      expect(push.result.errors).toEqual([expect.objectContaining(conflict)]);
    } finally {
      barrier.resume();
      await erasing.catch(() => undefined);
    }
    expect(await erasing).toMatchObject({ deleted: { note: 1 }, tombstones: 1 });
    expect(await base.rawSql!.query('SELECT id, "__ns" FROM note')).toEqual([{ id: "note:bob", __ns: bob }]);
    expect(await base.rawSql!.query('SELECT record_id, op FROM __datafn_changes WHERE namespace = ?', [alice]))
      .toEqual([{ record_id: "note:before", op: "delete" }]);
  });

  it("supersedes an overlapping erase without reporting a committed delete twice", async () => {
    const base = await notes();
    const barrier = pauseDelete(base, (params) => params.model === "note", true);
    const eraser = await serve(noteSchema, barrier.db);
    const replacement = await serve(noteSchema, database());
    for (const namespace of [alice, bob]) {
      expect(await post(replacement, "mutation", namespace, noteInsert("note:before"))).toMatchObject({ result: { ok: true } });
    }

    const first = eraser.eraseNamespace(alice);
    try {
      await Promise.race([barrier.reached, first]);
      const second = await replacement.eraseNamespace(alice);
      expect(second.deleted.note ?? 0).toBe(0);
    } finally {
      barrier.resume();
      await first.catch(() => undefined);
    }
    await expect(first).rejects.toMatchObject({ code: "DATAFN_NAMESPACE_ERASE_SUPERSEDED" });
    expect(await base.rawSql!.query('SELECT "__ns" FROM note')).toEqual([{ __ns: bob }]);
    expect(await base.rawSql!.query('SELECT record_id, op FROM __datafn_changes WHERE namespace = ?', [alice]))
      .toEqual([{ record_id: "note:before", op: "delete" }]);
  });

  it("scopes a bulk deletion of a unique cycle to the fenced namespace", async () => {
    const base = database();
    const size = READ_CHUNK + 1;
    await base.rawSql!.execute(cycle.table);
    await base.rawSql!.execute(cycle.seed(alice, size));
    const barrier = pauseDelete(base, (params) => params.model === "step" && params.where.length === 1);
    const eraser = await serve(cycle.schema, barrier.db);
    const writer = await serve(cycle.schema, database());

    const erasing = eraser.eraseNamespace(alice);
    try {
      await Promise.race([barrier.reached, erasing]);
      const id = "step:bob";
      const insert = { version: 1, resource: "step", operation: "insert", id, record: { prevId: id, backupId: id } };
      expect(await post(writer, "mutation", alice, insert)).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      expect(await post(writer, "mutation", bob, insert)).toMatchObject({ ok: true, result: { ok: true } });
    } finally {
      barrier.resume();
      await erasing.catch(() => undefined);
    }
    expect(await erasing).toMatchObject({ deleted: { step: size }, tombstones: size });
    expect(await base.rawSql!.query('SELECT id, "__ns" FROM step')).toEqual([{ id: "step:bob", __ns: bob }]);
  });
});

import { createMemoryIndexedDirectoryStore, kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter, DeleteManyParams, IndexedDirectoryStoreAdapter } from "@superfunctions/db";
import type { DatafnSchema } from "@datafn/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatafnPublicLinksPlugin, createDatafnServer, type DatafnServer } from "../src/index.js";
import { READ_CHUNK } from "../src/execution/revisions.js";
import type { SearchProvider } from "../src/search-provider.js";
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

  const connect = (url?: string, poolSize = 4) => {
    const kysely = createPostgresKysely(url, poolSize);
    connections.push(kysely);
    return kyselyAdapter({
      db: kysely, dialect: "postgres", schema: { note: "note", step: "step", publicLink: "publicLink" },
    });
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

  function database(maxConnections = 4) {
    const url = new URL(postgresUrl!);
    url.searchParams.set("options", `-c search_path=${schemaName}`);
    return connect(url.toString(), maxConnections);
  }

  async function serve(
    schema: DatafnSchema,
    db: Adapter,
    options: { directory?: IndexedDirectoryStoreAdapter; searchProvider?: SearchProvider } = {},
  ) {
    const server = await createDatafnServer({
      schema, database: db,
      allowUnknownResources: true,
      searchProvider: options.searchProvider,
      publicLinks: createDatafnPublicLinksPlugin({
        directory: options.directory,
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

  async function notes(maxConnections?: number) {
    const db = database(maxConnections);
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

  it("refuses a write that observed an older generation before opening its transaction", async () => {
    const base = await notes();
    const eraser = await serve(noteSchema, base);
    const db = database();
    const reached = gate();
    const resume = gate();
    const writer = await serve(noteSchema, {
      ...db,
      async transaction(work, options) {
        reached.release();
        await resume.wait;
        return db.transaction(work, options);
      },
    });

    const writing = post(writer, "mutation", alice, noteInsert("note:late"));
    try {
      await Promise.race([reached.wait, writing]);
      await eraser.eraseNamespace(alice);
    } finally {
      resume.release();
      await writing.catch(() => undefined);
    }
    expect(await writing).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(await base.rawSql!.query("SELECT id FROM note")).toEqual([]);
  });

  it("commits a public-link revocation when directory invalidation fails", async () => {
    const db = database();
    await db.rawSql!.execute(`CREATE TABLE "publicLink" (id text, "__ns" text,
      "revokedAt" bigint, "updatedAt" bigint, "updatedBy" text, PRIMARY KEY ("__ns", id))`);
    const id = "plink:test-link";
    await db.rawSql!.execute('INSERT INTO "publicLink" (id, "__ns") VALUES (?, ?)', [id, alice]);
    const directory = createMemoryIndexedDirectoryStore();
    directory.delete = vi.fn(async () => { throw new Error("test directory outage"); });
    const writer = await serve(noteSchema, db, { directory });

    await post(writer, "public-links/revoke", alice, { id }).catch(() => undefined);
    expect(directory.delete).toHaveBeenCalledOnce();
    expect(await db.rawSql!.query('SELECT id FROM "publicLink" WHERE "revokedAt" IS NOT NULL')).toEqual([{ id }]);
  });

  it("lets a search provider reuse the only connection during writes and erase", async () => {
    const db = await notes(1);
    const updateIndices = vi.fn(async () => { await db.rawSql!.query("SELECT id FROM note"); });
    const server = await serve(noteSchema, db, {
      searchProvider: { name: "test-search", search: async () => [], updateIndices },
    });

    expect(await post(server, "mutation", alice, noteInsert("note:before"))).toMatchObject({ result: { ok: true } });
    expect(await server.eraseNamespace(alice)).toMatchObject({ deleted: { note: 1 } });
    expect(updateIndices).toHaveBeenCalledWith(expect.objectContaining({ operation: "upsert" }));
    expect(updateIndices).toHaveBeenCalledWith(expect.objectContaining({ operation: "delete" }));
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

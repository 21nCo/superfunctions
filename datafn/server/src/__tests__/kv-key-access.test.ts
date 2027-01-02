import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { kvId } from "@datafn/core";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { drizzleAdapter } from "@superfunctions/db/adapters/drizzle";
import { afterEach, describe, expect, it, vi } from "vitest";
import { receiptMatchesTarget, withRevisionTarget } from "../execution/idempotency.js";
import { INTERNAL_TABLE_SCHEMAS } from "../execution/internal-tables.js";
import { createDatafnServer, type DatafnServer, type DatafnServerConfig } from "../server.js";

const scope = { kvKeys: { read: ["a", "b"], write: ["a", "b"] } };
const query = { resource: "kv", version: 1, select: ["id", "value"] };

const makeWrite = (key: string, value: string) => ({
  resource: "kv",
  version: 1,
  operation: "merge",
  clientId: "test-client",
  mutationId: `test-write-${key}-${value}`,
  id: kvId(key),
  record: { value },
});

describe("KV key authorization", () => {
  const servers: DatafnServer[] = [];
  const sqliteConnections: Database.Database[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
    for (const database of sqliteConnections.splice(0)) database.close();
  });

  async function serve(
    options: Partial<DatafnServerConfig<{ scoped: boolean }>> = {},
  ) {
    const server = await createDatafnServer<{ scoped: boolean }>({
      schema: { resources: [] },
      database: memoryAdapter(),
      databaseSupportsExactKvIds: true,
      context: (request) => ({ scoped: request.headers.get("x-test-scoped") === "yes" }),
      authorize: (context) => context.scoped ? scope : true,
      ...options,
    });
    servers.push(server);
    const send = (route: string, body: unknown, scoped = true) =>
      server.router.handle(new Request(`http://localhost/datafn/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-scoped": scoped ? "yes" : "no" },
        body: JSON.stringify(body),
      }));
    const call = async (route: string, body: unknown, scoped = true) => {
      const response = await send(route, body, scoped);
      const envelope = (await response.json()) as { result: any; error?: unknown };
      expect(response.status, JSON.stringify(envelope.error)).toBe(200);
      return envelope.result;
    };
    return { server, send, call };
  }

  it("scopes query, transact, clone, pull and WebSocket notifications with exact keys", async () => {
    const { server, send, call } = await serve();
    const scopedClient = { send: vi.fn() };
    const fullClient = { send: vi.fn() };
    expect(server.websocketHandler.addClient(scopedClient, { namespace: "datafn", kvReadKeys: ["a", "b"] })).toBe(true);
    expect(server.websocketHandler.addClient(fullClient, { namespace: "datafn" })).toBe(true);

    const a = makeWrite("a", "alpha");
    const b = makeWrite("b", "bravo");
    const c = makeWrite("c", "charlie");
    await call("push", { clientId: a.clientId, mutations: [c] }, false);
    expect(scopedClient.send).not.toHaveBeenCalled();
    expect(fullClient.send).toHaveBeenCalledOnce();
    await call("push", { clientId: a.clientId, mutations: [a] });
    expect(scopedClient.send).toHaveBeenCalledOnce();
    await call("mutation", b);
    expect((await send("mutation", makeWrite("A", "alias"))).status).toBe(403);
    expect((await send("push", { clientId: c.clientId, mutations: [c] })).status).toBe(403);

    const mixed = { steps: [{ mutation: makeWrite("a", "should-not-write") }, { mutation: c }] };
    for (const atomic of [true, false]) {
      expect((await send("transact", { ...mixed, atomic })).status).toBe(403);
    }
    const visible = [{ id: a.id, value: "alpha" }, { id: b.id, value: "bravo" }];
    expect((await call("query", { ...query, count: true })).count).toBe(2);
    expect((await call("query", query)).data).toEqual(visible);
    expect((await call("query", query, false)).data).toEqual([...visible, { id: c.id, value: "charlie" }]);
    expect(JSON.stringify(await call("transact", { steps: [{ query }] }))).not.toContain(c.id);
    expect((await call("clone", { clientId: a.clientId, tables: ["kv"] })).data.kv).toEqual(visible);
    const globalPull = await call("pull", { clientId: a.clientId, cursor: "0" });
    expect(globalPull.changes.map((change: { id: string }) => change.id)).toEqual([a.id, b.id]);
    const canonicalPull = await call("pull", { clientId: a.clientId, cursors: { kv: "0" } });
    expect(JSON.stringify(canonicalPull)).not.toContain(c.id);
    expect(JSON.stringify(canonicalPull)).toContain(a.id);
    expect(JSON.stringify(canonicalPull)).toContain(b.id);
  });

  it.each([true, false])("preserves exact grant backfills and scopes grant notifications (transactions: %s)", async (transactions) => {
    const database = memoryAdapter();
    if (!transactions && database.capabilities.transactions) {
      database.capabilities.transactions.supported = false;
    }
    const namespace = "user:test-owner";
    let restrictReader = true;
    const { server, call } = await serve({
      database,
      authorize: (ctx) => ctx.scoped && restrictReader ? scope : true,
      namespaceProvider: {
        getNamespace: () => namespace,
        getActorId: (ctx) => ctx.scoped ? "test-reader" : "test-owner",
      },
      schema: {
        resources: [],
        capabilities: ["audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } }],
      },
    });

    const a = makeWrite("a", "visible");
    const alias = makeWrite("a ", "private");
    const other = makeWrite("c", "other");
    await call("mutation", [a, alias, other].map((mutation) => ({ ...mutation, operation: "insert" })), false);
    await database.create({
      model: "__datafn_permissions_global",
      namespace,
      data: {
        id: "test-owner-scope-grant", resourceType: "kv", resourceNs: namespace, resourceId: null,
        principalId: "user:test-owner", level: "owner", grantKind: "scope", __ns: namespace,
      },
    });
    const beforeGrant = await call("pull", { clientId: a.clientId, cursor: "0" });
    expect(beforeGrant.changes).toEqual([]);

    const scopedClient = { send: vi.fn() };
    const normalClient = { send: vi.fn() };
    const emptyClient = { send: vi.fn() };
    server.websocketHandler.addClient(scopedClient, { namespace, kvReadKeys: ["a"] });
    server.websocketHandler.addClient(normalClient, { namespace });
    server.websocketHandler.addClient(emptyClient, { namespace, kvReadKeys: [] });

    const grant = {
      resource: "kv", version: 1, clientId: a.clientId, operation: "share",
      shareWith: { principalId: "user:test-reader", level: "viewer" },
    };
    await call("push", {
      clientId: a.clientId,
      mutations: [{ ...grant, id: other.id, mutationId: "test-grant-other-key" }],
    }, false);
    expect(scopedClient.send).not.toHaveBeenCalled();
    expect(normalClient.send).toHaveBeenCalledOnce();
    const afterHiddenGrant = await call("pull", { clientId: a.clientId, cursor: beforeGrant.nextCursor });
    expect(afterHiddenGrant.changes).toEqual([]);
    expect(afterHiddenGrant.actorFeed).toBeUndefined();
    expect(Number(afterHiddenGrant.nextCursor)).toBeGreaterThan(Number(beforeGrant.nextCursor));

    await call("push", {
      clientId: a.clientId,
      mutations: [{ ...grant, scope: "resource", mutationId: "test-grant-resource" }],
    }, false);
    expect(scopedClient.send).toHaveBeenCalledOnce();
    const cursor = beforeGrant.nextCursor;
    const global = await call("pull", { clientId: a.clientId, cursor });
    expect(global.changes).toEqual([
      expect.objectContaining({ resource: "kv", id: a.id, reason: "grant_backfill",
        record: expect.objectContaining({ id: a.id, value: "visible" }) }),
    ]);
    const canonical = await call("pull", { clientId: a.clientId, cursors: { kv: cursor } });
    expect(canonical.records.kv).toEqual([expect.objectContaining({ id: a.id, value: "visible" })]);
    restrictReader = false;
    const fullPull = await call("pull", { clientId: a.clientId, cursors: { kv: cursor } });
    expect(fullPull.records.kv).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, value: "visible" }),
      expect.objectContaining({ id: alias.id, value: "private" }),
    ]));
    restrictReader = true;

    await call("push", {
      clientId: a.clientId,
      mutations: [{ ...grant, operation: "unshare", scope: "resource", mutationId: "test-revoke-resource" }],
    }, false);
    expect(scopedClient.send).toHaveBeenCalledTimes(2);
    expect(emptyClient.send).not.toHaveBeenCalled();
    const afterRevoke = await call("pull", { clientId: a.clientId, cursor: global.nextCursor });
    expect(afterRevoke.changes).toEqual([
      expect.objectContaining({ resource: "kv", id: a.id, op: "delete", reason: "revoked" }),
    ]);

    await call("push", {
      clientId: a.clientId,
      mutations: [{ ...grant, id: a.id, mutationId: "test-grant-visible-key" }],
    }, false);
    expect(scopedClient.send).toHaveBeenCalledTimes(3);
    const afterRecordGrant = await call("pull", { clientId: a.clientId, cursor: afterRevoke.nextCursor });
    expect(afterRecordGrant.changes).toEqual([
      expect.objectContaining({ resource: "kv", id: a.id, reason: "grant_backfill" }),
    ]);
  });

  it("rejects writes whose hook overrides the scoped KV record ID", async () => {
    const insert = { ...makeWrite("a", "visible"), operation: "insert" };
    const rewritten = { ...insert, record: { ...insert.record, id: undefined } };
    const { call, send } = await serve({
      plugins: [{
        name: "test-record-id-hook",
        runsOn: ["server"],
        beforeMutation: () => rewritten,
        beforeSync: (_ctx, phase, payload) => phase === "push"
          ? { clientId: insert.clientId, mutations: [rewritten] }
          : payload,
      }],
    });
    expect((await send("mutation", insert)).status).toBe(403);
    expect((await send("push", { clientId: insert.clientId, mutations: [insert] })).status).toBe(403);
    expect((await call("query", query, false)).data).toEqual([]);
  });

  it("keeps the configured missing-policy behavior for declared non-KV resources", async () => {
    const { call, send } = await serve({
      allowUnknownResources: true,
      schema: {
        resources: [{
          name: "notes", version: 1,
          fields: [{ name: "value", type: "string", required: true }],
        }],
      },
    });
    const notes = { ...query, resource: "notes" };
    const write = (id: string) => ({
      ...makeWrite(id, id), resource: "notes", id, operation: "insert",
    });
    await call("mutation", write("test-direct"));
    await call("push", { clientId: "test-client", mutations: [write("test-push")] });
    expect((await call("transact", { steps: [{ mutation: write("test-tx") }, { query: notes }] })).ok).toBe(true);
    expect((await call("query", notes)).data).toEqual(["test-direct", "test-push", "test-tx"].map((id) => ({ id, value: id })));
    expect((await send("mutation", makeWrite("c", "denied"))).status).toBe(403);
  });

  it("rejects a receipt for a different record and avoids comparing write-only values on insert", async () => {
    const { send, call } = await serve({
      authorize: (ctx) => ctx.scoped ? { kvKeys: { write: ["a"] } } : true,
    });
    const a = makeWrite("a", "existing");
    const b = makeWrite("b", "other");
    await call("mutation", a, false);
    await call("mutation", b, false);
    const replay = await send("mutation", { ...a, mutationId: b.mutationId });
    expect((await replay.json())).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    for (const value of ["existing", "different"]) {
      const freshInsert = { ...makeWrite("a", value), mutationId: `test-insert-${value}`, operation: "insert" };
      const response = await send("push", { clientId: a.clientId, mutations: [freshInsert] });
      expect((await response.json())).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    }
  });

  it("denies scoped search before invoking providers or running transaction steps", async () => {
    const search = vi.fn(async () => [kvId("a")]);
    const searchAll = vi.fn(async () => [{ id: kvId("a"), resource: "kv", score: 1 }]);
    const database = memoryAdapter();
    (database.capabilities.operations as { fulltext: boolean }).fulltext = true;
    const { server, call, send } = await serve({
      database,
      searchProvider: {
        name: "test-legacy-search",
        search,
        searchAll,
        updateIndices: async () => undefined,
      },
    });
    await call("mutation", makeWrite("a", "alpha"), false);
    const lookup = { query: "kv", resources: ["kv"] };
    const dfql = { ...query, search: { query: "kv", type: "fullText" } };
    for (const [route, body] of [
      ["search", lookup],
      ["query", dfql],
      ["transact", { atomic: false, steps: [{ mutation: makeWrite("a", "changed") }, { query: dfql }] }],
    ] as const) {
      expect((await send(route, body)).status).toBe(403);
    }
    await expect(server.executor.search(lookup, { scoped: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(searchAll).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect((await call("query", query)).data).toEqual([{ id: kvId("a"), value: "alpha" }]);
    expect((await call("search", lookup, false)).results).toMatchObject([{ id: kvId("a") }]);
    expect(searchAll).not.toHaveBeenCalled();
  });

  it("does not bind the entire allowlist to a storage query", async () => {
    const database = memoryAdapter();
    const findMany = database.findMany.bind(database);
    vi.spyOn(database, "findMany").mockImplementation((params) => {
      const binds = params.where.reduce((count, clause) => count + (Array.isArray(clause.value) ? clause.value.length : 1), 0);
      if (binds > 100) {
        throw new Error("test adapter parameter limit");
      }
      return findMany(params);
    });
    const read = ["a", ...Array.from({ length: 63 }, (_, index) => `test-${index}`)];
    const { call } = await serve({ database, authorize: (ctx) => ctx.scoped ? { kvKeys: { read } } : true });
    await call("mutation", [makeWrite("a", "alpha"), makeWrite("c", "charlie")], false);
    const candidates = [kvId("a"), kvId("c"), ...Array.from({ length: 48 }, (_, index) => kvId(`candidate-${index}`))];
    expect((await call("query", { ...query, filters: { id: { in: candidates } }, limit: 1 })).data)
      .toEqual([{ id: kvId("a"), value: "alpha" }]);
  });

  it("reads allowed keys even when the adapter cannot bind NUL in a text filter", async () => {
    const database = memoryAdapter();
    const findMany = database.findMany.bind(database);
    vi.spyOn(database, "findMany").mockImplementation((params) => {
      for (const clause of params.where) {
        const values = Array.isArray(clause.value) ? clause.value : [clause.value];
        if (values.some((value) => typeof value === "string" && value.includes("\0"))) {
          throw new Error("test adapter cannot bind NUL in a text filter");
        }
      }
      return findMany(params);
    });
    const read = ["a", "b\0"];
    const { call } = await serve({ database, authorize: (ctx) => ctx.scoped ? { kvKeys: { read } } : true });
    await call("mutation", [
      makeWrite("a", "visible"), makeWrite("b\0", "also visible"), makeWrite("b", "excluded"),
    ], false);
    const expected = [{ id: kvId("a"), value: "visible" }, { id: kvId("b\0"), value: "also visible" }];
    expect((await call("query", query)).data).toEqual(expected);
    expect((await call("clone", { clientId: "test-client", tables: ["kv"] })).data.kv).toEqual(expected);
  });

  it("filters scoped reads through a frozen adapter", async () => {
    const database = Object.freeze({ ...memoryAdapter() });
    const { call } = await serve({ database, rowLevelNamespace: false });
    await call("mutation", [makeWrite("a", "visible"), makeWrite("c", "excluded")], false);
    expect(await call("query", { ...query, count: true }))
      .toMatchObject({ data: [{ id: kvId("a"), value: "visible" }], count: 1 });
  });

  it("replays the same guard refusal when scoped KV storage has no transactions", async () => {
    const database = memoryAdapter();
    database.capabilities.transactions!.supported = false;
    const { call, send } = await serve({ database });
    await call("mutation", makeWrite("a", "visible"));
    const guarded = { ...makeWrite("a", "updated"), if: { value: "different" } };

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send("mutation", guarded);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: "CONFLICT", message: "Guard condition not met", details: { path: "if" } },
      });
    }
    expect((await call("query", query)).data).toEqual([{ id: guarded.id, value: "visible" }]);
  });

  it("matches resource-wide receipts without accepting a record-specific request", () => {
    const target = { resource: "notes" };
    const result = { ok: true, mutationId: "test-mutation", affectedIds: [], errors: [], deduped: false };
    const stored = withRevisionTarget(result, target);
    expect(receiptMatchesTarget(stored, target)).toBe(true);
    expect(receiptMatchesTarget(stored, { ...target, id: "test-note" })).toBe(false);
  });

  it("omits a collation alias from reads and refuses all scoped writes without exact storage attestation", async () => {
    const sqlite = new Database(":memory:");
    sqliteConnections.push(sqlite);
    sqlite.exec("CREATE TABLE kv (id TEXT COLLATE NOCASE PRIMARY KEY, value TEXT)");
    const columns = INTERNAL_TABLE_SCHEMAS.__datafn_changes.map(({ name, type, primaryKey }) =>
      `${name} ${type}${name === "resource" ? " COLLATE RTRIM" : ""}${primaryKey ? " PRIMARY KEY" : ""}`,
    );
    sqlite.exec(`CREATE TABLE __datafn_changes (${columns.join(", ")})`);
    sqlite.prepare("INSERT INTO kv (id, value) VALUES (?, ?)").run("kv:A", '"private"');
    const kv = sqliteTable("kv", {
      id: text("id").primaryKey(),
      value: text("value", { mode: "json" }),
    });
    const db = drizzleAdapter({ db: drizzle(sqlite, { schema: { kv } }), dialect: "sqlite" });
    const { server, send, call } = await serve({ database: db, databaseSupportsExactKvIds: undefined, rowLevelNamespace: false });
    const scopedClient = { send: vi.fn() };
    server.websocketHandler.addClient(scopedClient, { namespace: "datafn", kvReadKeys: ["a", "b"] });
    // SQLite resolves the lower-case filter to the stored upper-case row.
    const byId = { ...query, filters: { id: "kv:a" }, count: true };
    expect((await call("query", byId, false)).data).toEqual([{ id: "kv:A", value: "private" }]);
    expect(await call("query", byId)).toMatchObject({ data: [], count: 0 });
    expect((await send("mutation", makeWrite("a", "must-not-overwrite"))).status).toBe(403);
    expect((await call("query", byId, false)).data).toEqual([{ id: "kv:A", value: "private" }]);
    const legacyWrite = { ...makeWrite("a", "updated"), operation: "replace" };
    await call("push", { clientId: legacyWrite.clientId, mutations: [legacyWrite] }, false);
    expect(scopedClient.send).not.toHaveBeenCalled();
    const pulled = await call("pull", { clientId: legacyWrite.clientId, cursor: "0" });
    expect(pulled.changes).toEqual([]);
    expect(pulled.nextCursor).not.toBeNull();
    const aliasCursor = { clientId: legacyWrite.clientId, cursors: { "kv ": "0" } };
    const canonical = await call("pull", aliasCursor);
    expect(canonical).toMatchObject({ records: {}, cursors: { "kv ": pulled.nextCursor } });
    expect(JSON.stringify(canonical)).not.toContain("updated");
    expect(JSON.stringify(await call("pull", aliasCursor, false))).toContain("updated");

    const inspector = await serve({
      database: db,
      databaseSupportsExactKvIds: undefined,
      rowLevelNamespace: false,
      namespaceProvider: { getNamespace: () => "user:test-owner", getActorId: () => "test-owner" },
      authorize: () => ({ kvKeys: { read: ["a", "A", "b"] } }),
      schema: { resources: [{
        name: "kv",
        version: 1,
        fields: [
          { name: "id", type: "string", required: true },
          { name: "value", type: "json", required: false },
        ],
        indices: ["id"],
        permissions: { read: { fields: ["id", "value"] }, write: { fields: ["id", "value"] } },
        capabilities: ["audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } }],
      }] },
    });
    const inspect = { resource: "kv", version: 1, operation: "getPermissions" };
    for (const id of ["kv:a", "kv:b"]) {
      const response = await inspector.send("query", { ...inspect, id });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    }
  });
});

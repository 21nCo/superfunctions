/**
 * DATA-54: a delete refused by a `restrict` relation names only the relation,
 * never the restricted row (a cascade can reach a descendant the caller never
 * named), on every write route and on a replay of a refusal an earlier release
 * stored with the row's id. The row's identity reaches the server's logs only.
 * Runs on the memory adapter and on PostgreSQL through PGlite.
 */
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect, type PostgresPool, type PostgresPoolClient, type PostgresQueryResult } from "kysely";
import { kyselyAdapter, memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatafnServer } from "../src/server.js";
import { DbIdempotencyStore } from "../src/execution/idempotency-db.js";
import { scopeIdempotencyStore, type MutationResult } from "../src/execution/idempotency.js";
import { applyRelationDeletePolicies } from "../src/execution/mutation/relations.js";

type Json = Record<string, any>;

function pgliteAsPool(pg: PGlite): PostgresPool {
  const client = {
    async query<R>(sqlText: string, parameters: readonly unknown[]) {
      const result = await pg.query<R>(sqlText, [...parameters]);
      const command = (/^\s*(\w+)/.exec(sqlText)?.[1] ?? "").toUpperCase();
      return {
        command: command as PostgresQueryResult<R>["command"],
        rowCount: result.affectedRows ?? result.rows.length,
        rows: result.rows,
      };
    },
    release() {},
  } as unknown as PostgresPoolClient;
  return {
    async connect() {
      return client;
    },
    async end() {
      await pg.close();
    },
  };
}

/**
 * Owner o1 cascades to its folder; a pin restricts deleting a folder, and so
 * does a folder's tag (a many-many join row). The caller names only o1, so
 * the folder and pin are private descendants it never named.
 */
const restrictedSchema = {
  resources: [
    { name: "owner", version: 1, fields: [] },
    { name: "folder", version: 1, fields: [{ name: "ownerId", type: "string", required: false, nullable: true }] },
    { name: "pin", version: 1, fields: [{ name: "folderId", type: "string", required: false, nullable: true }] },
    { name: "tag", version: 1, fields: [] },
  ],
  relations: [
    { from: "folder", to: "owner", type: "many-one", relation: "owner", fkField: "ownerId", onDelete: { to: "cascade" } },
    { from: "pin", to: "folder", type: "many-one", relation: "pins", fkField: "folderId", onDelete: { to: "restrict" } },
    { from: "folder", to: "tag", type: "many-many", relation: "tags", joinTable: "folder_tags", onDelete: { from: "restrict" } },
  ],
};

async function pgliteRestricted(): Promise<Adapter> {
  const pg = new PGlite();
  const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) });
  const db = kyselyAdapter({
    db: kysely,
    dialect: "postgres",
    schema: { owner: "owner", folder: "folder", pin: "pin", tag: "tag", folder_tags: "folder_tags" },
  }) as Adapter;
  await db.rawSql!.execute(`CREATE TABLE "owner" (id text primary key, "__ns" text)`);
  await db.rawSql!.execute(`CREATE TABLE "folder" (id text primary key, "__ns" text, "ownerId" text)`);
  await db.rawSql!.execute(`CREATE TABLE "pin" (id text primary key, "__ns" text, "folderId" text)`);
  await db.rawSql!.execute(`CREATE TABLE "tag" (id text primary key, "__ns" text)`);
  await db.rawSql!.execute(`CREATE TABLE "folder_tags" (id text, "__ns" text, "from" text, "to" text, PRIMARY KEY ("__ns", id))`);
  return db;
}

/** Serves the restricted schema over `db`, with request helpers. */
async function serve(
  db: Adapter,
  options: {
    rest?: boolean;
    /** Emits phase timing through the logger's debug entries. */
    timing?: boolean;
    /** Receives the server's log entries (the operator logs). */
    logger?: {
      error(message: string, context?: Record<string, unknown>): void;
      info?(message: string, context?: Record<string, unknown>): void;
      warn?(message: string, context?: Record<string, unknown>): void;
      debug?(message: string, context?: Record<string, unknown>): void;
    };
  } = {},
) {
  const server = await createDatafnServer({
    schema: restrictedSchema,
    db,
    authorize: async () => true,
    allowUnknownResources: true,
    ...(options.rest ? { rest: true } : {}),
    ...(options.logger ? { observability: { logger: options.logger, ...(options.timing ? { timing: true } : {}) } } : {}),
  } as any);
  let seq = 0;
  const send = async (route: string, body: unknown): Promise<{ status: number; body: Json }> => {
    const res = await server.router.handle(
      new Request(`http://localhost/datafn/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };
  const mutation = (fields: Json) => ({ version: 1, clientId: "c", mutationId: `m${++seq}`, ...fields });
  const remove = (id: string, resource: string) => send("mutation", mutation({ resource, operation: "delete", id }));
  const transact = (steps: Json[], atomic = true) =>
    send("transact", { atomic, steps: steps.map((step) => ({ mutation: mutation(step) })) });
  const push = (mutations: Json[]) => {
    const clientId = "client:push";
    return send("push", {
      clientId,
      mutations: mutations.map((fields) => ({ version: 1, clientId, mutationId: `p${++seq}`, ...fields })),
    });
  };
  return { server, send, mutation, remove, transact, push };
}

const restrictedScenarios: Array<[string, string, Json[], Record<string, unknown>]> = [
  [
    "a foreign key",
    "pins",
    [{ resource: "pin", operation: "insert", id: "private-descendant-p", record: { folderId: "private-descendant-f" } }],
    { relation: "pins", id: "private-descendant-f", referencedBy: "pin" },
  ],
  [
    "a many-many join row",
    "tags",
    [
      { resource: "tag", operation: "insert", id: "t1", record: {} },
      { resource: "folder", operation: "relate", id: "private-descendant-f", relations: { tags: "t1" } },
    ],
    { relation: "tags", resource: "folder", id: "private-descendant-f", joinTable: "folder_tags" },
  ],
];

describe.each<[string, () => Promise<Adapter>]>([
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteRestricted],
])("Relation refusals of a private descendant (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it.each(restrictedScenarios)(
    "refuses a cascade that reaches a descendant restricted by %s without disclosing its id, logging it for operators only, on /mutation, REST, /transact and /push",
    async (_scenario, relation, setup, diagnostics) => {
      const db = await makeDb();
      const logged: Array<[string, Record<string, unknown> | undefined]> = [];
      const log = (message: string, context?: Record<string, unknown>) => void logged.push([message, context]);
      const app = await serve(db, { rest: true, logger: { error: log, info: log } });
      for (const fields of [
        { resource: "owner", operation: "insert", id: "o1", record: {} },
        { resource: "folder", operation: "insert", id: "private-descendant-f", record: { ownerId: "o1" } },
        ...setup,
      ]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      logged.length = 0;

      const keyed = () => app.send("mutation", { version: 1, clientId: "c", mutationId: "restricted-1", resource: "owner", operation: "delete", id: "o1" });
      const refusals: Array<[string, () => Promise<{ status: number; body: Json }>, (body: Json) => Json]> = [
        ["/mutation", () => app.remove("o1", "owner"), (body) => body.result?.errors?.[0] ?? body.error],
        ["/mutation (keyed)", keyed, (body) => body.result?.errors?.[0] ?? body.error],
        ["/mutation (replayed)", keyed, (body) => body.result?.errors?.[0] ?? body.error],
        ["REST DELETE", async () => {
          const res = await app.server.router.handle(
            new Request("http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=rest-restricted-1", { method: "DELETE" }),
          );
          return { status: res.status, body: (await res.json()) as Json };
        }, (body) => body.result?.errors?.[0] ?? body.error],
        ["/transact", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.results[0].errors[0]],
        ["/transact (atomic: false)", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }], false), (body) => body.result.results[0].errors[0]],
        ["/push", () => app.push([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.errors[0]],
      ];
      for (const [route, send, errorOf] of refusals) {
        const res = await send();
        const text = JSON.stringify(res.body);
        expect(String(errorOf(res.body)?.message), `${route}: ${text}`).toBe(`Cannot delete the record; relation "${relation}" still references it`);
        expect(text, route).toContain("RELATION_RESTRICTED");
        expect(text, route).not.toContain("private-descendant");
      }

      // Every refusal kept the rows.
      expect((await db.findMany({ model: "owner", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["o1"]);
      expect((await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["private-descendant-f"]);
      // Each fresh refusal's log entry names the restricted row (a replay is
      // answered from the stored result, without running the delete).
      const diagnosed = logged.filter(([, context]) => context?.diagnostics !== undefined);
      expect(diagnosed.length).toBe(refusals.length - 1);
      for (const [message, context] of diagnosed) {
        expect(message).toMatch(/delete refused by a relation policy/);
        expect(context!.diagnostics).toEqual(diagnostics);
      }
    },
  );
});

// Messages an earlier release stored with a RELATION_RESTRICTED refusal (it
// named the restricted row), and the message a replay reports instead.
const legacyRestrictedReceipts: Array<[string, string, string]> = [
  [
    "a declared foreign-key relation",
    'Cannot delete private-descendant-f; relation "pins" still references it',
    'Cannot delete the record; relation "pins" still references it',
  ],
  [
    "a declared many-many relation",
    'Cannot delete private-descendant-f; relation "tags" still references it',
    'Cannot delete the record; relation "tags" still references it',
  ],
  [
    "a relation the schema does not declare",
    'Cannot delete x; relation "private-descendant-r" still references it',
    "Cannot delete the record; a relation still references it",
  ],
  [
    "an id that imitates the message",
    'Cannot delete private-descendant-f; relation "pins" still references it; relation "private-descendant-r" still references it',
    "Cannot delete the record; a relation still references it",
  ],
  [
    "an unrecognized message",
    "Cannot delete private-descendant-f",
    "Cannot delete the record; a relation still references it",
  ],
];

describe.each<[string, () => Promise<Adapter>]>([
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteRestricted],
])("Replay of a relation refusal stored before upgrade (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  it.each(legacyRestrictedReceipts)(
    "replays a stored refusal through %s without its id, deduplicated and not run again, on /mutation, REST, /transact and /push",
    async (_scenario, legacyMessage, expected) => {
      const db = await makeDb();
      const logged: Array<[string, Record<string, unknown> | undefined]> = [];
      const log = (message: string, context?: Record<string, unknown>) => void logged.push([message, context]);
      const app = await serve(db, { rest: true, logger: { error: log, info: log } });
      // Nothing restricts the delete now: running it again would delete the
      // owner and cascade to the folder.
      for (const fields of [
        { resource: "owner", operation: "insert", id: "o1", record: {} },
        { resource: "folder", operation: "insert", id: "private-descendant-f", record: { ownerId: "o1" } },
      ]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      logged.length = 0;

      // The receipts an earlier release stored for each request, under the
      // request's own scope (the default namespace, no actor).
      const store = scopeIdempotencyStore(new DbIdempotencyStore(db, "datafn"), { namespace: "datafn" });
      const legacy = (mutationId: string): MutationResult => ({
        ok: false,
        mutationId,
        affectedIds: [],
        errors: [{ code: "RELATION_RESTRICTED", message: legacyMessage, path: "id", retryable: false }],
        deduped: false,
      });
      const keys: Array<[string, string]> = [
        ["c", "legacy-mutation"],
        ["c", "legacy-rest"],
        ["c", "legacy-transact"],
        ["c", "legacy-transact-non-atomic"],
        ["client:push", "legacy-push"],
      ];
      for (const [clientId, mutationId] of keys) await store.set(clientId, mutationId, legacy(mutationId));

      const remove = (clientId: string, mutationId: string) => ({ version: 1, clientId, mutationId, resource: "owner", operation: "delete", id: "o1" });
      // Each route's reply: the error with its terminal flag where the route
      // reports one, and the deduplication flag where it reports one.
      type Reply = { status: number; code: unknown; message: unknown; path: unknown; retryable?: unknown; deduped?: unknown };
      const replays: Array<[string, () => Promise<{ status: number; body: Json }>, (res: { status: number; body: Json }) => Reply]> = [
        // A single /mutation reports a RELATION_RESTRICTED result as a 409 error (REST, through it, as a 400).
        ["/mutation", () => app.send("mutation", remove("c", "legacy-mutation")),
          ({ status, body }) => ({ status, code: body.error.code, message: body.error.message, path: body.error.details.path })],
        ["REST DELETE", async () => {
          const res = await app.server.router.handle(
            new Request("http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=legacy-rest", { method: "DELETE" }),
          );
          return { status: res.status, body: (await res.json()) as Json };
        }, ({ status, body }) => ({ status, code: body.error.code, message: body.error.message, path: body.error.details.path })],
        ["/transact", () => app.send("transact", { atomic: true, steps: [{ mutation: remove("c", "legacy-transact") }] }),
          ({ status, body }) => ({ status, ...body.result.results[0].errors[0], deduped: body.result.results[0].deduped })],
        ["/transact (atomic: false)", () => app.send("transact", { atomic: false, steps: [{ mutation: remove("c", "legacy-transact-non-atomic") }] }),
          ({ status, body }) => ({ status, ...body.result.results[0].errors[0], deduped: body.result.results[0].deduped })],
        ["/push", () => app.send("push", { clientId: "client:push", mutations: [remove("client:push", "legacy-push")] }),
          ({ status, body }) => ({ status, ...body.result.errors[0] })],
      ];
      const expectedReplies: Record<string, Reply> = {
        "/mutation": { status: 409, code: "RELATION_RESTRICTED", message: expected, path: "id" },
        "REST DELETE": { status: 400, code: "RELATION_RESTRICTED", message: expected, path: "id" },
        "/transact": { status: 200, code: "RELATION_RESTRICTED", message: expected, path: "id", retryable: false, deduped: true },
        "/transact (atomic: false)": { status: 200, code: "RELATION_RESTRICTED", message: expected, path: "id", retryable: false, deduped: true },
        "/push": { status: 400, code: "RELATION_RESTRICTED", message: expected, path: "id", retryable: false },
      };
      for (const [route, send, replyOf] of replays) {
        // Twice: the stored receipt keeps settling the request.
        for (let attempt = 0; attempt < 2; attempt++) {
          const res = await send();
          const text = JSON.stringify(res.body);
          expect(replyOf(res), `${route}: ${text}`).toMatchObject(expectedReplies[route]);
          expect(text, route).not.toContain("private-descendant");
          expect(text, route).not.toContain("Cannot delete x");
        }
      }
      // /transact also reports the first error on the step.
      const step = (await app.send("transact", { atomic: true, steps: [{ mutation: remove("c", "legacy-transact") }] })).body.result.results[0];
      expect(step.error).toEqual({ code: "RELATION_RESTRICTED", message: expected, path: "id" });

      // Nothing ran again: the rows are kept, with no fresh refusal, and
      // every stored receipt is unchanged.
      expect((await db.findMany({ model: "owner", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["o1"]);
      expect((await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["private-descendant-f"]);
      expect(logged.filter(([message]) => /delete refused by a relation policy/.test(message))).toEqual([]);
      for (const [clientId, mutationId] of keys) expect(await store.get(clientId, mutationId)).toEqual(legacy(mutationId));
    },
  );
});

// Host loggers that fail while the refusal is logged: the refusal is already
// decided, so each must leave it exactly as a working logger does.
const failingLoggers: Array<[string, (message: string) => unknown]> = [
  ["a logger that throws", () => {
    throw new Error("test-logger-failure");
  }],
  ["an asynchronous logger whose transport fails", async () => {
    throw new Error("test-logger-transport-failure");
  }],
];

describe.each<[string, () => Promise<Adapter>]>([
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteRestricted],
])("Relation refusals with a failing logger (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(failingLoggers)(
    "returns the same refusal with %s on /mutation, REST, /transact and /push, and reports the logger failure",
    async (_logger, info) => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const db = await makeDb();
      // Only the refusal's own log entry fails (the server's other log calls,
      // such as request logging, are outside this guarantee).
      let failing = false;
      const app = await serve(db, {
        rest: true,
        logger: {
          error: () => {},
          info: (message) => (failing && /delete refused by a relation policy/.test(message) ? info(message) : undefined),
        },
      });
      for (const fields of [
        { resource: "owner", operation: "insert", id: "o1", record: {} },
        { resource: "folder", operation: "insert", id: "private-descendant-f", record: { ownerId: "o1" } },
        { resource: "pin", operation: "insert", id: "private-descendant-p", record: { folderId: "private-descendant-f" } },
      ]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      failing = true;

      const refusal = { code: "RELATION_RESTRICTED", message: 'Cannot delete the record; relation "pins" still references it', path: "id" };
      const routes: Array<[string, () => Promise<{ status: number; body: Json }>, (body: Json) => Json, number]> = [
        ["/mutation", () => app.remove("o1", "owner"), (body) => body.error, 409],
        ["REST DELETE", async () => {
          const res = await app.server.router.handle(
            new Request("http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=rest-failing-logger", { method: "DELETE" }),
          );
          return { status: res.status, body: (await res.json()) as Json };
        }, (body) => body.error, 400],
        ["/transact", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.results[0].errors[0], 200],
        ["/transact (atomic: false)", () => app.transact([{ resource: "owner", operation: "delete", id: "o1" }], false), (body) => body.result.results[0].errors[0], 200],
        ["/push", () => app.push([{ resource: "owner", operation: "delete", id: "o1" }]), (body) => body.result.errors[0], 400],
      ];
      for (const [route, send, errorOf, status] of routes) {
        const res = await send();
        const text = JSON.stringify(res.body);
        expect(res.status, `${route}: ${text}`).toBe(status);
        const error = errorOf(res.body);
        expect({ code: error?.code, message: error?.message, path: error?.path ?? error?.details?.path }, `${route}: ${text}`).toEqual(refusal);
        expect(text, route).not.toContain("private-descendant");
        expect(text, route).not.toContain("test-logger");
      }
      // Let a failed asynchronous transport settle before checking its report.
      await new Promise((resolve) => setTimeout(resolve, 0));

      // The refusals kept every row.
      expect((await db.findMany({ model: "owner", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["o1"]);
      expect((await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["private-descendant-f"]);
      // Each failed log entry is reported for operators, without the row's identity.
      const reports = consoleError.mock.calls
        .map(([entry]) => String(entry))
        .filter((entry) => entry.includes("DataFn logger failed to record a relation refusal"));
      expect(reports.length).toBe(routes.length);
      for (const entry of reports) {
        expect(JSON.parse(entry)).toMatchObject({ level: "error", operation: "delete", resource: "owner", code: "RELATION_RESTRICTED" });
        expect(entry).toContain("test-logger");
        expect(entry).not.toContain("private-descendant");
      }
    },
  );
});

// Host loggers that fail at every level, on every entry the refusal's
// request writes (the refusal's own entry, the route's warning or error
// entry, request logging and phase timing).
const failingEverywhere: Array<[string, () => unknown]> = [
  ["a logger that throws at every level", () => {
    throw new Error("test-logger-failure");
  }],
  ["a logger whose transport rejects at every level", async () => {
    throw new Error("test-logger-transport-failure");
  }],
];

describe.each<[string, () => Promise<Adapter>]>([
  ["memory", async () => memoryAdapter() as Adapter],
  ["PostgreSQL (PGlite)", pgliteRestricted],
])("Relation refusals with a logger that fails at every level (%s)", { timeout: 60_000 }, (_name, makeDb) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(failingEverywhere)(
    "returns and stores the same refusal with %s on /mutation, REST, /transact and /push, fresh and replayed",
    async (_logger, fail) => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const db = await makeDb();
      let failing = false;
      const entries: string[] = [];
      const level = (message: string) => {
        entries.push(message);
        return failing ? fail() : undefined;
      };
      const app = await serve(db, { rest: true, timing: true, logger: { error: level, info: level, warn: level, debug: level } });
      for (const fields of [
        { resource: "owner", operation: "insert", id: "o1", record: {} },
        { resource: "folder", operation: "insert", id: "private-descendant-f", record: { ownerId: "o1" } },
        { resource: "pin", operation: "insert", id: "private-descendant-p", record: { folderId: "private-descendant-f" } },
      ]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      failing = true;

      const refusal = { code: "RELATION_RESTRICTED", message: 'Cannot delete the record; relation "pins" still references it', path: "id" };
      const remove = (clientId: string, mutationId: string) => ({ version: 1, clientId, mutationId, resource: "owner", operation: "delete", id: "o1" });
      const restDelete = async () => {
        const res = await app.server.router.handle(
          new Request("http://localhost/datafn/resources/owner/o1?clientId=c&mutationId=failing-rest", { method: "DELETE" }),
        );
        return { status: res.status, body: (await res.json()) as Json };
      };
      // Each route, the receipt key it stores its refusal under (null for an
      // atomic /transact step, whose receipt rolls back with the refusal).
      const routes: Array<[string, [string, string] | null, () => Promise<{ status: number; body: Json }>, (body: Json) => Json, number]> = [
        ["/mutation", ["c", "failing-mutation"], () => app.send("mutation", remove("c", "failing-mutation")), (body) => body.error, 409],
        ["REST DELETE", ["c", "failing-rest"], restDelete, (body) => body.error, 400],
        ["/transact", null, () => app.send("transact", { atomic: true, steps: [{ mutation: remove("c", "failing-transact") }] }),
          (body) => body.result.results[0].errors[0], 200],
        ["/push", ["client:push", "failing-push"], () => app.send("push", { clientId: "client:push", mutations: [remove("client:push", "failing-push")] }),
          (body) => body.result.errors[0], 400],
      ];
      const store = scopeIdempotencyStore(new DbIdempotencyStore(db, "datafn"), { namespace: "datafn" });
      for (const [route, key, send, errorOf, status] of routes) {
        let stored: unknown;
        // Fresh, then replayed from the stored receipt.
        for (const attempt of ["fresh", "replayed"]) {
          const res = await send();
          const text = JSON.stringify(res.body);
          expect(res.status, `${route} ${attempt}: ${text}`).toBe(status);
          const error = errorOf(res.body);
          expect({ code: error?.code, message: error?.message, path: error?.path ?? error?.details?.path }, `${route} ${attempt}: ${text}`).toEqual(refusal);
          if (error?.retryable !== undefined) expect(error.retryable, `${route} ${attempt}`).toBe(false);
          expect(text, route).not.toContain("private-descendant");
          expect(text, route).not.toContain("test-logger");
          // Let a failed asynchronous transport settle.
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (!key) {
            expect(await store.get("c", "failing-transact"), `${route} ${attempt}`).toBeNull();
            continue;
          }
          const receipt = await store.get(...key);
          expect(receipt, `${route} ${attempt}`).toMatchObject({ ok: false, errors: [{ ...refusal, retryable: false }] });
          expect(JSON.stringify(receipt), route).not.toContain("private-descendant");
          if (attempt === "fresh") stored = receipt;
          else expect(receipt, `${route}: the replay leaves the stored receipt unchanged`).toEqual(stored);
        }
      }

      // A push rejected by validation, before execution, keeps its 400 too.
      const invalidPush = await app.send("push", {
        clientId: "client:push",
        mutations: [{ version: 1, clientId: "client:push", mutationId: "failing-invalid-push", resource: "owner", operation: "delete" }],
      });
      expect(invalidPush.status, JSON.stringify(invalidPush.body)).toBe(400);
      expect(invalidPush.body.error?.code, JSON.stringify(invalidPush.body)).not.toBe("INTERNAL");
      expect(entries).toContain("Push validation rejected");

      // The refusals kept every row.
      expect((await db.findMany({ model: "owner", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["o1"]);
      expect((await db.findMany({ model: "folder", where: [], namespace: "datafn" } as any)).map((row: any) => row.id)).toEqual(["private-descendant-f"]);
      // The logger failures are reported for operators without the row's identity.
      const reports = consoleError.mock.calls.map(([entry]) => String(entry)).filter((entry) => entry.includes("DataFn logger failed"));
      for (const entry of [
        "DataFn logger failed to record a relation refusal",
        "DataFn logger failed to record a REST DELETE failure",
        "DataFn logger failed to record a push rejection",
        "DataFn logger failed to record a request",
        "DataFn logger failed to record timing",
      ]) {
        expect(reports.some((report) => report.includes(entry)), entry).toBe(true);
      }
      for (const entry of reports) expect(entry).not.toContain("private-descendant");
    },
  );
});

describe("Relation refusals in the delete's execution backstop", () => {
  it.each(restrictedScenarios)(
    "refuses a row %s gained after validation without its id in the message",
    async (_scenario, relation, setup, diagnostics) => {
      const db = memoryAdapter() as Adapter;
      const app = await serve(db);
      for (const fields of [{ resource: "folder", operation: "insert", id: "private-descendant-f", record: {} }, ...setup]) {
        const res = await app.send("mutation", app.mutation(fields));
        expect(res.body.result?.ok, JSON.stringify(res.body)).toBe(true);
      }
      // The restricting row appears after validation read the table (a
      // concurrent write), so only the execution pass finds it.
      const restricting = relation === "pins" ? "pin" : "folder_tags";
      let reads = 0;
      const racing = new Proxy(db as any, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key === "findMany") {
            return async (query: { model: string }) =>
              query.model === restricting && reads++ === 0 ? [] : value.call(target, query);
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Adapter;
      const result = await applyRelationDeletePolicies(racing, restrictedSchema as any, "folder", "private-descendant-f", "datafn");
      expect(reads).toBe(2);
      expect(result).toEqual({
        ok: false,
        code: "RELATION_RESTRICTED",
        message: `Cannot delete the record; relation "${relation}" still references it`,
        path: "id",
      });
      expect(JSON.stringify(result)).not.toContain("private-descendant");
      expect({ ...diagnostics, ...(result as any).diagnostics }).toEqual(diagnostics);
      expect((result as any).diagnostics.id).toBe("private-descendant-f");
    },
  );
});

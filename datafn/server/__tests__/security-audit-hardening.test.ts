/**
 * Regression tests for the 2026-11-21 DataFn security audit (DATA-38):
 * DFN-07 (principal cache ignored revocation), DFN-08 (unbounded requests),
 * DFN-11 (transact step classification), DFN-16 (REST hid the request from
 * authorize) and DFN-18 (database error text and debug default).
 */
import { describe, expect, it } from "vitest";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { createDatafnServer } from "../src/server.js";
import { readBodyWithLimit } from "../src/http/middleware.js";

type Ctx = { actor?: string };
const NS = "org:acme";

const schema: any = {
  resources: [
    {
      name: "people",
      version: 1,
      fields: [
        { name: "name", type: "string", required: true },
        { name: "age", type: "number", required: false },
      ],
      permissions: { read: { fields: ["name", "age"] }, write: { fields: ["name", "age"] } },
    },
    {
      name: "notes",
      version: 1,
      capabilities: ["timestamps", "audit", { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } }],
      fields: [{ name: "title", type: "string", required: true }],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title"] } },
    },
    {
      // No permissions: denied by default, with a message that names it in debug mode.
      name: "vault",
      version: 1,
      fields: [{ name: "value", type: "string", required: true }],
    },
  ],
  relations: [],
};

async function harness(extra: Record<string, unknown> = {}) {
  const db = memoryAdapter();
  await db.initialize?.();
  const authorizeCalls: Array<{ action: string; payload: unknown }> = [];
  const server = await createDatafnServer<Ctx>({
    schema,
    database: db,
    context: (request: Request) => ({ actor: request.headers.get("x-actor") ?? undefined }),
    authorize: (_ctx, action, payload) => {
      authorizeCalls.push({ action, payload });
      return (payload as any)?.operation !== "delete";
    },
    namespaceProvider: { getNamespace: () => NS, getActorId: (ctx) => ctx.actor },
    ...extra,
  });
  const send = async (method: string, path: string, body?: unknown, actor = "alice") => {
    const res = await server.router.handle(
      new Request(`http://localhost/datafn/${path}`, {
        method,
        headers: { "content-type": "application/json", "x-actor": actor },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const call = (path: string, body: unknown, actor?: string) => send("POST", path, body, actor);
  return { db, server, call, send, authorizeCalls };
}

describe("DFN-08: requests are bounded", () => {
  it("a query without a limit is bounded by maxLimit and continues with a cursor (audit F-06)", async () => {
    const { db, call, server } = await harness();
    for (let i = 0; i < 150; i++) {
      await db.create({ model: "people", data: { __ns: NS, id: `p${String(i).padStart(3, "0")}`, name: `n${i}` } } as any);
    }
    const over = await call("query", { resource: "people", version: 1, limit: 101 });
    expect(over.status).toBe(400);
    const first = await call("query", { resource: "people", version: 1, sort: ["id:asc"] });
    expect(first.body.result.data).toHaveLength(100);
    expect(first.body.result.nextCursor).toBeTruthy();
    const rest = await call("query", { resource: "people", version: 1, sort: ["id:asc"], cursor: { after: first.body.result.nextCursor } });
    expect(rest.body.result.data).toHaveLength(50);
    await server.close();
  });

  it("a custom sort gets an id tie-breaker, and the cursor is followed with id in the sort", async () => {
    const { db, call, server } = await harness({ limits: { defaultLimit: 3 } });
    for (let i = 0; i < 5; i++) {
      await db.create({ model: "people", data: { __ns: NS, id: `p${i}`, name: "same" } } as any);
    }
    const first = await call("query", { resource: "people", version: 1, sort: ["name:asc"] });
    expect(first.body.result.data).toHaveLength(3);
    const next = await call("query", { resource: "people", version: 1, sort: ["name:asc", "id:asc"], cursor: { after: first.body.result.nextCursor } });
    expect(next.status).toBe(200);
    expect(next.body.result.data.map((r: any) => r.id)).toEqual(["p3", "p4"]);
    await server.close();
  });

  it("the injected tie-breaker never exceeds maxSortFields or repeats id", async () => {
    const { call, server } = await harness({ limits: { maxSortFields: 2 } });
    const twoTerms = await call("query", { resource: "people", version: 1, sort: ["name:asc", "age:desc"] });
    expect(twoTerms.status).toBe(200);
    const minusId = await call("query", { resource: "people", version: 1, sort: ["-id"] });
    expect(minusId.status).toBe(200);
    await server.close();
  });

  it("an invalid limits.defaultLimit is a configuration error", async () => {
    for (const defaultLimit of [0, -1, 2.5]) {
      await expect(harness({ limits: { defaultLimit } })).rejects.toThrow(/defaultLimit/);
    }
  });

  it("plugin routes get the payload limit before their handler runs", async () => {
    let reached = false;
    const plugin = {
      name: "probe",
      runsOn: ["server"],
      routes: () => [{
        method: "POST",
        path: "/datafn/probe",
        handler: async (req: Request) => {
          reached = true;
          await req.text();
          return new Response("{}", { headers: { "content-type": "application/json" } });
        },
      }],
    };
    const { server } = await harness({ plugins: [plugin], limits: { maxPayloadBytes: 64 } });
    const res = await server.router.handle(new Request("http://localhost/datafn/probe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blob: "x".repeat(500) }),
    }));
    expect(res.status).toBe(413);
    expect(reached).toBe(false);
    await server.close();
  });

  it("limits.defaultLimit sets the bound for queries without a limit", async () => {
    const { db, call, server } = await harness({ limits: { defaultLimit: 5 } });
    for (let i = 0; i < 8; i++) {
      await db.create({ model: "people", data: { __ns: NS, id: `p${i}`, name: `n${i}` } } as any);
    }
    const res = await call("query", { resource: "people", version: 1 });
    expect(res.body.result.data).toHaveLength(5);
    await server.close();
  });

  it("a non-integer or negative limit is rejected", async () => {
    const { call, server } = await harness();
    for (const limit of ["10", 1.5, -1, 0]) {
      const res = await call("query", { resource: "people", version: 1, limit });
      expect(res.status).toBe(400);
    }
    await server.close();
  });

  it("batch queries are capped", async () => {
    const { call, server } = await harness({ limits: { maxBatchQueries: 3 } });
    const batch = Array.from({ length: 4 }, () => ({ resource: "people", version: 1 }));
    const res = await call("query", batch);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("LIMIT_EXCEEDED");
    await server.close();
  });

  it("global-cursor pull honours maxPullLimit (audit F-10)", async () => {
    const { call, server } = await harness({ limits: { maxPullLimit: 2 } });
    for (let i = 0; i < 4; i++) {
      await call("mutation", { resource: "people", version: 1, operation: "insert", id: `p${i}`, record: { name: `n${i}` } });
    }
    const res = await call("pull", { clientId: "c1", cursor: "0", limit: 1_000_000_000 });
    expect(res.body.result.ok).toBe(true);
    expect(res.body.result.changes.length).toBeLessThanOrEqual(2);
    await server.close();
  });

  it("canonical pull ignores cursor keys that are not resources or joins", async () => {
    const { call, server } = await harness();
    const cursors: Record<string, string> = { people: "0" };
    for (let i = 0; i < 50; i++) cursors[`bogus_${i}`] = "0";
    const res = await call("pull", { clientId: "c1", cursors });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.result.cursors ?? {}).some((k) => k.startsWith("bogus_"))).toBe(false);
    await server.close();
  });

  it("clone rejects a page limit that is not a positive integer", async () => {
    const { call, server } = await harness();
    for (const limit of ["x", -5, 0]) {
      const res = await call("clone", { clientId: "c1", tables: ["people"], page: { table: "people", limit } });
      expect(res.body.ok === false || res.body.result?.ok === false).toBe(true);
    }
    await server.close();
  });

  it("a body without Content-Length is cut off at the payload limit, not buffered whole", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode("x".repeat(1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 10_000) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const req = new Request("http://localhost/x", { method: "POST", body: stream, duplex: "half" } as any);
    const result = await readBodyWithLimit(req, 4096);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(413);
    expect(pulled).toBeLessThan(20);
  });
});

describe("DFN-07: revoked memberships stop granting access on /datafn/query", () => {
  it("a removed group membership takes effect without a restart", async () => {
    const { db, call, server } = await harness();
    await call("mutation", { resource: "notes", version: 1, operation: "insert", id: "n1", record: { title: "team note" } }, "alice");
    await call("mutation", { resource: "notes", version: 1, operation: "share", id: "n1", shareWith: { principalId: "group:eng", level: "viewer" } }, "alice");
    await db.create({ model: "__datafn_principal_memberships", data: { __ns: NS, id: "m1", actorId: "bob", principalId: "group:eng" } } as any);

    const before = await call("query", { resource: "notes", version: 1 }, "bob");
    expect(before.body.result.data.map((r: any) => r.id)).toEqual(["n1"]);

    await db.update({
      model: "__datafn_principal_memberships",
      where: [{ field: "id", operator: "eq", value: "m1" }],
      data: { revokedAt: new Date().toISOString() },
      namespace: NS,
    } as any);
    const after = await call("query", { resource: "notes", version: 1 }, "bob");
    expect(after.body.result.data).toEqual([]);
    await server.close();
  });
});

describe("DFN-11: transact classifies a bare step once (audit F-08)", () => {
  it("a bare mutation with a non-string id is validated as a mutation", async () => {
    const { db, call, server } = await harness();
    const tx = await call("transact", {
      atomic: false,
      steps: [{ resource: "people", version: 1, operation: "insert", id: 42, record: { name: "A", age: { nested: "object" } } }],
    });
    expect(tx.status).toBe(400);
    expect(await db.findMany({ model: "people", where: [] } as any)).toHaveLength(0);
    await server.close();
  });

  it("a valid bare mutation still runs", async () => {
    const { db, call, server } = await harness();
    const tx = await call("transact", {
      atomic: false,
      steps: [{ resource: "people", version: 1, operation: "insert", id: "p1", record: { name: "A", age: 3 } }],
    });
    expect(tx.status).toBe(200);
    expect(await db.findMany({ model: "people", where: [] } as any)).toHaveLength(1);
    await server.close();
  });
});

describe("DFN-16: REST routes show the built request to authorize() (audit F-11)", () => {
  it("authorize sees the operation of a REST POST and can deny it", async () => {
    const { db, send, server, authorizeCalls } = await harness({ rest: true });
    await db.create({ model: "people", data: { __ns: NS, id: "p1", name: "Ann" } } as any);
    const res = await send("POST", "resources/people?clientId=c1&mutationId=m1", { operation: "delete", id: "p1" });
    expect(res.status).toBe(403);
    expect(await db.findMany({ model: "people", where: [] } as any)).toHaveLength(1);
    expect(authorizeCalls.some((c) => (c.payload as any)?.operation === "delete")).toBe(true);
    await server.close();
  });

  it("authorize sees the query of a REST GET", async () => {
    const { send, server, authorizeCalls } = await harness({ rest: true });
    const q = encodeURIComponent(JSON.stringify({ filters: { name: "Ann" } }));
    const res = await send("GET", `resources/people?q=${q}`);
    expect(res.status).toBe(200);
    expect(authorizeCalls.some((c) => (c.payload as any)?.filters?.name === "Ann")).toBe(true);
    await server.close();
  });
});

describe("DFN-18: no database error text, no detailed messages by default", () => {
  it("a failing adapter write returns a generic message", async () => {
    const { db, call, server } = await harness();
    const original = db.create.bind(db);
    (db as any).create = async (args: any) => {
      if (args.model === "people") throw new Error('relation "people" violates check constraint "secret_internal_name"');
      return original(args);
    };
    const res = await call("mutation", { resource: "people", version: 1, operation: "insert", id: "p1", record: { name: "A" } });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("secret_internal_name");
    expect(text).toContain("Internal error");
    await server.close();
  });

  it("detailed validation messages are off unless NODE_ENV is development or test", async () => {
    const previous = process.env.NODE_ENV;
    try {
      delete process.env.NODE_ENV;
      const quiet = await harness();
      const denied = await quiet.call("query", { resource: "vault", version: 1 });
      expect(denied.status).toBe(403);
      expect(denied.body.error.message).toBe("Authorization denied");
      await quiet.server.close();

      process.env.NODE_ENV = "test";
      const verbose = await harness();
      const detailed = await verbose.call("query", { resource: "vault", version: 1 });
      expect(detailed.body.error.message).toContain("vault");
      await verbose.server.close();
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

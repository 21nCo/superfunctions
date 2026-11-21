/**
 * Regression tests for the 2026-11-21 DataFn security audit (DATA-38):
 * DFN-05 (field-level read policy and deny-by-default bypassable through
 * "*", an omitted select, "rel.*", clone, pull and search), DFN-03 (search
 * ignored record- and field-level access) and DFN-09 (oracles through
 * relation filters and mutation guards).
 */
import { describe, expect, it } from "vitest";
import { memoryAdapter } from "@superfunctions/db/adapters";
import { createDatafnServer } from "../src/server.js";

type Ctx = { ns: string; actor?: string };
const shareable = { shareable: { levels: ["viewer", "editor", "owner"], default: "private" } };

const schema: any = {
  resources: [
    {
      name: "people",
      version: 1,
      fields: [
        { name: "name", type: "string", required: true },
        { name: "ssn", type: "string", required: false },
        { name: "employerId", type: "string", required: false, nullable: true },
      ],
      // ssn is writable but not readable (e.g. write-only intake).
      permissions: { read: { fields: ["name", "employerId"] }, write: { fields: ["name", "ssn", "secrets"] } },
      indices: { search: ["name", "ssn"] },
    },
    {
      name: "employers",
      version: 1,
      fields: [
        { name: "name", type: "string", required: true },
        { name: "taxId", type: "string", required: false },
      ],
      permissions: { read: { fields: ["name"] }, write: { fields: ["name"] } },
    },
    {
      name: "teams",
      version: 1,
      fields: [
        { name: "title", type: "string", required: true },
        { name: "secret", type: "string", required: false },
      ],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title"] } },
    },
    {
      // "team" is a readable stored JSON field and also a relation to teams.
      name: "members",
      version: 1,
      fields: [
        { name: "label", type: "string", required: true },
        { name: "team", type: "json", required: false },
        { name: "teamId", type: "string", required: false, nullable: true },
      ],
      permissions: { read: { fields: ["label", "team", "teamId"] }, write: { fields: ["label"] } },
    },
    {
      // "parent" is both a declared, readable field and an FK-named relation.
      name: "folders",
      version: 1,
      fields: [
        { name: "label", type: "string", required: true },
        { name: "secret", type: "string", required: false },
        { name: "parent", type: "string", required: false, nullable: true },
      ],
      permissions: { read: { fields: ["label", "parent"] }, write: { fields: ["label"] } },
    },
    {
      // No permissions at all: forbidden by default.
      name: "secrets",
      version: 1,
      fields: [{ name: "value", type: "string", required: true }],
    },
    {
      name: "notes",
      version: 1,
      capabilities: ["timestamps", "audit", shareable],
      fields: [{ name: "title", type: "string", required: true }],
      permissions: { read: { fields: ["title"] }, write: { fields: ["title"] } },
    },
  ],
  relations: [
    { from: "people", to: "employers", type: "many-one", relation: "employer", inverse: "staff", fkField: "employerId" },
    { from: "people", to: "secrets", type: "many-many", relation: "secrets", inverse: "people" },
    { from: "folders", to: "folders", type: "many-one", relation: "parent", inverse: "children", fkField: "parent" },
    { from: "members", to: "teams", type: "many-one", relation: "team", inverse: "members", fkField: "teamId" },
  ],
};

const NS = "tenant:a";

async function harness(opts: { searchProvider?: any; allowUnknownResources?: boolean; nativeSearch?: boolean } = {}) {
  const db = memoryAdapter();
  await db.initialize?.();
  if (opts.nativeSearch) {
    (db as any).capabilities = {
      ...(db as any).capabilities,
      operations: { ...((db as any).capabilities?.operations ?? {}), fulltext: true },
    };
  }
  const server = await createDatafnServer<Ctx>({
    schema,
    database: db,
    searchProvider: opts.searchProvider,
    allowUnknownResources: opts.allowUnknownResources,
    context: (request: Request) => ({
      ns: request.headers.get("x-ns") ?? NS,
      actor: request.headers.get("x-actor") ?? undefined,
    }),
    authorize: () => true,
    namespaceProvider: { getNamespace: (ctx) => ctx.ns, getActorId: (ctx) => ctx.actor },
  });
  const call = async (path: string, body: unknown, actor = "alice") => {
    const res = await server.router.handle(
      new Request(`http://localhost/datafn/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-actor": actor },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const seed = async () => {
    await db.create({ model: "employers", data: { __ns: NS, id: "e1", name: "Acme", taxId: "TAX-777" } } as any);
    await db.create({ model: "people", data: { __ns: NS, id: "p1", name: "Ann", ssn: "123-45-6789", employerId: "e1" } } as any);
    await db.create({ model: "secrets", data: { __ns: NS, id: "s1", value: "top-secret" } } as any);
  };
  return { db, server, call, seed };
}

describe("DFN-05: the read policy applies to every result", () => {
  it("query: no select, '*' and 'rel.*' return only readable fields (audit F-02, F-09)", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const denied = await call("query", { resource: "people", version: 1, select: ["ssn"] });
    expect(denied.status).toBe(403);

    const noSelect = await call("query", { resource: "people", version: 1 });
    expect(noSelect.body.result.data[0]).toMatchObject({ id: "p1", name: "Ann" });
    expect(noSelect.body.result.data[0].ssn).toBeUndefined();

    const star = await call("query", { resource: "people", version: 1, select: ["*"] });
    expect(star.body.result.data[0].name).toBe("Ann");
    expect(star.body.result.data[0].ssn).toBeUndefined();

    const rel = await call("query", { resource: "people", version: 1, select: ["id", "employer.*"] });
    expect(rel.body.result.data[0].employer.name).toBe("Acme");
    expect(rel.body.result.data[0].employer.taxId).toBeUndefined();
    await server.close();
  });

  it("transact query steps are projected too", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const tx = await call("transact", { atomic: false, steps: [{ query: { resource: "people", version: 1 } }] });
    expect(tx.status).toBe(200);
    const step = tx.body.result.results[0];
    expect(step.data[0].name).toBe("Ann");
    expect(step.data[0].ssn).toBeUndefined();
    await server.close();
  });

  it("clone drops resources without a policy and unreadable fields (audit F-02)", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const q = await call("query", { resource: "secrets", version: 1 });
    expect(q.status).toBe(403);
    const clone = await call("clone", { clientId: "c1", tables: ["secrets", "people"] });
    expect(clone.body.result.data.secrets).toBeUndefined();
    expect(clone.body.result.data.people[0].name).toBe("Ann");
    expect(clone.body.result.data.people[0].ssn).toBeUndefined();
    await server.close();
  });

  it("pull and reconcile apply the same policy", async () => {
    const { call, server } = await harness();
    const ins = await call("mutation", { resource: "people", version: 1, operation: "insert", id: "p2", record: { name: "Bo", ssn: "999-00-1111" } });
    expect(ins.body.result.ok).toBe(true);
    const g = await call("pull", { clientId: "c1", cursor: "0", limit: 100 });
    const p2 = g.body.result.changes.find((c: any) => c.id === "p2");
    expect(p2.record.name).toBe("Bo");
    expect(p2.record.ssn).toBeUndefined();
    const c = await call("pull", { clientId: "c1", cursors: { people: "0" } });
    expect(c.body.result.records.people[0].name).toBe("Bo");
    expect(c.body.result.records.people[0].ssn).toBeUndefined();
    const reconcile = await call("reconcile", { clientId: "c1", resources: ["people", "secrets"] });
    expect(reconcile.body.result.counts.secrets).toBeUndefined();
    await server.close();
  });

  it("allowUnknownResources keeps resources without a policy readable everywhere", async () => {
    const { call, seed, server } = await harness({ allowUnknownResources: true });
    await seed();
    const clone = await call("clone", { clientId: "c1", tables: ["secrets"] });
    expect(clone.body.result.data.secrets[0].value).toBe("top-secret");
    await server.close();
  });
});

describe("DFN-09: filters and guards cannot test unreadable fields", () => {
  it("a dot-path or quantifier filter through a relation is checked against the target policy (audit F-09)", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const dot = await call("query", { resource: "people", version: 1, select: ["id"], filters: { "employer.taxId": { $like: "TAX-7%" } } });
    expect(dot.status).toBe(403);
    const quant = await call("query", { resource: "people", version: 1, select: ["id"], filters: { employer: { $any: { taxId: { $like: "TAX-7%" } } } } });
    expect(quant.status).toBe(403);
    const ok = await call("query", { resource: "people", version: 1, select: ["id"], filters: { "employer.name": "Acme" } });
    expect(ok.status).toBe(200);
    expect(ok.body.result.data).toHaveLength(1);
    await server.close();
  });

  it("a mutation if-guard on an unreadable field is denied (audit F-02 value oracle)", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const guard = await call("mutation", { resource: "people", version: 1, operation: "merge", id: "p1", record: { name: "Ann" }, if: { ssn: { $like: "1%" } } });
    expect(guard.status).toBe(403);
    const readable = await call("mutation", { resource: "people", version: 1, operation: "merge", id: "p1", record: { name: "Ann" }, if: { name: "Ann" } });
    expect(readable.status).toBe(200);
    await server.close();
  });
});

describe("DFN-03: search returns only what a query would", () => {
  const calls: { searchAll: any[]; search: any[] } = { searchAll: [], search: [] };
  const provider = {
    name: "fake",
    async searchAll(params: any) {
      calls.searchAll.push(params);
      return [
        { resource: "notes", id: "n1", score: 1 },
        { resource: "people", id: "p1", score: 0.5 },
        { resource: "secrets", id: "s1", score: 0.4 },
      ].filter((c) => !params.resources || params.resources.includes(c.resource));
    },
    async search(params: any) {
      calls.search.push(params);
      return params.resource === "people" ? ["p1"] : [];
    },
    async updateIndices() {},
  };

  it("provider search drops other users' private records, unreadable fields and unreadable resources (audit F-05)", async () => {
    const { call, db, seed, server } = await harness({ searchProvider: provider });
    await seed();
    await db.create({ model: "notes", data: { __ns: NS, id: "n1", title: "alice private", createdBy: "alice" } } as any);

    const q = await call("query", { resource: "notes", version: 1 }, "bob");
    expect(q.body.result.data).toHaveLength(0);

    const s = await call("search", { query: "private" }, "bob");
    const byId = Object.fromEntries(s.body.result.results.map((r: any) => [r.id, r.data]));
    expect(byId.n1).toBeUndefined();
    expect(byId.s1).toBeUndefined();
    expect(byId.p1.name).toBe("Ann");
    expect(byId.p1.ssn).toBeUndefined();

    const own = await call("search", { query: "private" }, "alice");
    expect(own.body.result.results.map((r: any) => r.id)).toContain("n1");
    await server.close();
  });

  it("search filters on unreadable fields are rejected", async () => {
    const { call, seed, server } = await harness({ searchProvider: provider });
    await seed();
    const s = await call("search", { query: "x", filters: { people: { ssn: { $like: "1%" } } } });
    expect(s.status).toBe(403);
    await server.close();
  });

  it("native search does not match unreadable fields", async () => {
    const { call, seed, server } = await harness({ nativeSearch: true });
    await seed();
    const bySsn = await call("search", { query: "123-45" });
    expect(bySsn.body.result.results).toEqual([]);
    const byName = await call("search", { query: "Ann" });
    expect(byName.body.result.results.map((r: any) => r.id)).toEqual(["p1"]);
    expect(byName.body.result.results[0].data.ssn).toBeUndefined();
    await server.close();
  });

  it("server.search() applies the same rules", async () => {
    const { seed, server, db } = await harness({ searchProvider: provider });
    await seed();
    await db.create({ model: "notes", data: { __ns: NS, id: "n1", title: "alice private", createdBy: "alice" } } as any);
    const result = await server.search({ query: "private", namespace: NS }, { ns: NS, actor: "bob" });
    const ids = result.results.map((r) => r.id);
    expect(ids).not.toContain("n1");
    expect(ids).not.toContain("s1");
    expect(result.results.find((r) => r.id === "p1")?.data.ssn).toBeUndefined();
    await server.close();
  });

  it("provider search never matches unreadable fields or searches unreadable resources", async () => {
    calls.searchAll.length = 0;
    calls.search.length = 0;
    const { call, seed, server } = await harness({ searchProvider: provider });
    await seed();
    await call("search", { query: "123-45" });
    // people indexes ssn, which is unreadable: it is searched with ["name"] only;
    // secrets (no policy) is never searched.
    const peopleCalls = calls.searchAll.filter((p) => p.resources.includes("people"));
    expect(peopleCalls.length).toBeGreaterThan(0);
    for (const p of peopleCalls) expect(p.fields).toEqual(["name"]);
    expect(calls.searchAll.some((p) => p.resources.includes("secrets"))).toBe(false);
    await server.close();
  });
});

describe("DATA-38 read policy follow-ups", () => {
  it("quantifier and dot-path filters through a declared FK-named relation check the target policy", async () => {
    const { call, db, server } = await harness();
    await db.create({ model: "folders", data: { __ns: NS, id: "f1", label: "root", secret: "abc" } } as any);
    await db.create({ model: "folders", data: { __ns: NS, id: "f2", label: "child", parent: "f1" } } as any);
    const quant = await call("query", { resource: "folders", version: 1, select: ["id"], filters: { parent: { $any: { secret: { $like: "a%" } } } } });
    expect(quant.status).toBe(403);
    const dot = await call("query", { resource: "folders", version: 1, select: ["id"], filters: { "parent.secret": { $like: "a%" } } });
    expect(dot.status).toBe(403);
    const scalar = await call("query", { resource: "folders", version: 1, select: ["id"], filters: { parent: "f1" } });
    expect(scalar.status).toBe(200);
    await server.close();
  });

  it("a relation query returns target rows under the target's policy", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const res = await call("query", { resource: "people", version: 1, id: "p1", relation: "employer" });
    expect(res.status).toBe(200);
    expect(res.body.result.data).toHaveLength(1);
    expect(res.body.result.data[0].name).toBe("Acme");
    expect(res.body.result.data[0].taxId).toBeUndefined();
    await server.close();
  });

  it("clone drops join tables whose other endpoint has no policy", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const related = await call("mutation", { resource: "people", version: 1, operation: "relate", id: "p1", relations: { secrets: ["s1"] } });
    expect(related.body.result.ok).toBe(true);
    const clone = await call("clone", { clientId: "c1", tables: ["people"] });
    expect(Object.keys(clone.body.result.joins ?? {})).not.toContain("join_people_secrets_secrets");
    const pull = await call("pull", { clientId: "c1", cursor: "0", limit: 100 });
    expect(pull.body.result.changes.filter((c: any) => c.resource === "join_people_secrets_secrets")).toEqual([]);
    await server.close();
  });

  it("expanding a declared FK-named relation applies the target's policy (parent.*)", async () => {
    const { call, db, server } = await harness();
    await db.create({ model: "folders", data: { __ns: NS, id: "f1", label: "root", secret: "abc" } } as any);
    await db.create({ model: "folders", data: { __ns: NS, id: "f2", label: "child", parent: "f1" } } as any);
    const res = await call("query", { resource: "folders", version: 1, select: ["id", "parent.*"], filters: { id: "f2" } });
    expect(res.status).toBe(200);
    const parent = res.body.result.data[0].parent;
    expect(parent.label).toBe("root");
    expect(parent.secret).toBeUndefined();
    await server.close();
  });

  it("provider search always passes explicit readable fields, also without indices.search", async () => {
    const seen: any[] = [];
    const provider = {
      name: "spy",
      async searchAll(params: any) { seen.push(params); return []; },
      async search() { return []; },
      async updateIndices() {},
    };
    const { call, server } = await harness({ searchProvider: provider });
    await call("search", { query: "x", resources: ["employers"] });
    await call("search", { query: "x", resources: ["employers"], fields: ["taxId", "*"] });
    // employers declares no indices.search: its readable string fields are sent.
    expect(seen[0].fields).toEqual(["name"]);
    // Unreadable and undeclared names are never passed on; nothing readable is left here.
    expect(seen.length).toBe(1);
    await server.close();
  });

  it("canonical pull leaves out unreadable streams before paging", async () => {
    const { call, seed, server } = await harness();
    await seed();
    await call("mutation", { resource: "people", version: 1, operation: "insert", id: "p9", record: { name: "Zed" } });
    const res = await call("pull", { clientId: "c1", cursors: { secrets: "0", people: "0" }, limit: 1 });
    expect(res.status).toBe(200);
    expect(res.body.result.records.people.map((r: any) => r.id)).toEqual(["p9"]);
    expect(res.body.result.cursors.secrets).toBeUndefined();
    await server.close();
  });

  it("search filters for resources search skips do not reject the request", async () => {
    const provider = {
      name: "noop",
      async searchAll() { return []; },
      async search() { return []; },
      async updateIndices() {},
    };
    const { call, server } = await harness({ searchProvider: provider });
    const res = await call("search", { query: "x", filters: { secrets: { value: "x" } } });
    expect(res.status).toBe(200);
    await server.close();
  });

  it("a relation query whose select mixes # and * is projected as records", async () => {
    const { call, seed, server } = await harness();
    await seed();
    const res = await call("query", { resource: "people", version: 1, id: "p1", relation: "employer", select: ["#", "*"] });
    expect(res.status).toBe(200);
    for (const row of res.body.result.data) expect(row.taxId).toBeUndefined();
    await server.close();
  });

  it("search filters for resources outside the requested scope are not checked", async () => {
    const provider = {
      name: "noop",
      async searchAll() { return []; },
      async search() { return []; },
      async updateIndices() {},
    };
    const { call, server } = await harness({ searchProvider: provider });
    const res = await call("search", { query: "x", resources: ["employers"], filters: { people: { ssn: { $like: "1%" } } } });
    expect(res.status).toBe(200);
    await server.close();
  });

  it("a JSON field named like a relation cannot be used to read the target's unreadable fields", async () => {
    const { call, db, server } = await harness();
    await db.create({ model: "teams", data: { __ns: NS, id: "t1", title: "Core", secret: "s3cr3t" } } as any);
    await db.create({ model: "members", data: { __ns: NS, id: "m1", label: "Ann", teamId: "t1" } } as any);
    const quant = await call("query", { resource: "members", version: 1, select: ["id"], filters: { team: { $any: { secret: { $like: "s%" } } } } });
    expect(quant.status).toBe(403);
    const dot = await call("query", { resource: "members", version: 1, select: ["id"], filters: { "team.secret": { $like: "s%" } } });
    expect(dot.status).toBe(403);
    const expanded = await call("query", { resource: "members", version: 1, select: ["id", "team.*"] });
    if (expanded.status === 200) {
      for (const row of expanded.body.result.data) expect(row.team?.secret).toBeUndefined();
    }
    await server.close();
  });

  it("a stored JSON field named like a relation is kept whole when the select does not expand it", async () => {
    const { call, db, server } = await harness();
    await db.create({ model: "members", data: { __ns: NS, id: "m2", label: "Bo", team: { title: "cached", secret: "note" } } } as any);
    const res = await call("query", { resource: "members", version: 1, filters: { id: "m2" } });
    expect(res.status).toBe(200);
    expect(res.body.result.data[0].team).toEqual({ title: "cached", secret: "note" });
    await server.close();
  });
});
